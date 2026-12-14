import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import { LINK_MAX, LINK_MIN } from "../lib/links.ts";
import { findStaffUser, GRANTABLE, isRole, orderRoles, setRole, staffMembers, type Role } from "../lib/roles.ts";

export const userRoutes = new Hono<{ Bindings: Env }>();

interface UserRow {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  handle: string | null;
  githubLogin: string | null;
  xLogin: string | null;
  discordUsername: string | null;
  linkMinLength: number | null;
  createdAt: Date | string;
  roles: Role[] | null;
  providers: string[] | null;
  device_count: string;
  api_key_count: string;
  cloud_profiles: string;
  cloud_bytes: string;
}

userRoutes.get("/api/v1/users", (c) =>
  withStaff(c, { role: "admin" }, async (_actor, pool) => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 120);
    const cursor = (c.req.query("cursor") ?? "").trim();
    const limit = Math.min(100, Math.max(1, Number.parseInt(c.req.query("limit") ?? "40", 10) || 40));

    const where: string[] = [];
    const params: unknown[] = [];
    const addParam = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };

    if (q) {
      const like = addParam(`%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      const exact = addParam(q);
      where.push(
        `(u.id = ${exact} OR u.email ILIKE ${like} OR coalesce(u.handle, '') ILIKE ${like} OR coalesce(u."githubLogin", '') ILIKE ${like} OR u.name ILIKE ${like})`,
      );
    }
    if (cursor) {
      const cParam = addParam(cursor);
      where.push(`u.id > ${cParam}`);
    }

    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const limitParam = addParam(limit + 1);

    const { rows } = await pool.query<UserRow>(
      `SELECT u.id, u.name, u.email, u."emailVerified", u.image, u.handle, u."githubLogin",
              u."xLogin", u."discordUsername", u."linkMinLength", u."createdAt",
              coalesce((SELECT array_agg(r.role) FROM "staffRole" r WHERE r."userId" = u.id), ARRAY[]::text[]) AS roles,
              coalesce((SELECT array_agg(DISTINCT a."providerId") FROM "account" a WHERE a."userId" = u.id), ARRAY[]::text[]) AS providers,
              (SELECT count(*) FROM "session" s WHERE s."userId" = u.id AND s."clientId" IS NOT NULL) AS device_count,
              (SELECT count(*) FROM personal_api_key k WHERE k.user_id = u.id) AS api_key_count,
              (SELECT count(*) FROM cloud_profile p WHERE p."userId" = u.id AND p."deletedAt" IS NULL) AS cloud_profiles,
              coalesce((SELECT sum(b.size) FROM cloud_blob b JOIN cloud_profile p ON p.id = b."profileId" WHERE p."userId" = u.id AND p."deletedAt" IS NULL), 0) AS cloud_bytes
         FROM "user" u
        ${filter}
        ORDER BY u.id ASC
        LIMIT ${limitParam}`,
      params,
    );

    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    return c.json(
      {
        users: page.map((u) => ({
          id: u.id,
          name: u.name,
          email: u.email,
          email_verified: Boolean(u.emailVerified),
          image: u.image,
          handle: u.handle,
          github_login: u.githubLogin,
          x_login: u.xLogin,
          discord_username: u.discordUsername,
          link_min_length: u.linkMinLength ?? 6,
          roles: orderRoles(u.roles ?? []),
          providers: u.providers ?? [],
          device_count: Number(u.device_count ?? 0),
          api_key_count: Number(u.api_key_count ?? 0),
          cloud_profiles: Number(u.cloud_profiles ?? 0),
          cloud_bytes: Number(u.cloud_bytes ?? 0),
          created_at: new Date(u.createdAt).toISOString(),
        })),
        next_cursor: more ? page[page.length - 1]!.id : null,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

userRoutes.put("/api/v1/users/:id/link-min-length", (c) =>
  withStaff(c, { role: "admin" }, async (actor, pool) => {
    const who = c.req.param("id").trim();
    const body = (await c.req.json().catch(() => null)) as { min_length?: unknown } | null;
    const minLength = body?.min_length;
    if (typeof minLength !== "number" || !Number.isSafeInteger(minLength) || minLength < LINK_MIN || minLength > LINK_MAX) {
      return apiError(c, 400, "bad_request", `min_length must be an integer between ${LINK_MIN} and ${LINK_MAX}`);
    }

    const byEmail = who.includes("@");
    const before = await pool.query<{ id: string; email: string; linkMinLength: number | null }>(
      `SELECT id, email, "linkMinLength" FROM "user" WHERE ${byEmail ? "lower(email) = lower($1)" : "id = $1"}`,
      [who],
    );
    const target = before.rows[0];
    if (!target) return apiError(c, 404, "not_found", "no such user");

    await pool.query(`UPDATE "user" SET "linkMinLength" = $1, "updatedAt" = now() WHERE id = $2`, [minLength, target.id]);

    await writeAudit(c.env, c.req.raw, actor, {
      action: "user.link_min_length",
      targetType: "user",
      targetId: target.id,
      before: { link_min_length: target.linkMinLength ?? 6 },
      after: { link_min_length: minLength },
    });

    return c.json(
      { user_id: target.id, email: target.email, link_min_length: minLength },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

userRoutes.get("/api/v1/staff/members", (c) =>
  withStaff(c, { role: "admin" }, async (_actor, pool) => {
    const members = await staffMembers(pool);
    return c.json({ members }, 200, { "cache-control": "no-store" });
  }),
);

const webRoleHandler = (granted: boolean) => (c: Parameters<typeof withStaff>[0]) =>
  withStaff(c, { role: "admin", allowEmptyBody: true }, async (actor, pool) => {
    const userId = (c.req.param("id") ?? "").trim();
    const role = (c.req.param("role") ?? "").trim();
    if (!(GRANTABLE as readonly string[]).includes(role)) {
      return apiError(c, 400, "bad_request", "role must be editor or curator (admin role is managed via pnpm role / ADMIN_TOKEN)");
    }
    const existing = await findStaffUser(pool, userId);
    if (!existing || existing.user_id !== userId) {
      return apiError(c, 404, "no_user", "no such user");
    }
    if (existing.roles.includes("admin")) {
      return apiError(c, 409, "is_admin", "admins are managed with the operator ADMIN_TOKEN");
    }

    const updated = await setRole(pool, userId, role as Role, granted, actor.userId);
    if (!updated) return apiError(c, 404, "no_user", "no such user");

    await writeAudit(c.env, c.req.raw, actor, {
      action: granted ? "role.grant" : "role.revoke",
      targetType: "user",
      targetId: userId,
      before: { roles: updated.before.roles },
      after: { roles: updated.after.roles },
      reason: `role ${role}`,
    });

    return c.json({ user: updated.after }, 200, { "cache-control": "no-store" });
  });

userRoutes.put("/api/v1/staff/members/:id/roles/:role", webRoleHandler(true));
userRoutes.delete("/api/v1/staff/members/:id/roles/:role", webRoleHandler(false));

/** Operator-only role management (including `admin`), exclusively authenticated by ADMIN_TOKEN. */
const adminTokenRoleHandler = (granted: boolean) => (c: Parameters<typeof withStaff>[0]) =>
  withStaff(c, { requireAdminToken: true, allowEmptyBody: true }, async (actor, pool) => {
    const userId = (c.req.param("id") ?? "").trim();
    const role = (c.req.param("role") ?? "").trim();
    if (!isRole(role)) {
      return apiError(c, 400, "bad_request", "role must be admin, editor, or curator");
    }
    const updated = await setRole(pool, userId, role, granted, null);
    if (!updated) return apiError(c, 404, "not_found", "no such user");

    await writeAudit(c.env, c.req.raw, actor, {
      action: granted ? "role.grant.admin_token" : "role.revoke.admin_token",
      targetType: "user",
      targetId: userId,
      before: { roles: updated.before.roles },
      after: { roles: updated.after.roles },
      reason: `operator ${granted ? "granted" : "revoked"} ${role}`,
    });

    return c.json({ user: updated.after }, 200, { "cache-control": "no-store" });
  });

userRoutes.put("/api/v1/admin/users/:id/roles/:role", adminTokenRoleHandler(true));
userRoutes.delete("/api/v1/admin/users/:id/roles/:role", adminTokenRoleHandler(false));
