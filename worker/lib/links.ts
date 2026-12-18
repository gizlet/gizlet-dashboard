import type { Env } from "../env.ts";
import { fromMs, pgWrite, queryOne, toMs, toMsOrNull, withTransaction, type PgEnv, type PgExecutor } from "./pg.ts";
import { isHostedKey } from "./repo.ts";

export const LINK_MIN = 3;
export const LINK_MAX = 32;
export const DEFAULT_LINK_MIN_LENGTH = 6;
export const LINK_HOLD_MS = 30 * 24 * 60 * 60 * 1000;

const LINK_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export const RESERVED = new Set([
  "account", "assets", "blog", "login", "device", "devices", "dmca", "explore", "install", "flash", "open", "os", "static", "status", "favicon",
  "play", "controllers", "sdk", "shop", "create", "publish", "hosted",
  "about", "admin", "api", "app", "apps", "auth", "browse", "dashboard", "developer", "developers", "dl", "docs",
  "download", "downloads", "gizlet", "gizlets", "github", "help", "home", "legal", "link", "links", "logout", "mail", "me",
  "new", "news", "official", "privacy", "profile", "register", "releases", "search", "security", "settings", "signin",
  "signout", "signup", "store", "support", "team", "terms", "u", "user", "users", "www",
]);

export type LinkProblem = "format" | "reserved" | "too_short" | "too_long";

export const normalizeLinkId = (id: string) => id.trim().toLowerCase();

export function linkProblem(id: string, minLength = LINK_MIN): LinkProblem | null {
  if (id.length > LINK_MAX) return "too_long";
  if (!LINK_ID.test(id)) return "format";
  if (RESERVED.has(id)) return "reserved";
  if (id.length < Math.max(LINK_MIN, minLength)) return "too_short";
  return null;
}

export interface RawLinkRow {
  id: string;
  gizlet: string;
  repo: string;
  repository_id: number | null;
  user_id: string | null;
  expires_at: Date | string | number | null;
  created_at: Date | string | number;
}

export interface LinkRow {
  id: string;
  gizlet: string;
  repo: string;
  repository_id: number | null;
  user_id: string | null;
  expires_at: number | null;
  created_at: number;
}

export function normalizeLinkRow(row: RawLinkRow): LinkRow {
  return {
    ...row,
    expires_at: toMsOrNull(row.expires_at),
    created_at: toMs(row.created_at),
  };
}

type GizletIdentity = { repo: string; repository_id: number | null };

export const gizletKey = (g: GizletIdentity) => (g.repository_id != null ? `id:${g.repository_id}` : `repo:${g.repo}`);
const keysOf = (g: GizletIdentity): string[] => (g.repository_id != null ? [`id:${g.repository_id}`, `repo:${g.repo}`] : [`repo:${g.repo}`]);

export async function bindLinks(exec: PgExecutor, repo: string, id: number): Promise<void> {
  const [byId, byPath] = [`id:${id}`, `repo:${repo}`];
  const holdUntil = fromMs(Date.now() + LINK_HOLD_MS);
  await exec.query(
    `UPDATE links SET expires_at = $1
      WHERE gizlet = $2 AND expires_at IS NULL
        AND EXISTS (SELECT 1 FROM links o WHERE o.gizlet = $3 AND o.expires_at IS NULL)`,
    [holdUntil, byPath, byId],
  );
  await exec.query("UPDATE links SET gizlet = $1, repository_id = $2 WHERE gizlet = $3", [byId, id, byPath]);
}

export async function adoptRepositoryId<T extends GizletIdentity>(env: PgEnv, g: T, id: number): Promise<T> {
  if (g.repository_id != null) return g;
  await withTransaction(env, async (client) => {
    await client.query("UPDATE gizlets SET repository_id = $1 WHERE repo = $2 AND repository_id IS NULL", [id, g.repo]);
    await bindLinks(client, g.repo, id);
  });
  return { ...g, repository_id: id };
}

export async function claimLink(
  env: PgEnv,
  g: GizletIdentity,
  id: string,
  userId: string | null,
  force = true,
): Promise<{ ok: true; id: string } | { ok: false; code: "taken" | "not_found" }> {
  const now = Date.now();
  const nowDate = fromMs(now);
  const holdUntil = fromMs(now + LINK_HOLD_MS);
  const keys = keysOf(g);
  const existsClause = isHostedKey(g.repo)
    ? "EXISTS (SELECT 1 FROM hosted_gizlets WHERE repo = $1 AND deleted_at IS NULL)"
    : "EXISTS (SELECT 1 FROM gizlets WHERE repo = $1)";
  const existsInBatch = isHostedKey(g.repo)
    ? "EXISTS (SELECT 1 FROM hosted_gizlets WHERE repo = $6 AND deleted_at IS NULL)"
    : "EXISTS (SELECT 1 FROM gizlets WHERE repo = $6)";
  const existsInInsert = isHostedKey(g.repo)
    ? "EXISTS (SELECT 1 FROM hosted_gizlets WHERE repo = $3 AND deleted_at IS NULL)"
    : "EXISTS (SELECT 1 FROM gizlets WHERE repo = $3)";

  const claimedChanges = await withTransaction(env, async (client) => {
    // Serialize claims in deterministic global order: short id first, then sorted gizlet keys (deadlock-free).
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`link:id:${id}`]);
    for (const k of [...new Set(keys)].sort()) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`link:gizlet:${k}`]);
    }
    await client.query(
      `UPDATE links SET expires_at = $1
        WHERE expires_at IS NULL AND gizlet = ANY($2::text[]) AND id <> $3
          AND ${existsInBatch}
          AND ($4::boolean OR NOT EXISTS (
            SELECT 1 FROM links o
             WHERE o.id = $3 AND NOT (o.gizlet = ANY($2::text[]))
               AND (o.expires_at IS NULL OR o.expires_at > $5)
          ))`,
      [holdUntil, keys, id, force, nowDate, g.repo],
    );
    const res = await client.query(
      `INSERT INTO links (id, gizlet, repo, repository_id, user_id, expires_at, created_at)
       SELECT $1, $2, $3, $4, $5, NULL, $6 WHERE ${existsInInsert}
       ON CONFLICT (id) DO UPDATE SET gizlet = excluded.gizlet, repo = excluded.repo, repository_id = excluded.repository_id, user_id = excluded.user_id,
         expires_at = NULL, created_at = excluded.created_at
       WHERE $7::boolean OR links.gizlet = ANY($8::text[]) OR (links.expires_at IS NOT NULL AND links.expires_at <= $6)`,
      [id, gizletKey(g), g.repo, g.repository_id ?? null, userId, nowDate, force, keys],
    );
    return res.rowCount ?? 0;
  });

  if (claimedChanges > 0) return { ok: true, id };
  const exists = await queryOne(pgWrite(env), `SELECT 1 WHERE ${existsClause}`, [g.repo]);
  return { ok: false, code: exists ? "taken" : "not_found" };
}

export const shortUrl = (env: Pick<Env, "SITE_ORIGIN">, id: string) => `${env.SITE_ORIGIN}/${id}`;
