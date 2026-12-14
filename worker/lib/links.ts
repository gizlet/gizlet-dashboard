import type { Env } from "../env.ts";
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

export interface LinkRow {
  id: string;
  gizlet: string;
  repo: string;
  repository_id: number | null;
  user_id: string | null;
  expires_at: number | null;
  created_at: number;
}

type GizletIdentity = { repo: string; repository_id: number | null };

export const gizletKey = (g: GizletIdentity) => (g.repository_id != null ? `id:${g.repository_id}` : `repo:${g.repo}`);
const keysOf = (g: GizletIdentity) => JSON.stringify(g.repository_id != null ? [`id:${g.repository_id}`, `repo:${g.repo}`] : [`repo:${g.repo}`]);

export function bindLinks(env: Pick<Env, "DB">, repo: string, id: number): D1PreparedStatement[] {
  const [byId, byPath] = [`id:${id}`, `repo:${repo}`];
  return [
    env.DB.prepare(
      "UPDATE links SET expires_at = ?1 WHERE gizlet = ?2 AND expires_at IS NULL AND EXISTS (SELECT 1 FROM links o WHERE o.gizlet = ?3 AND o.expires_at IS NULL)",
    ).bind(Date.now() + LINK_HOLD_MS, byPath, byId),
    env.DB.prepare("UPDATE links SET gizlet = ?, repository_id = ? WHERE gizlet = ?").bind(byId, id, byPath),
  ];
}

export async function adoptRepositoryId<T extends GizletIdentity>(env: Pick<Env, "DB">, g: T, id: number): Promise<T> {
  if (g.repository_id != null) return g;
  await env.DB.batch([
    env.DB.prepare("UPDATE gizlets SET repository_id = ? WHERE repo = ? AND repository_id IS NULL").bind(id, g.repo),
    ...bindLinks(env, g.repo, id),
  ]);
  return { ...g, repository_id: id };
}

export async function claimLink(
  env: Pick<Env, "DB">,
  g: GizletIdentity,
  id: string,
  userId: string | null,
  force = true,
): Promise<{ ok: true; id: string } | { ok: false; code: "taken" | "not_found" }> {
  const now = Date.now();
  const keys = keysOf(g);
  const existsClause = isHostedKey(g.repo)
    ? "EXISTS (SELECT 1 FROM hosted_gizlets WHERE repo = ? AND deleted_at IS NULL)"
    : "EXISTS (SELECT 1 FROM gizlets WHERE repo = ?)";
  const existsInBatch = isHostedKey(g.repo)
    ? "EXISTS (SELECT 1 FROM hosted_gizlets WHERE repo = ?6 AND deleted_at IS NULL)"
    : "EXISTS (SELECT 1 FROM gizlets WHERE repo = ?6)";
  const existsInInsert = isHostedKey(g.repo)
    ? "EXISTS (SELECT 1 FROM hosted_gizlets WHERE repo = ?3 AND deleted_at IS NULL)"
    : "EXISTS (SELECT 1 FROM gizlets WHERE repo = ?3)";
  const [, claimed] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE links SET expires_at = ?1 WHERE expires_at IS NULL AND gizlet IN (SELECT value FROM json_each(?2)) AND id != ?3
         AND ${existsInBatch}
         AND (?4 OR NOT EXISTS (SELECT 1 FROM links o WHERE o.id = ?3 AND o.gizlet NOT IN (SELECT value FROM json_each(?2)) AND (o.expires_at IS NULL OR o.expires_at > ?5)))`,
    ).bind(now + LINK_HOLD_MS, keys, id, force ? 1 : 0, now, g.repo),
    env.DB.prepare(
      `INSERT INTO links (id, gizlet, repo, repository_id, user_id, expires_at, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, NULL, ?6 WHERE ${existsInInsert}
       ON CONFLICT (id) DO UPDATE SET gizlet = excluded.gizlet, repo = excluded.repo, repository_id = excluded.repository_id, user_id = excluded.user_id,
         expires_at = NULL, created_at = excluded.created_at
       WHERE ?7 OR links.gizlet IN (SELECT value FROM json_each(?8)) OR (links.expires_at IS NOT NULL AND links.expires_at <= ?6)`,
    ).bind(id, gizletKey(g), g.repo, g.repository_id ?? null, userId, now, force ? 1 : 0, keys),
  ]);
  if (claimed!.meta.changes > 0) return { ok: true, id };
  const exists = await env.DB.prepare(`SELECT 1 WHERE ${existsClause}`).bind(g.repo).first();
  return { ok: false, code: exists ? "taken" : "not_found" };
}

export const shortUrl = (env: Pick<Env, "SITE_ORIGIN">, id: string) => `${env.SITE_ORIGIN}/${id}`;
