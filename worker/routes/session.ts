import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, clearSessionCookieHeaders, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import { hasRole } from "../lib/roles.ts";

export const sessionRoutes = new Hono<{ Bindings: Env }>();

sessionRoutes.get("/api/v1/healthz", (c) =>
  c.json({ ok: true, service: "gizlet-dashboard" }, 200, { "cache-control": "no-store" }),
);

sessionRoutes.get("/api/v1/session", (c) =>
  withStaff(c, {}, async (actor) => {
    const isAdmin = actor.roles.includes("admin");
    const canManageAdmins = actor.isBootstrapAdmin || actor.actorType === "admin_token";
    return c.json(
      {
        actor_type: actor.actorType,
        user: actor.user,
        roles: actor.roles,
        is_bootstrap_admin: actor.isBootstrapAdmin,
        site_origin: c.env.SITE_ORIGIN,
        dashboard_origin: c.env.DASHBOARD_ORIGIN,
        abilities: {
          overview: true,
          gizlets: hasRole(actor.roles, "curator"),
          featured: hasRole(actor.roles, "curator"),
          releases_read: hasRole(actor.roles, "curator"),
          releases_write: isAdmin,
          quality: hasRole(actor.roles, "curator"),
          blog: hasRole(actor.roles, "editor"),
          moderation: hasRole(actor.roles, "curator"),
          dmca_reverse: isAdmin,
          handhelds: hasRole(actor.roles, "curator"),
          platforms_read: hasRole(actor.roles, "curator"),
          platforms_write: isAdmin,
          links: isAdmin,
          users: isAdmin,
          manage_admins: canManageAdmins,
          fame: isAdmin,
          analytics: isAdmin,
          ops_health: isAdmin,
          audit_all: isAdmin,
        },
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

sessionRoutes.post("/api/v1/auth/sign-out", (c) =>
  withStaff(c, { allowNonStaff: true, allowEmptyBody: true }, async (actor, pool) => {
    let revoked = false;
    if (actor.sessionId) {
      const del = await pool.query(`DELETE FROM "session" WHERE id = $1`, [actor.sessionId]).catch(() => null);
      revoked = (del?.rowCount ?? 0) > 0;
    } else if (actor.sessionToken) {
      const del = await pool.query(`DELETE FROM "session" WHERE token = $1`, [actor.sessionToken]).catch(() => null);
      revoked = (del?.rowCount ?? 0) > 0;
    }
    await writeAudit(c.env, c.req.raw, actor, {
      action: "auth.sign_out",
      targetType: "session",
      targetId: actor.sessionId ?? actor.userId ?? actor.actorType,
      before: { actor_type: actor.actorType, session_id: actor.sessionId },
      after: { revoked },
    });
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    for (const cookie of clearSessionCookieHeaders(c.env)) {
      headers.append("set-cookie", cookie);
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }),
);

sessionRoutes.all("/api/v1/auth/*", (c) =>
  apiError(c, 404, "not_found", "authentication flows are hosted on gizlet.io"),
);
