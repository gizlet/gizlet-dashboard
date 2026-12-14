import type { Pool } from "pg";

export const ROLES = ["admin", "editor", "curator"] as const;
export type Role = (typeof ROLES)[number];
export const GRANTABLE: readonly Role[] = ["editor", "curator"];

export const isRole = (v: unknown): v is Role => typeof v === "string" && (ROLES as readonly string[]).includes(v);

export const hasRole = (roles: readonly Role[], required: Role): boolean =>
  roles.includes("admin") || roles.includes(required);

export const orderRoles = (roles: readonly Role[]): Role[] => ROLES.filter((r) => roles.includes(r));

/** Read an account's staff roles live from Postgres with FOR SHARE to bypass Hyperdrive query cache. */
export async function rolesOf(pool: Pool, userId: string): Promise<Role[]> {
  const { rows } = await pool.query<{ role: Role }>(
    `SELECT role FROM "staffRole" WHERE "userId" = $1 FOR SHARE`,
    [userId],
  );
  return orderRoles(rows.map((r) => r.role));
}

export interface StaffUser {
  user_id: string;
  name: string;
  email: string;
  handle: string | null;
  github_login: string | null;
  roles: Role[];
}

type Row = {
  id: string;
  name: string;
  email: string;
  handle: string | null;
  githubLogin: string | null;
  roles: Role[] | null;
};

const toStaffUser = (r: Row): StaffUser => ({
  user_id: r.id,
  name: r.name,
  email: r.email,
  handle: r.handle,
  github_login: r.githubLogin,
  roles: orderRoles(r.roles ?? []),
});

const WITH_ROLES = `SELECT u.id, u.name, u.email, u.handle, u."githubLogin",
  array_remove(array_agg(r.role), NULL) AS roles
  FROM "user" u LEFT JOIN "staffRole" r ON r."userId" = u.id`;

export async function staffMembers(pool: Pool): Promise<StaffUser[]> {
  const { rows } = await pool.query<Row>(
    `${WITH_ROLES} WHERE u.id IN (SELECT "userId" FROM "staffRole") GROUP BY u.id
      ORDER BY bool_or(r.role = 'admin') DESC, min(r."createdAt")`,
  );
  return rows.map(toStaffUser);
}

export async function findStaffUser(pool: Pool, who: string): Promise<StaffUser | null> {
  const trimmed = who.trim();
  const byEmail = trimmed.includes("@");
  const { rows } = await pool.query<Row>(
    `${WITH_ROLES} WHERE ${byEmail ? "lower(u.email) = lower($1)" : "u.id = $1"} GROUP BY u.id`,
    [trimmed],
  );
  return rows[0] ? toStaffUser(rows[0]) : null;
}

export async function setRole(
  pool: Pool,
  userId: string,
  role: Role,
  granted: boolean,
  grantedBy: string | null,
): Promise<{ before: StaffUser; after: StaffUser } | null> {
  const before = await findStaffUser(pool, userId);
  if (!before || before.user_id !== userId) return null;
  if (granted) {
    await pool.query(
      `INSERT INTO "staffRole" ("userId", role, "grantedBy") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [userId, role, grantedBy],
    );
  } else {
    await pool.query(`DELETE FROM "staffRole" WHERE "userId" = $1 AND role = $2`, [userId, role]);
  }
  const after: StaffUser = {
    ...before,
    roles: orderRoles(granted ? [...before.roles, role] : before.roles.filter((r) => r !== role)),
  };
  return { before, after };
}
