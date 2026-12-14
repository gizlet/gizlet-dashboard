import { createHash, timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { bearer } from "better-auth/plugins/bearer";
import { Pool } from "pg";
import type { Context } from "hono";
import type { Env } from "./env.ts";
import { hasRole, rolesOf, type Role } from "./lib/roles.ts";

export const PUBLISH_CLIENT = "gizlet-publish";
const API_KEY_PREFIX = "gzk_";
const API_KEY_RE = /^gzk_[A-Za-z0-9_-]{43}$/;

export type ActorType = "session" | "api_key" | "admin_token";

export interface DashboardUser {
  id: string;
  name: string;
  email: string;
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

/** Read-only Better Auth instance sharing gizlet.io's BETTER_AUTH_SECRET and Neon PG pool. */
export function verifyAuthOptions(env: Pick<Env, "SITE_ORIGIN" | "DASHBOARD_ORIGIN" | "BETTER_AUTH_SECRET">, pool: Pool): BetterAuthOptions {
  const site = new URL(env.SITE_ORIGIN);
  const local = site.hostname === "localhost" || site.hostname === "127.0.0.1";
  return {
    appName: "Gizlet",
    baseURL: env.SITE_ORIGIN,
    basePath: "/api/v1/auth",
    secret: env.BETTER_AUTH_SECRET,
    database: pool,
    trustedOrigins: [normalizeOrigin(env.SITE_ORIGIN), normalizeOrigin(env.DASHBOARD_ORIGIN)],
    user: {
      additionalFields: {
        githubLogin: { type: "string", required: false, input: false },
        handle: { type: "string", required: false, input: false },
      },
    },
    session: {
      additionalFields: {
        clientId: { type: "string", required: false, input: false },
      },
    },
    advanced: {
      crossSubDomainCookies: local ? { enabled: false } : { enabled: true, domain: site.hostname },
      useSecureCookies: site.protocol === "https:",
      database: { validateSchema: false },
    },
    plugins: [bearer()],
  };
}

export async function withPg<T>(
  env: Pick<Env, "HYPERDRIVE">,
  ctx: { waitUntil(p: Promise<unknown>): void },
  fn: (pool: Pool) => Promise<T>,
): Promise<T> {
  const pool = new Pool({ connectionString: env.HYPERDRIVE.connectionString, max: 1 });
  try {
    return await fn(pool);
  } finally {
    ctx.waitUntil(pool.end().catch(() => {}));
  }
}

async function lookupApiKeyAccount(pool: Pool, key: string): Promise<{ user: DashboardUser; scopes: string[] } | null> {
  if (!API_KEY_RE.test(key)) return null;
  const digest = createHash("sha256").update(key).digest("hex");
  const { rows } = await pool.query<DashboardUser & { scopes: string[] }>(
    `SELECT u.id, u.name, u.email, u.image, u.handle, u."githubLogin", k.scopes
       FROM personal_api_key k JOIN "user" u ON u.id = k.user_id
      WHERE k.digest = $1 FOR SHARE OF k`,
    [digest],
  );
  const row = rows[0];
  if (!row) return null;
  const { scopes, ...user } = row;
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
    const roles = await rolesOf(pool, found.user.id);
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
        usedCookie: false,
        sessionId: null,
        sessionToken: null,
      },
    };
  }

  // 3. Better Auth session (cookie or bearer session token)
  const auth = betterAuth(verifyAuthOptions(env, pool));
  const sessionResult = await auth.api.getSession({ headers: request.headers });
  if (!sessionResult) {
    return { ok: false, status: 401, code: "unauthorized", message: "sign in at gizlet.io first" };
  }
  const sess = sessionResult.session as { id: string; token: string; clientId?: string | null };
  if (sess.clientId === PUBLISH_CLIENT) {
    return { ok: false, status: 403, code: "scope", message: "gizlet-publish sessions cannot access the dashboard" };
  }
  const rawUser = sessionResult.user as {
    id: string;
    name: string;
    email: string;
    image?: string | null;
    handle?: string | null;
    githubLogin?: string | null;
  };
  const user: DashboardUser = {
    id: rawUser.id,
    name: rawUser.name,
    email: rawUser.email,
    image: rawUser.image ?? null,
    handle: rawUser.handle ?? null,
    githubLogin: rawUser.githubLogin ?? null,
  };
  const roles = await rolesOf(pool, user.id);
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
      usedCookie: !token,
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
  opts: { allowImage?: boolean; allowEmptyBody?: boolean } = {},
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
  status: 400 | 401 | 403 | 404 | 409 | 413 | 500 | 502,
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
      allowEmptyBody: opts.allowEmptyBody,
    });
    if (csrf) return apiError(c, csrf.status, csrf.code, csrf.message);

    if (opts.role && !hasRole(actor.roles, opts.role)) {
      return apiError(c, 403, `not_${opts.role}`, `${opts.role} role required`);
    }
    return handler(actor, pool);
  });
}
