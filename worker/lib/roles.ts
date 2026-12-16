import type { Pool } from "pg";

export const ROLES = ["admin", "editor", "curator"] as const;
export type Role = (typeof ROLES)[number];

export const isRole = (v: unknown): v is Role => typeof v === "string" && (ROLES as readonly string[]).includes(v);

export const hasRole = (roles: readonly Role[], required: Role): boolean =>
  roles.includes("admin") || roles.includes(required);

export const orderRoles = (roles: readonly Role[]): Role[] => ROLES.filter((r) => roles.includes(r));

export interface BootstrapAdminsConfig {
  ids: ReadonlySet<string>;
  emails: ReadonlySet<string>;
}

export interface BootstrapMatchUser {
  id: string;
  email?: string | null;
  emailVerified?: boolean | null;
}

/**
 * Parse comma-separated `BOOTSTRAP_ADMINS` config (`id:<userId>` or `email:<address>`).
 * Explicitly ignores empty entries, bare values, and mutable fields such as `handle:` or `github:`.
 */
export function parseBootstrapAdmins(raw?: string | null): BootstrapAdminsConfig {
  const ids = new Set<string>();
  const emails = new Set<string>();
  if (!raw) return { ids, emails };
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const colon = entry.indexOf(":");
    if (colon <= 0) continue;
    const kind = entry.slice(0, colon).trim().toLowerCase();
    const value = entry.slice(colon + 1).trim();
    if (!value || /\s/.test(value)) continue;
    if (kind === "id") {
      ids.add(value);
    } else if (kind === "email" && value.includes("@")) {
      emails.add(value.toLowerCase());
    }
  }
  return { ids, emails };
}

function toBootstrapConfig(rawOrConfig?: string | null | BootstrapAdminsConfig): BootstrapAdminsConfig {
  if (rawOrConfig && typeof rawOrConfig === "object") return rawOrConfig;
  return parseBootstrapAdmins(rawOrConfig);
}

/**
 * Match a user against `BOOTSTRAP_ADMINS`:
 * - `id:<userId>` matches exact Better Auth `"user".id`
 * - `email:<address>` matches case-insensitive `"user".email` ONLY when `"emailVerified" === true`
 */
export function isBootstrapAdmin(
  user: BootstrapMatchUser | null | undefined,
  rawOrConfig?: string | null | BootstrapAdminsConfig,
): boolean {
  if (!user) return false;
  const cfg = toBootstrapConfig(rawOrConfig);
  if (cfg.ids.size === 0 && cfg.emails.size === 0) return false;
  if (user.id && cfg.ids.has(user.id)) return true;
  if (user.emailVerified === true && typeof user.email === "string") {
    const normalized = user.email.trim().toLowerCase();
    if (normalized && cfg.emails.has(normalized)) return true;
  }
  return false;
}

/** Overlay config-level Bootstrap Admin onto dynamic Postgres `"staffRole"` rows. */
export function effectiveRoles(dbRoles: readonly Role[], bootstrapAdmin: boolean): Role[] {
  return orderRoles(bootstrapAdmin ? ["admin", ...dbRoles] : dbRoles);
}

/** Read an account's database staff roles live from Postgres with FOR SHARE to bypass Hyperdrive query cache. */
export async function dbRolesOf(pool: Pool, userId: string): Promise<Role[]> {
  const { rows } = await pool.query<{ role: Role }>(
    `SELECT role FROM "staffRole" WHERE "userId" = $1 FOR SHARE`,
    [userId],
  );
  return orderRoles(rows.map((r) => r.role));
}

/** Compute an account's effective staff roles by overlaying `BOOTSTRAP_ADMINS` onto live Postgres `"staffRole"`. */
export async function rolesOf(
  pool: Pool,
  user: string | BootstrapMatchUser,
  bootstrapAdmins?: string | null | BootstrapAdminsConfig,
): Promise<Role[]> {
  const userId = typeof user === "string" ? user : user.id;
  const dbRoles = await dbRolesOf(pool, userId);
  const bootstrap = typeof user === "string" ? false : isBootstrapAdmin(user, bootstrapAdmins);
  return effectiveRoles(dbRoles, bootstrap);
}

export interface StaffUser {
  user_id: string;
  name: string;
  email: string;
  handle: string | null;
  github_login: string | null;
  roles: Role[];
  db_roles: Role[];
  is_bootstrap_admin: boolean;
}

type UserCoreRow = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  handle: string | null;
  githubLogin: string | null;
};

export async function staffMembers(
  pool: Pool,
  bootstrapAdmins?: string | null | BootstrapAdminsConfig,
): Promise<StaffUser[]> {
  const cfg = toBootstrapConfig(bootstrapAdmins);
  const { rows: roleRows } = await pool.query<{ userId: string; role: Role; createdAt: Date | string }>(
    `SELECT "userId", role, "createdAt" FROM "staffRole" ORDER BY "createdAt" ASC FOR SHARE`,
  );

  const dbRolesByUser = new Map<string, Role[]>();
  const firstGrantedAt = new Map<string, number>();
  for (const r of roleRows) {
    const list = dbRolesByUser.get(r.userId);
    if (list) list.push(r.role);
    else dbRolesByUser.set(r.userId, [r.role]);
    const ts = new Date(r.createdAt).getTime();
    if (Number.isFinite(ts) && !firstGrantedAt.has(r.userId)) {
      firstGrantedAt.set(r.userId, ts);
    }
  }

  const ids = [...new Set([...dbRolesByUser.keys(), ...cfg.ids])];
  const emails = [...cfg.emails];
  if (ids.length === 0 && emails.length === 0) return [];

  const { rows: userRows } = await pool.query<UserCoreRow>(
    `SELECT u.id, u.name, u.email, u."emailVerified", u.handle, u."githubLogin"
       FROM "user" u
      WHERE u.id = ANY($1::text[])
         OR (u."emailVerified" IS TRUE AND lower(btrim(u.email)) = ANY($2::text[]))
        FOR SHARE`,
    [ids, emails],
  );

  const members: StaffUser[] = [];
  for (const u of userRows) {
    const dbRoles = orderRoles(dbRolesByUser.get(u.id) ?? []);
    const bootstrap = isBootstrapAdmin(
      { id: u.id, email: u.email, emailVerified: u.emailVerified === true },
      cfg,
    );
    const roles = effectiveRoles(dbRoles, bootstrap);
    if (roles.length === 0) continue;
    members.push({
      user_id: u.id,
      name: u.name,
      email: u.email,
      handle: u.handle,
      github_login: u.githubLogin,
      roles,
      db_roles: dbRoles,
      is_bootstrap_admin: bootstrap,
    });
  }

  members.sort((a, b) => {
    if (a.is_bootstrap_admin !== b.is_bootstrap_admin) return a.is_bootstrap_admin ? -1 : 1;
    const aAdmin = a.roles.includes("admin");
    const bAdmin = b.roles.includes("admin");
    if (aAdmin !== bAdmin) return aAdmin ? -1 : 1;
    const aTs = firstGrantedAt.get(a.user_id) ?? Number.POSITIVE_INFINITY;
    const bTs = firstGrantedAt.get(b.user_id) ?? Number.POSITIVE_INFINITY;
    if (aTs !== bTs) return aTs - bTs;
    return a.user_id.localeCompare(b.user_id);
  });

  return members;
}

export async function findStaffUser(
  pool: Pool,
  who: string,
  bootstrapAdmins?: string | null | BootstrapAdminsConfig,
): Promise<StaffUser | null> {
  const trimmed = who.trim();
  if (!trimmed) return null;
  const byEmail = trimmed.includes("@");
  const { rows } = await pool.query<UserCoreRow>(
    `SELECT u.id, u.name, u.email, u."emailVerified", u.handle, u."githubLogin"
       FROM "user" u
      WHERE ${byEmail ? "lower(btrim(u.email)) = lower($1)" : "u.id = $1"}
        FOR SHARE`,
    [trimmed],
  );
  const u = rows[0];
  if (!u) return null;
  const dbRoles = await dbRolesOf(pool, u.id);
  const bootstrap = isBootstrapAdmin(
    { id: u.id, email: u.email, emailVerified: u.emailVerified === true },
    bootstrapAdmins,
  );
  return {
    user_id: u.id,
    name: u.name,
    email: u.email,
    handle: u.handle,
    github_login: u.githubLogin,
    roles: effectiveRoles(dbRoles, bootstrap),
    db_roles: dbRoles,
    is_bootstrap_admin: bootstrap,
  };
}

export async function setRole(
  pool: Pool,
  userId: string,
  role: Role,
  granted: boolean,
  grantedBy: string | null,
  bootstrapAdmins?: string | null | BootstrapAdminsConfig,
): Promise<{ before: StaffUser; after: StaffUser } | null> {
  const before = await findStaffUser(pool, userId, bootstrapAdmins);
  if (!before || before.user_id !== userId) return null;
  if (granted) {
    await pool.query(
      `INSERT INTO "staffRole" ("userId", role, "grantedBy") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [userId, role, grantedBy],
    );
  } else {
    await pool.query(`DELETE FROM "staffRole" WHERE "userId" = $1 AND role = $2`, [userId, role]);
  }
  const afterDbRoles = orderRoles(
    granted ? [...before.db_roles, role] : before.db_roles.filter((r) => r !== role),
  );
  const after: StaffUser = {
    ...before,
    db_roles: afterDbRoles,
    roles: effectiveRoles(afterDbRoles, before.is_bootstrap_admin),
  };
  return { before, after };
}
