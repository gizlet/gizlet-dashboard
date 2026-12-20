import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import { LINK_MAX, LINK_MIN } from "../lib/links.ts";
import {
  effectiveRoles,
  findStaffUser,
  isBootstrapAdmin,
  isRole,
  orderRoles,
  parseBootstrapAdmins,
  setRole,
  staffMembers,
  type Role,
} from "../lib/roles.ts";

const DEFAULT_APP_PACKAGE_LIMIT_MIB = 100;
const MAX_APP_PACKAGE_LIMIT_MIB = 65_536;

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
  appPackageLimitBytes: string | number | null;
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
              u."xLogin", u."discordUsername", u."linkMinLength", u."appPackageLimitBytes", u."createdAt",
              coalesce((SELECT array_agg(r.role) FROM "staffRole" r WHERE r."userId" = u.id), ARRAY[]::text[]) AS roles,
              coalesce((SELECT array_agg(DISTINCT a."providerId") FROM "account" a WHERE a."userId" = u.id), ARRAY[]::text[]) AS providers,
              (SELECT count(*) FROM "session" s WHERE s."userId" = u.id AND s."clientId" IS NOT NULL) AS device_count,
              (SELECT count(*) FROM personal_api_key k WHERE k.user_id = u.id) AS api_key_count,
              (SELECT count(*) FROM cloud_profile p WHERE p."userId" = u.id AND p."deletedAt" IS NULL) AS cloud_profiles,
              coalesce((SELECT sum(b.size) FROM cloud_blob b JOIN cloud_profile p ON p.id = b."profileId" WHERE p."userId" = u.id AND p."deletedAt" IS NULL), 0) AS cloud_bytes
         FROM "user" u
        ${filter}
        ORDER BY u.id ASC
        LIMIT ${limitParam}
        FOR SHARE OF u`,
      params,
    );

    const bootstrapCfg = parseBootstrapAdmins(c.env.BOOTSTRAP_ADMINS);
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    return c.json(
      {
        users: page.map((u) => {
          const emailVerified = u.emailVerified === true;
          const dbRoles = orderRoles(u.roles ?? []);
          const bootstrap = isBootstrapAdmin(
            { id: u.id, email: u.email, emailVerified },
            bootstrapCfg,
          );
          return {
            id: u.id,
            name: u.name,
            email: u.email,
            email_verified: emailVerified,
            image: u.image,
            handle: u.handle,
            github_login: u.githubLogin,
            x_login: u.xLogin,
            discord_username: u.discordUsername,
            link_min_length: u.linkMinLength ?? 6,
            app_package_limit_mib: Math.round(Number(u.appPackageLimitBytes ?? DEFAULT_APP_PACKAGE_LIMIT_MIB * 1024 * 1024) / (1024 * 1024)),
            roles: effectiveRoles(dbRoles, bootstrap),
            db_roles: dbRoles,
            is_bootstrap_admin: bootstrap,
            providers: u.providers ?? [],
            device_count: Number(u.device_count ?? 0),
            api_key_count: Number(u.api_key_count ?? 0),
            cloud_profiles: Number(u.cloud_profiles ?? 0),
            cloud_bytes: Number(u.cloud_bytes ?? 0),
            created_at: new Date(u.createdAt).toISOString(),
          };
        }),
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

userRoutes.put("/api/v1/users/:id/app-package-limit", (c) =>
  withStaff(c, { role: "admin" }, async (actor, pool) => {
    const who = c.req.param("id").trim();
    const body = (await c.req.json().catch(() => null)) as { limit_mib?: unknown } | null;
    const limitMib = body?.limit_mib;
    if (typeof limitMib !== "number" || !Number.isSafeInteger(limitMib) || limitMib < 1 || limitMib > MAX_APP_PACKAGE_LIMIT_MIB) {
      return apiError(c, 400, "bad_request", `limit_mib must be an integer between 1 and ${MAX_APP_PACKAGE_LIMIT_MIB}`);
    }

    const byEmail = who.includes("@");
    const before = await pool.query<{ id: string; email: string; appPackageLimitBytes: string | number | null }>(
      `SELECT id, email, "appPackageLimitBytes" FROM "user" WHERE ${byEmail ? "lower(email) = lower($1)" : "id = $1"}`,
      [who],
    );
    const target = before.rows[0];
    if (!target) return apiError(c, 404, "not_found", "no such user");

    const limitBytes = limitMib * 1024 * 1024;
    await pool.query(`UPDATE "user" SET "appPackageLimitBytes" = $1, "updatedAt" = now() WHERE id = $2`, [limitBytes, target.id]);

    await writeAudit(c.env, c.req.raw, actor, {
      action: "user.app_package_limit",
      targetType: "user",
      targetId: target.id,
      before: { app_package_limit_mib: Math.round(Number(target.appPackageLimitBytes ?? DEFAULT_APP_PACKAGE_LIMIT_MIB * 1024 * 1024) / (1024 * 1024)) },
      after: { app_package_limit_mib: limitMib },
    });

    return c.json(
      { user_id: target.id, email: target.email, app_package_limit_mib: limitMib },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

userRoutes.get("/api/v1/staff/members", (c) =>
  withStaff(c, { role: "admin" }, async (_actor, pool) => {
    const members = await staffMembers(pool, c.env.BOOTSTRAP_ADMINS);
    return c.json({ members }, 200, { "cache-control": "no-store" });
  }),
);

const webRoleHandler = (granted: boolean) => (c: Parameters<typeof withStaff>[0]) =>
  withStaff(c, { role: "admin", allowEmptyBody: true }, async (actor, pool) => {
    const userId = (c.req.param("id") ?? "").trim();
    const role = (c.req.param("role") ?? "").trim();
    if (!isRole(role)) {
      return apiError(c, 400, "bad_request", "role must be admin, editor, or curator");
    }

    if (role === "admin") {
      if (!actor.isBootstrapAdmin && actor.actorType !== "admin_token") {
        return apiError(
          c,
          403,
          "bootstrap_admin_required",
          "only bootstrap admins or operator ADMIN_TOKEN can grant or revoke the admin role",
        );
      }
      const existing = await findStaffUser(pool, userId, c.env.BOOTSTRAP_ADMINS);
      if (!existing || existing.user_id !== userId) {
        return apiError(c, 404, "no_user", "no such user");
      }
      if (existing.is_bootstrap_admin) {
        return apiError(
          c,
          409,
          "protected_bootstrap_admin",
          "bootstrap admins configured in BOOTSTRAP_ADMINS cannot be modified via API",
        );
      }
      if (!granted && actor.userId && actor.userId === userId) {
        return apiError(c, 409, "cannot_revoke_self", "cannot revoke your own admin role");
      }
    } else {
      const existing = await findStaffUser(pool, userId, c.env.BOOTSTRAP_ADMINS);
      if (!existing || existing.user_id !== userId) {
        return apiError(c, 404, "no_user", "no such user");
      }
      if (existing.roles.includes("admin")) {
        return apiError(c, 409, "is_admin", "admin already implies editor and curator roles");
      }
    }

    const updated = await setRole(pool, userId, role, granted, actor.userId, c.env.BOOTSTRAP_ADMINS);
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
    const existing = await findStaffUser(pool, userId, c.env.BOOTSTRAP_ADMINS);
    if (!existing || existing.user_id !== userId) {
      return apiError(c, 404, "not_found", "no such user");
    }
    if (role === "admin" && existing.is_bootstrap_admin) {
      return apiError(
        c,
        409,
        "protected_bootstrap_admin",
        "bootstrap admins configured in BOOTSTRAP_ADMINS cannot be modified via API",
      );
    }
    const updated = await setRole(pool, userId, role, granted, null, c.env.BOOTSTRAP_ADMINS);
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
