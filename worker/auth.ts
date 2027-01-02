import { createHash, timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import type { Context } from "hono";
import type { Env } from "./env.ts";
import { withPgPool, type PgEnv } from "./lib/pg.ts";
import { dbRolesOf, effectiveRoles, hasRole, isBootstrapAdmin, type Role } from "./lib/roles.ts";

export const PUBLISH_CLIENT = "gizlet-publish";
const API_KEY_PREFIX = "gzk_";
const API_KEY_RE = /^gzk_[A-Za-z0-9_-]{43}$/;

export type ActorType = "session" | "api_key" | "admin_token";

export interface DashboardUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  handle: string | null;
  githubLogin: string | null;
}

export interface AuthActor {
  actorType: ActorType;
  user: DashboardUser | null;
  userId: string | null;
  email: string | null;
  roles: Role[];
  isBootstrapAdmin: boolean;
  usedCookie: boolean;
  sessionId: string | null;
  sessionToken: string | null;
}

export function normalizeOrigin(url: string): string {
  try {
    return new URL(url.trim()).origin;
  } catch {
    return url.trim().replace(/\/+$/, "");
  }
}

export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return nodeTimingSafeEqual(new Uint8Array(x), new Uint8Array(y));
}

export function extractBearer(headers: Headers): string | null {
  return /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "")?.[1] ?? null;
}

export async function isValidAdminToken(headers: Headers, env: Pick<Env, "ADMIN_TOKEN">): Promise<boolean> {
  if (!env.ADMIN_TOKEN) return false;
  const got = extractBearer(headers);
  if (!got) return false;
  return timingSafeEqual(got, env.ADMIN_TOKEN);
}

/**
 * Pure read-only verification helpers matching Better Auth's signed session cookie and bearer token formats.
 * Never refreshes, updates, or deletes rows in shared Postgres `"session"`.
 */
function parseCookieHeader(header: string): Map<string, string> {
  const cookies = new Map<string, string>();
  let idx = 0;
  while (idx < header.length) {
    const eq = header.indexOf("=", idx);
    if (eq === -1) break;
    let end = header.indexOf(";", idx);
    if (end === -1) end = header.length;
    else if (end < eq) {
      idx = header.lastIndexOf(";", eq - 1) + 1;
      continue;
    }
    const key = header.slice(idx, eq).trim();
    if (!cookies.has(key)) {
      let val = header.slice(eq + 1, end).trim();
      if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
      try {
        val = decodeURIComponent(val);
      } catch {}
      cookies.set(key, val);
    }
    idx = end + 1;
  }
  return cookies;
}

async function verifySignedToken(signedValue: string, secret: string, requireStdBase64: boolean): Promise<string | null> {
  const dot = signedValue.lastIndexOf(".");
  if (dot < 1) return null;
  const rawToken = signedValue.slice(0, dot);
  const sig = signedValue.slice(dot + 1);
  if (!rawToken || !sig) return null;
  if (requireStdBase64 && (sig.length !== 44 || !sig.endsWith("="))) return null;

  let b64 = sig;
  if (!requireStdBase64) {
    b64 = sig.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
  }
  let sigBytes: Uint8Array;
  try {
    const bin = atob(b64);
    if (bin.length !== 32) return null;
    sigBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) sigBytes[i] = bin.charCodeAt(i);
  } catch {
    return null;
  }

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("HMAC", key, sigBytes as BufferSource, enc.encode(rawToken));
  return ok ? rawToken : null;
}

/** Extract & verify a Better Auth session token from either Bearer header or signed cookie (pure, zero DB writes). */
export async function resolveSessionToken(
  headers: Headers,
  env: Pick<Env, "SITE_ORIGIN" | "BETTER_AUTH_SECRET">,
): Promise<{ token: string; usedCookie: boolean } | null> {
  const bearerToken = extractBearer(headers);
  if (bearerToken) {
    if (bearerToken.includes(".")) {
      let decoded = bearerToken;
      if (decoded.includes("%")) {
        try {
          decoded = decodeURIComponent(decoded);
        } catch {}
      }
      const verified = await verifySignedToken(decoded, env.BETTER_AUTH_SECRET, false);
      return verified ? { token: verified, usedCookie: false } : null;
    }
    return { token: bearerToken, usedCookie: false };
  }

  const cookieHeader = headers.get("cookie");
  if (!cookieHeader) return null;
  const cookies = parseCookieHeader(cookieHeader);
  const site = new URL(env.SITE_ORIGIN);
  const cookieName = site.protocol === "https:" ? "__Secure-better-auth.session_token" : "better-auth.session_token";
  const raw = cookies.get(cookieName);
  if (!raw) return null;
  const verified = await verifySignedToken(raw, env.BETTER_AUTH_SECRET, true);
  return verified ? { token: verified, usedCookie: true } : null;
}

async function lookupSessionReadOnly(
  pool: Pool,
  token: string,
): Promise<{ session: { id: string; token: string; clientId: string | null }; user: DashboardUser } | null> {
  const { rows } = await pool.query<
    DashboardUser & { session_id: string; session_token: string; client_id: string | null; expires_at: Date | string }
  >(
    `SELECT s.id AS session_id, s.token AS session_token, s."clientId" AS client_id, s."expiresAt" AS expires_at,
            u.id, u.name, u.email, u."emailVerified", u.image, u.handle, u."githubLogin"
       FROM "session" s
       JOIN "user" u ON u.id = s."userId"
      WHERE s.token = $1
      FOR SHARE OF s`,
    [token],
  );
  const row = rows[0];
  if (!row) return null;
  const expiresMs = new Date(row.expires_at).getTime();
  if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
    return null;
  }
  return {
    session: { id: row.session_id, token: row.session_token, clientId: row.client_id ?? null },
    user: {
      id: row.id,
      name: row.name,
      email: row.email,
      emailVerified: row.emailVerified === true,
      image: row.image ?? null,
      handle: row.handle ?? null,
      githubLogin: row.githubLogin ?? null,
    },
  };
}

export async function withPg<T>(
  env: PgEnv,
  _ctx: { waitUntil(p: Promise<unknown>): void },
  fn: (pool: Pool) => Promise<T>,
): Promise<T> {
  return withPgPool(env, fn);
}

async function lookupApiKeyAccount(pool: Pool, key: string): Promise<{ user: DashboardUser; scopes: string[] } | null> {
  if (!API_KEY_RE.test(key)) return null;
  const digest = createHash("sha256").update(key).digest("hex");
  const { rows } = await pool.query<DashboardUser & { scopes: string[] }>(
    `SELECT u.id, u.name, u.email, u."emailVerified", u.image, u.handle, u."githubLogin", k.scopes
       FROM personal_api_key k JOIN "user" u ON u.id = k.user_id
      WHERE k.digest = $1 FOR SHARE OF k`,
    [digest],
  );
  const row = rows[0];
  if (!row) return null;
  const { scopes, ...rawUser } = row;
  const user: DashboardUser = {
    id: rawUser.id,
    name: rawUser.name,
    email: rawUser.email,
    emailVerified: rawUser.emailVerified === true,
    image: rawUser.image ?? null,
    handle: rawUser.handle ?? null,
    githubLogin: rawUser.githubLogin ?? null,
  };
  return { user, scopes };
}

export type AuthOutcome =
  | { ok: true; actor: AuthActor }
  | { ok: false; status: 401 | 403; code: string; message: string; user?: DashboardUser | null };

/**
 * Authenticate a request via:
 * 1. Operator ADMIN_TOKEN (Bearer)
 * 2. Personal API Key (Bearer gzk_..., requires `account` scope; never falls back to cookies)
 * 3. Cross-subdomain Better Auth session (cookie or non-gzk_ Bearer token; rejects `gizlet-publish`)
 */
export async function authenticate(
  request: Request,
  env: Env,
  pool: Pool,
  opts: { allowNonStaff?: boolean; requireAdminToken?: boolean } = {},
): Promise<AuthOutcome> {
  const token = extractBearer(request.headers);

  if (opts.requireAdminToken) {
    if (!env.ADMIN_TOKEN || !token || !(await timingSafeEqual(token, env.ADMIN_TOKEN))) {
      return { ok: false, status: 401, code: "unauthorized", message: "operator ADMIN_TOKEN required" };
    }
    return {
      ok: true,
      actor: {
        actorType: "admin_token",
        user: null,
        userId: null,
        email: null,
        roles: ["admin", "editor", "curator"],
        isBootstrapAdmin: false,
        usedCookie: false,
        sessionId: null,
        sessionToken: null,
      },
    };
  }

  // 1. Operator ADMIN_TOKEN
  if (token && env.ADMIN_TOKEN && (await timingSafeEqual(token, env.ADMIN_TOKEN))) {
    return {
      ok: true,
      actor: {
        actorType: "admin_token",
        user: null,
        userId: null,
        email: null,
        roles: ["admin", "editor", "curator"],
        isBootstrapAdmin: false,
        usedCookie: false,
        sessionId: null,
        sessionToken: null,
      },
    };
  }

  // 2. Personal API Key (`gzk_...`): never fall back to ambient cookies.
  if (token?.startsWith(API_KEY_PREFIX)) {
    const found = await lookupApiKeyAccount(pool, token);
    if (!found || !found.scopes.includes("account")) {
      return { ok: false, status: 401, code: "unauthorized", message: "invalid or unscoped personal API key" };
    }
    const bootstrap = isBootstrapAdmin(found.user, env.BOOTSTRAP_ADMINS);
    const roles = effectiveRoles(await dbRolesOf(pool, found.user.id), bootstrap);
    if (!opts.allowNonStaff && roles.length === 0) {
      return { ok: false, status: 403, code: "not_staff", message: "staff role required", user: found.user };
    }
    return {
      ok: true,
      actor: {
        actorType: "api_key",
        user: found.user,
        userId: found.user.id,
        email: found.user.email,
        roles,
        isBootstrapAdmin: bootstrap,
        usedCookie: false,
        sessionId: null,
        sessionToken: null,
      },
    };
  }

  // 3. Read-only Better Auth session verification (signed cookie or bearer session token; never mutates PG)
  const resolved = await resolveSessionToken(request.headers, env);
  if (!resolved) {
    return { ok: false, status: 401, code: "unauthorized", message: "sign in at gizlet.io first" };
  }
  const found = await lookupSessionReadOnly(pool, resolved.token);
  if (!found) {
    return { ok: false, status: 401, code: "unauthorized", message: "sign in at gizlet.io first" };
  }
  if (found.session.clientId === PUBLISH_CLIENT) {
    return { ok: false, status: 403, code: "scope", message: "gizlet-publish sessions cannot access the dashboard" };
  }
  const { user, session: sess } = found;
  const bootstrap = isBootstrapAdmin(user, env.BOOTSTRAP_ADMINS);
  const roles = effectiveRoles(await dbRolesOf(pool, user.id), bootstrap);
  if (!opts.allowNonStaff && roles.length === 0) {
    return { ok: false, status: 403, code: "not_staff", message: "staff role required", user };
  }
  return {
    ok: true,
    actor: {
      actorType: "session",
      user,
      userId: user.id,
      email: user.email,
      roles,
      isBootstrapAdmin: bootstrap,
      usedCookie: resolved.usedCookie,
      sessionId: sess.id,
      sessionToken: sess.token,
    },
  };
}

/**
 * Enforce CSRF Origin & Content-Type rules on mutating requests.
 * - Rejects `Origin: null` unconditionally on every mutating request (sandboxed frame defense).
 * - For cookie-authenticated mutating requests, requires exact `Origin === DASHBOARD_ORIGIN`
 *   and `Content-Type: application/json` (or `image/*` for image uploads; optional body for sign-out).
 */
export function checkCsrf(
  request: Request,
  env: Pick<Env, "DASHBOARD_ORIGIN">,
  actor: Pick<AuthActor, "usedCookie">,
  opts: { allowImage?: boolean; allowBinary?: boolean; allowEmptyBody?: boolean } = {},
): { status: 400 | 403; code: string; message: string } | null {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;

  const origin = request.headers.get("origin");
  if (origin === "null") {
    return { status: 403, code: "invalid_origin", message: "requests from a sandboxed frame are forbidden" };
  }

  const expected = normalizeOrigin(env.DASHBOARD_ORIGIN);
  if (actor.usedCookie) {
    if (!origin || origin !== expected) {
      return { status: 403, code: "invalid_origin", message: `Origin must match ${expected}` };
    }
    const ct = (request.headers.get("content-type") ?? "").toLowerCase();
    if (opts.allowImage) {
      if (!ct.startsWith("image/")) {
        return { status: 400, code: "bad_request", message: "Content-Type must be image/*" };
      }
    } else if (opts.allowBinary) {
      // Raw binary upload (PUT); Origin === DASHBOARD_ORIGIN is already verified above.
    } else if (!opts.allowEmptyBody) {
      if (!ct.startsWith("application/json")) {
        return { status: 400, code: "bad_request", message: "Content-Type must be application/json" };
      }
    } else if (ct && !ct.startsWith("application/json")) {
      return { status: 400, code: "bad_request", message: "Content-Type must be application/json" };
    }
  } else if (origin && origin !== expected) {
    return { status: 403, code: "invalid_origin", message: `Origin must match ${expected}` };
  }

  return null;
}

export function clearSessionCookieHeaders(env: Pick<Env, "SITE_ORIGIN">): string[] {
  const site = new URL(env.SITE_ORIGIN);
  const local = site.hostname === "localhost" || site.hostname === "127.0.0.1";
  const secure = site.protocol === "https:" ? "; Secure" : "";
  const names = ["better-auth.session_token", "__Secure-better-auth.session_token"];
  const cookies: string[] = [];
  for (const name of names) {
    cookies.push(`${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`);
    if (!local) {
      cookies.push(`${name}=; Domain=${site.hostname}; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`);
    }
  }
  return cookies;
}

export function apiError(
  c: Context<{ Bindings: Env }>,
  status: 400 | 401 | 403 | 404 | 409 | 413 | 500 | 502 | 503,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  return c.json({ error: { code, message, ...extra } }, status, { "cache-control": "no-store" });
}

export interface GuardOptions {
  role?: Role;
  allowNonStaff?: boolean;
  requireAdminToken?: boolean;
  allowImage?: boolean;
  allowBinary?: boolean;
  allowEmptyBody?: boolean;
}

/** Unified staff/admin request wrapper handling PG pool lifecycle, auth, RBAC, and CSRF. */
export async function withStaff(
  c: Context<{ Bindings: Env }>,
  opts: GuardOptions,
  handler: (actor: AuthActor, pool: Pool) => Promise<Response>,
): Promise<Response> {
  // Fast reject Origin: null even before DB work.
  if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method.toUpperCase()) && c.req.header("origin") === "null") {
    return apiError(c, 403, "invalid_origin", "requests from a sandboxed frame are forbidden");
  }
  return withPg(c.env, c.executionCtx, async (pool) => {
    const res = await authenticate(c.req.raw, c.env, pool, {
      allowNonStaff: opts.allowNonStaff,
      requireAdminToken: opts.requireAdminToken,
    });
    if (!res.ok) {
      return apiError(c, res.status, res.code, res.message, res.user ? { user: res.user } : {});
    }
    const { actor } = res;
    const csrf = checkCsrf(c.req.raw, c.env, actor, {
      allowImage: opts.allowImage,
      allowBinary: opts.allowBinary,
      allowEmptyBody: opts.allowEmptyBody,
    });
    if (csrf) return apiError(c, csrf.status, csrf.code, csrf.message);

    if (opts.role && !hasRole(actor.roles, opts.role)) {
      return apiError(c, 403, `not_${opts.role}`, `${opts.role} role required`);
    }
    return handler(actor, pool);
  });
}
