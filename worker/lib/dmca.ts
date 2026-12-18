import {
  fromMs,
  pgWrite,
  queryAll,
  queryOne,
  sqlBinder,
  toMs,
  toMsOrNull,
  withTransaction,
  type PgEnv,
  type PgExecutor,
} from "./pg.ts";
import { isHostedKey } from "./repo.ts";

export const DMCA_EMAIL = "dmca@gizlet.io";
export const REPEAT_INFRINGER_THRESHOLD = 3;
export const TAKEDOWN_KINDS = ["dmca", "malware", "policy"] as const;
export type TakedownKind = (typeof TAKEDOWN_KINDS)[number];

interface RawTakedownRow {
  id: number;
  repo: string;
  owner_key: string;
  kind: TakedownKind;
  visibility: string;
  claimant: string | null;
  reference: string | null;
  reason: string | null;
  actor: string | null;
  created_at: Date | string | number;
  reversed_at: Date | string | number | null;
  reversed_reason: string | null;
}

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

interface RawStrikeRow {
  owner_key: string;
  strike_count: number;
  last_takedown_at: Date | string | number;
  blocked_at: Date | string | number | null;
}

export interface StrikeRow {
  owner_key: string;
  strike_count: number;
  last_takedown_at: number;
  blocked_at: number | null;
}

export function normalizeTakedown(row: RawTakedownRow): TakedownRow {
  return {
    ...row,
    created_at: toMs(row.created_at),
    reversed_at: toMsOrNull(row.reversed_at),
  };
}

export function normalizeStrike(row: RawStrikeRow): StrikeRow {
  return {
    ...row,
    last_takedown_at: toMs(row.last_takedown_at),
    blocked_at: toMsOrNull(row.blocked_at),
  };
}

export const ownerKeyForUser = (userId: string) => `user:${userId}`;
export const ownerKeyForGithub = (owner: string) => `github:${owner.toLowerCase()}`;

export async function ownerKeyForGizlet(
  env: PgEnv,
  g: { repo: string; owner: string },
  exec?: PgExecutor,
): Promise<string> {
  if (isHostedKey(g.repo)) {
    const hosted = await queryOne<{ owner_user_id: string | null }>(
      exec ?? pgWrite(env),
      "SELECT owner_user_id FROM hosted_gizlets WHERE repo = $1",
      [g.repo],
    );
    if (hosted?.owner_user_id) return ownerKeyForUser(hosted.owner_user_id);
    return `hosted:${g.owner.toLowerCase()}`;
  }
  return ownerKeyForGithub(g.owner);
}

async function lockOwner(exec: PgExecutor, ownerKey: string): Promise<void> {
  await exec.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`dmca:${ownerKey}`]);
}

async function syncStrikes(exec: PgExecutor, ownerKey: string, now: Date): Promise<number> {
  const row = await queryOne<{ strike_count: number }>(
    exec,
    `INSERT INTO infringer_strikes (owner_key, strike_count, last_takedown_at, blocked_at)
     SELECT $1, count(*)::integer, coalesce(max(created_at), $2::timestamptz), CASE WHEN count(*) >= $3::integer THEN $2::timestamptz ELSE NULL END
       FROM takedowns
      WHERE owner_key = $1 AND kind = 'dmca' AND reversed_at IS NULL
     ON CONFLICT (owner_key) DO UPDATE SET
       strike_count = excluded.strike_count,
       last_takedown_at = CASE WHEN excluded.strike_count > 0 THEN excluded.last_takedown_at ELSE infringer_strikes.last_takedown_at END,
       blocked_at = CASE WHEN excluded.strike_count >= $3::integer THEN coalesce(infringer_strikes.blocked_at, $2::timestamptz) ELSE NULL END
     RETURNING strike_count`,
    [ownerKey, now, REPEAT_INFRINGER_THRESHOLD],
  );
  return Number(row?.strike_count ?? 0);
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
    b.dmca === true ||
    Boolean(claimant) ||
    Boolean(reference) ||
    (reason !== null && /\bdmca\b|\bcopyright\b|\binfringement\b/i.test(reason));
  const kind = (rawKind || (inferredDmca ? "dmca" : "")) as TakedownKind | "";
  if (!kind) return { record: null };
  return { record: { kind, visibility, claimant, reference, reason } };
}

export async function recordTakedown(
  env: PgEnv,
  g: { repo: string; owner: string },
  input: TakedownInput,
): Promise<{ id: number; ownerKey: string; strikeCount: number; repeatInfringer: boolean; at: number }> {
  const now = Date.now();
  const nowDate = fromMs(now);
  return withTransaction(env, async (client) => {
    const ownerKey = await ownerKeyForGizlet(env, g, client);
    await lockOwner(client, ownerKey);
    const inserted = await queryOne<{ id: number }>(
      client,
      `INSERT INTO takedowns (repo, owner_key, kind, visibility, claimant, reference, reason, actor, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [g.repo, ownerKey, input.kind, input.visibility, input.claimant, input.reference, input.reason, input.actor, nowDate],
    );
    await client.query(
      "UPDATE gizlets SET takedown_kind = $1, takedown_reference = $2, takedown_claimant = $3, takedown_at = $4 WHERE repo = $5",
      [input.kind, input.reference, input.claimant, nowDate, g.repo],
    );
    const strikeCount = await syncStrikes(client, ownerKey, nowDate);
    return {
      id: Number(inserted?.id ?? 0),
      ownerKey,
      strikeCount,
      repeatInfringer: strikeCount >= REPEAT_INFRINGER_THRESHOLD,
      at: now,
    };
  });
}

export async function clearTakedown(
  env: PgEnv,
  g: { repo: string; owner: string },
  reason: string | null,
): Promise<number> {
  const nowDate = new Date();
  return withTransaction(env, async (client) => {
    const ownerKey = await ownerKeyForGizlet(env, g, client);
    await lockOwner(client, ownerKey);
    await client.query(
      "UPDATE gizlets SET takedown_kind = NULL, takedown_reference = NULL, takedown_claimant = NULL, takedown_at = NULL WHERE repo = $1",
      [g.repo],
    );
    await client.query(
      "UPDATE takedowns SET reversed_at = $1, reversed_reason = $2 WHERE repo = $3 AND reversed_at IS NULL",
      [nowDate, reason, g.repo],
    );
    return syncStrikes(client, ownerKey, nowDate);
  });
}

/** Reverse a specific open takedown by ID (counter-notice), recomputing strikes and gizlets.takedown_* metadata. */
export async function reverseTakedownById(
  env: PgEnv,
  id: number,
  reason: string | null,
): Promise<{ takedown: TakedownRow; strikeCount: number; repeatInfringer: boolean; remainingActive: number } | null> {
  const nowDate = new Date();
  return withTransaction(env, async (client) => {
    const existing = await queryOne<RawTakedownRow>(client, "SELECT * FROM takedowns WHERE id = $1", [id]);
    if (!existing || existing.reversed_at !== null) return null;
    await lockOwner(client, existing.owner_key);

    const reversed = await queryOne<RawTakedownRow>(
      client,
      "UPDATE takedowns SET reversed_at = $1, reversed_reason = $2 WHERE id = $3 AND reversed_at IS NULL RETURNING *",
      [nowDate, reason, id],
    );
    if (!reversed) return null;

    const nextActive = await queryOne<RawTakedownRow>(
      client,
      "SELECT * FROM takedowns WHERE repo = $1 AND reversed_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1",
      [existing.repo],
    );

    if (nextActive) {
      await client.query(
        "UPDATE gizlets SET takedown_kind = $1, takedown_reference = $2, takedown_claimant = $3, takedown_at = $4 WHERE repo = $5",
        [nextActive.kind, nextActive.reference, nextActive.claimant, nextActive.created_at, existing.repo],
      );
    } else {
      await client.query(
        "UPDATE gizlets SET takedown_kind = NULL, takedown_reference = NULL, takedown_claimant = NULL, takedown_at = NULL WHERE repo = $1",
        [existing.repo],
      );
    }

    const strikeCount = await syncStrikes(client, existing.owner_key, nowDate);
    return {
      takedown: normalizeTakedown(reversed),
      strikeCount,
      repeatInfringer: strikeCount >= REPEAT_INFRINGER_THRESHOLD,
      remainingActive: nextActive ? 1 : 0,
    };
  });
}

export async function listTakedowns(
  env: PgEnv,
  { repo, ownerKey, activeOnly = false, limit = 100 }: { repo?: string; ownerKey?: string; activeOnly?: boolean; limit?: number } = {},
) {
  const where: string[] = [];
  const { params, bind } = sqlBinder();
  if (repo) where.push(`repo = ${bind(repo.toLowerCase())}`);
  if (ownerKey) where.push(`owner_key = ${bind(ownerKey.toLowerCase())}`);
  if (activeOnly) where.push("reversed_at IS NULL");
  const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const pool = pgWrite(env);
  const [takedowns, strikes] = await Promise.all([
    queryAll<RawTakedownRow>(
      pool,
      `SELECT * FROM takedowns ${filter} ORDER BY created_at DESC, id DESC LIMIT ${bind(Math.min(200, Math.max(1, limit)))}`,
      params,
    ),
    queryAll<RawStrikeRow>(
      pool,
      "SELECT * FROM infringer_strikes WHERE strike_count > 0 ORDER BY strike_count DESC, last_takedown_at DESC LIMIT 100",
    ),
  ]);
  return {
    takedowns: takedowns.map(normalizeTakedown),
    strikes: strikes.map(normalizeStrike),
  };
}
