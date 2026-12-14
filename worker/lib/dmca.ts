import type { Env } from "../env.ts";
import { isHostedKey } from "./repo.ts";

export const DMCA_EMAIL = "dmca@gizlet.io";
export const REPEAT_INFRINGER_THRESHOLD = 3;
export const TAKEDOWN_KINDS = ["dmca", "malware", "policy"] as const;
export type TakedownKind = (typeof TAKEDOWN_KINDS)[number];

export interface TakedownRow {
  id: number;
  repo: string;
  owner_key: string;
  kind: TakedownKind;
  visibility: string;
  claimant: string | null;
  reference: string | null;
  reason: string | null;
  actor: string | null;
  created_at: number;
  reversed_at: number | null;
  reversed_reason: string | null;
}

export interface StrikeRow {
  owner_key: string;
  strike_count: number;
  last_takedown_at: number;
  blocked_at: number | null;
}

export const ownerKeyForUser = (userId: string) => `user:${userId}`;
export const ownerKeyForGithub = (owner: string) => `github:${owner.toLowerCase()}`;

export async function ownerKeyForGizlet(env: Pick<Env, "DB">, g: { repo: string; owner: string }): Promise<string> {
  if (isHostedKey(g.repo)) {
    const hosted = await env.DB.prepare("SELECT owner_user_id FROM hosted_gizlets WHERE repo = ?")
      .bind(g.repo)
      .first<{ owner_user_id: string }>();
    if (hosted?.owner_user_id) return ownerKeyForUser(hosted.owner_user_id);
    return `hosted:${g.owner.toLowerCase()}`;
  }
  return ownerKeyForGithub(g.owner);
}

export function strikeSyncStmt(env: Pick<Env, "DB">, ownerKey: string, now: number): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO infringer_strikes (owner_key, strike_count, last_takedown_at, blocked_at)
     SELECT ?1, count(*), coalesce(max(created_at), ?2), CASE WHEN count(*) >= ?3 THEN ?2 ELSE NULL END
       FROM takedowns
      WHERE owner_key = ?1 AND kind = 'dmca' AND reversed_at IS NULL
     ON CONFLICT (owner_key) DO UPDATE SET
       strike_count = excluded.strike_count,
       last_takedown_at = CASE WHEN excluded.strike_count > 0 THEN excluded.last_takedown_at ELSE infringer_strikes.last_takedown_at END,
       blocked_at = CASE WHEN excluded.strike_count >= ?3 THEN coalesce(infringer_strikes.blocked_at, ?2) ELSE NULL END
     RETURNING strike_count`,
  ).bind(ownerKey, now, REPEAT_INFRINGER_THRESHOLD);
}

export interface TakedownInput {
  kind: TakedownKind;
  visibility: "unpublished" | "blocked";
  claimant: string | null;
  reference: string | null;
  reason: string | null;
  actor: string | null;
}

export function optMeta(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, max);
  return trimmed || null;
}

export function parseTakedownOptions(
  b: Record<string, unknown>,
  visibility: string,
  reason: string | null,
): { error: string } | { record: Omit<TakedownInput, "actor"> | null } {
  if (visibility !== "unpublished" && visibility !== "blocked") return { record: null };
  const rawKind = typeof b.takedown_kind === "string" ? b.takedown_kind.trim().toLowerCase() : "";
  if (rawKind && !(TAKEDOWN_KINDS as readonly string[]).includes(rawKind)) {
    return { error: `takedown_kind must be one of: ${TAKEDOWN_KINDS.join(", ")}` };
  }
  const claimant = optMeta(b.claimant, 200);
  const reference = optMeta(b.reference, 120);
  const inferredDmca =
    b.dmca === true || Boolean(claimant) || Boolean(reference) || (reason !== null && /\bdmca\b|\bcopyright\b|\binfringement\b/i.test(reason));
  const kind = (rawKind || (inferredDmca ? "dmca" : "")) as TakedownKind | "";
  if (!kind) return { record: null };
  return { record: { kind, visibility, claimant, reference, reason } };
}

export async function recordTakedown(
  env: Pick<Env, "DB">,
  g: { repo: string; owner: string },
  input: TakedownInput,
): Promise<{ id: number; ownerKey: string; strikeCount: number; repeatInfringer: boolean; at: number }> {
  const now = Date.now();
  const ownerKey = await ownerKeyForGizlet(env, g);
  const [inserted, , sync] = await env.DB.batch<{ id?: number; strike_count?: number }>([
    env.DB.prepare(
      `INSERT INTO takedowns (repo, owner_key, kind, visibility, claimant, reference, reason, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ).bind(g.repo, ownerKey, input.kind, input.visibility, input.claimant, input.reference, input.reason, input.actor, now),
    env.DB.prepare(
      "UPDATE gizlets SET takedown_kind = ?, takedown_reference = ?, takedown_claimant = ?, takedown_at = ? WHERE repo = ?",
    ).bind(input.kind, input.reference, input.claimant, now, g.repo),
    strikeSyncStmt(env, ownerKey, now),
  ]);
  const id = Number(inserted?.results[0]?.id ?? 0);
  const strikeCount = Number(sync?.results[0]?.strike_count ?? 0);
  return { id, ownerKey, strikeCount, repeatInfringer: strikeCount >= REPEAT_INFRINGER_THRESHOLD, at: now };
}

export async function clearTakedown(env: Pick<Env, "DB">, g: { repo: string; owner: string }, reason: string | null): Promise<number> {
  const now = Date.now();
  const ownerKey = await ownerKeyForGizlet(env, g);
  const [, , sync] = await env.DB.batch<{ strike_count: number }>([
    env.DB.prepare("UPDATE gizlets SET takedown_kind = NULL, takedown_reference = NULL, takedown_claimant = NULL, takedown_at = NULL WHERE repo = ?")
      .bind(g.repo),
    env.DB.prepare("UPDATE takedowns SET reversed_at = ?, reversed_reason = ? WHERE repo = ? AND reversed_at IS NULL")
      .bind(now, reason, g.repo),
    strikeSyncStmt(env, ownerKey, now),
  ]);
  return Number(sync?.results[0]?.strike_count ?? 0);
}

/** Reverse a specific open takedown by ID (counter-notice), recomputing strikes and gizlets.takedown_* metadata. */
export async function reverseTakedownById(
  env: Pick<Env, "DB">,
  id: number,
  reason: string | null,
): Promise<{ takedown: TakedownRow; strikeCount: number; repeatInfringer: boolean; remainingActive: number } | null> {
  const existing = await env.DB.prepare("SELECT * FROM takedowns WHERE id = ?").bind(id).first<TakedownRow>();
  if (!existing || existing.reversed_at !== null) return null;
  const now = Date.now();
  const [updated, remaining, sync] = await env.DB.batch<TakedownRow | { strike_count: number }>([
    env.DB.prepare("UPDATE takedowns SET reversed_at = ?, reversed_reason = ? WHERE id = ? AND reversed_at IS NULL RETURNING *")
      .bind(now, reason, id),
    env.DB.prepare("SELECT * FROM takedowns WHERE repo = ? AND reversed_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1")
      .bind(existing.repo),
    strikeSyncStmt(env, existing.owner_key, now),
  ]);
  const reversed = updated?.results[0] as TakedownRow | undefined;
  if (!reversed) return null;
  const nextActive = remaining?.results[0] as TakedownRow | undefined;
  if (nextActive) {
    await env.DB.prepare(
      "UPDATE gizlets SET takedown_kind = ?, takedown_reference = ?, takedown_claimant = ?, takedown_at = ? WHERE repo = ?",
    ).bind(nextActive.kind, nextActive.reference, nextActive.claimant, nextActive.created_at, existing.repo).run();
  } else {
    await env.DB.prepare(
      "UPDATE gizlets SET takedown_kind = NULL, takedown_reference = NULL, takedown_claimant = NULL, takedown_at = NULL WHERE repo = ?",
    ).bind(existing.repo).run();
  }
  const strikeCount = Number((sync?.results[0] as { strike_count?: number } | undefined)?.strike_count ?? 0);
  return {
    takedown: reversed,
    strikeCount,
    repeatInfringer: strikeCount >= REPEAT_INFRINGER_THRESHOLD,
    remainingActive: nextActive ? 1 : 0,
  };
}

export async function listTakedowns(
  env: Pick<Env, "DB">,
  { repo, ownerKey, activeOnly = false, limit = 100 }: { repo?: string; ownerKey?: string; activeOnly?: boolean; limit?: number } = {},
) {
  const where: string[] = [];
  const binds: unknown[] = [];
  const bind = (v: unknown) => {
    binds.push(v);
    return `?${binds.length}`;
  };
  if (repo) where.push(`repo = ${bind(repo.toLowerCase())}`);
  if (ownerKey) where.push(`owner_key = ${bind(ownerKey.toLowerCase())}`);
  if (activeOnly) where.push("reversed_at IS NULL");
  const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const [{ results: takedowns }, { results: strikes }] = await Promise.all([
    env.DB.prepare(`SELECT * FROM takedowns ${filter} ORDER BY created_at DESC, id DESC LIMIT ${bind(Math.min(200, Math.max(1, limit)))}`)
      .bind(...binds)
      .all<TakedownRow>(),
    env.DB.prepare("SELECT * FROM infringer_strikes WHERE strike_count > 0 ORDER BY strike_count DESC, last_takedown_at DESC LIMIT 100")
      .all<StrikeRow>(),
  ]);
  return { takedowns, strikes };
}
