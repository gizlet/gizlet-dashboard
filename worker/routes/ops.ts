import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { listAuditLogs, writeAudit } from "../audit.ts";
import { readPlatformReleases } from "../lib/releases-r2.ts";

export const opsRoutes = new Hono<{ Bindings: Env }>();

interface RegionalProbeRow {
  host: string;
  country: string;
  hour: number;
  total: number;
  ok: number;
  avg_latency: number | null;
}

opsRoutes.get("/api/v1/ops/health", (c) =>
  withStaff(c, { role: "admin" }, async (_actor, pool) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const currentHour = Math.floor(nowSec / 3600) * 3600;
    const probeSince = currentHour - 23 * 3600;

    const [probesRes, releases, pgCleanup, deletedGizletsRes, cloudSummary] = await Promise.all([
      c.env.STATUS_DB.prepare(
        `SELECT host, country, (bucket / 3600) * 3600 AS hour,
                count(*) AS total,
                sum(CASE WHEN http_status = 200 THEN 1 ELSE 0 END) AS ok,
                avg(latency_ms) AS avg_latency
           FROM status_probes
          WHERE bucket >= ?
          GROUP BY host, country, hour
          ORDER BY hour ASC`,
      )
        .bind(probeSince)
        .all<RegionalProbeRow>()
        .then((r) => r.results)
        .catch(() => [] as RegionalProbeRow[]),
      readPlatformReleases(c.env.BUCKET).catch(() => ({ os: { stable: null, dev: null }, macos: null, windows: null })),
      pool
        .query<{
          cloud_trash_count: string;
          cloud_trash_bytes: string;
          deletion_cleanup_count: string;
        }>(
          `SELECT
             (SELECT count(*) FROM cloud_trash) AS cloud_trash_count,
             coalesce((SELECT sum(size) FROM cloud_trash), 0) AS cloud_trash_bytes,
             (SELECT count(*) FROM account_deletion_cleanup) AS deletion_cleanup_count`,
        )
        .then((r) => ({
          cloud_trash_count: Number(r.rows[0]?.cloud_trash_count ?? 0),
          cloud_trash_bytes: Number(r.rows[0]?.cloud_trash_bytes ?? 0),
          deletion_cleanup_count: Number(r.rows[0]?.deletion_cleanup_count ?? 0),
        }))
        .catch(() => ({ cloud_trash_count: 0, cloud_trash_bytes: 0, deletion_cleanup_count: 0 })),
      c.env.DB.prepare("SELECT count(*) AS pending_purge FROM deleted_gizlets WHERE purged_at = 0")
        .first<{ pending_purge: number }>()
        .catch(() => ({ pending_purge: 0 })),
      c.env.CLOUD.list({ limit: 1 })
        .then((l) => ({ reachable: true, has_objects: l.objects.length > 0 }))
        .catch(() => ({ reachable: false, has_objects: false })),
    ]);

    const pairs: [string, string][] = [
      ["gizlet.io", "US"],
      ["gizlet.io", "JP"],
      ["gizlet.io", "CN"],
      ["gizlet.cc", "CN"],
      ["gizlet.cc", "JP"],
      ["gizlet.cc", "US"],
    ];

    const regions = pairs.map(([host, country]) => {
      const byHour = new Map(probesRes.filter((r) => r.host === host && r.country === country).map((r) => [r.hour, r]));
      let total = 0;
      let ok = 0;
      let latSum = 0;
      let latN = 0;
      const hours = Array.from({ length: 24 }, (_, idx) => {
        const h = probeSince + idx * 3600;
        const row = byHour.get(h);
        if (!row || row.total === 0) return { hour: new Date(h * 1000).toISOString(), status: "empty" as const, latency_ms: null };
        total += row.total;
        ok += row.ok;
        if (row.avg_latency != null) {
          latSum += row.avg_latency * row.total;
          latN += row.total;
        }
        const status = row.ok === row.total ? ("ok" as const) : row.ok > 0 ? ("partial" as const) : ("down" as const);
        return { hour: new Date(h * 1000).toISOString(), status, latency_ms: row.avg_latency ? Math.round(row.avg_latency) : null };
      });
      return {
        host,
        country,
        uptime_pct: total > 0 ? Math.round((ok / total) * 1000) / 10 : null,
        avg_latency_ms: latN > 0 ? Math.round(latSum / latN) : null,
        hours,
      };
    });

    return c.json(
      {
        releases,
        cleanup: {
          ...pgCleanup,
          deleted_gizlets_pending_purge: Number(deletedGizletsRes?.pending_purge ?? 0),
        },
        cloud_bucket: cloudSummary,
        regions,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

opsRoutes.get("/api/v1/audit-logs", (c) =>
  withStaff(c, {}, async (actor) => {
    const isAdmin = actor.roles.includes("admin");
    const actorQuery = c.req.query("actor")?.trim() || undefined;
    const action = c.req.query("action")?.trim() || undefined;
    const targetType = c.req.query("target_type")?.trim() || undefined;
    const targetId = c.req.query("target_id")?.trim() || undefined;
    const sinceParam = c.req.query("since");
    const untilParam = c.req.query("until");
    const since = sinceParam ? Date.parse(sinceParam) : undefined;
    const until = untilParam ? Date.parse(untilParam) : undefined;
    const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50));
    const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);

    const data = await listAuditLogs(c.env, {
      actorUserId: isAdmin ? undefined : (actor.userId ?? "__none__"),
      actorQuery: isAdmin ? actorQuery : undefined,
      action,
      targetType,
      targetId,
      since: Number.isFinite(since) ? since : undefined,
      until: Number.isFinite(until) ? until : undefined,
      limit,
      offset,
    });
    return c.json(data, 200, { "cache-control": "no-store" });
  }),
);

const NOTE_TARGETS = ["gizlet", "user", "takedown"] as const;

opsRoutes.get("/api/v1/notes", (c) =>
  withStaff(c, {}, async () => {
    const targetType = c.req.query("target_type");
    const targetId = c.req.query("target_id")?.trim();
    if (!targetType || !(NOTE_TARGETS as readonly string[]).includes(targetType) || !targetId) {
      return apiError(c, 400, "bad_request", "target_type (gizlet|user|takedown) and target_id are required");
    }
    const { results } = await c.env.DASHBOARD_DB.prepare(
      "SELECT * FROM operator_notes WHERE target_type = ? AND target_id = ? ORDER BY created_at DESC LIMIT 100",
    )
      .bind(targetType, targetId)
      .all<{
        id: number;
        target_type: string;
        target_id: string;
        author_user_id: string;
        author_name: string;
        body: string;
        created_at: number;
      }>();
    return c.json(
      { notes: results.map((n) => ({ ...n, created_at: new Date(n.created_at).toISOString() })) },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

opsRoutes.post("/api/v1/notes", (c) =>
  withStaff(c, {}, async (actor) => {
    const body = (await c.req.json().catch(() => null)) as { target_type?: unknown; target_id?: unknown; body?: unknown } | null;
    const targetType = typeof body?.target_type === "string" ? body.target_type : "";
    const targetId = typeof body?.target_id === "string" ? body.target_id.trim() : "";
    const text = typeof body?.body === "string" ? body.body.trim().slice(0, 2000) : "";
    if (!(NOTE_TARGETS as readonly string[]).includes(targetType) || !targetId || !text) {
      return apiError(c, 400, "bad_request", "target_type, target_id, and non-empty body are required");
    }
    const now = Date.now();
    const authorId = actor.userId ?? "admin_token";
    const authorName = actor.user?.name ?? actor.user?.email ?? "Operator";
    const row = await c.env.DASHBOARD_DB.prepare(
      "INSERT INTO operator_notes (target_type, target_id, author_user_id, author_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *",
    )
      .bind(targetType, targetId, authorId, authorName, text, now)
      .first<{
        id: number;
        target_type: string;
        target_id: string;
        author_user_id: string;
        author_name: string;
        body: string;
        created_at: number;
      }>();

    await writeAudit(c.env, c.req.raw, actor, {
      action: "note.create",
      targetType: "note",
      targetId: `${targetType}:${targetId}`,
      after: { id: row?.id, body: text },
    });

    return c.json(
      { note: row ? { ...row, created_at: new Date(row.created_at).toISOString() } : null },
      201,
      { "cache-control": "no-store" },
    );
  }),
);

opsRoutes.delete("/api/v1/notes/:id{[0-9]{1,15}}", (c) =>
  withStaff(c, { allowEmptyBody: true }, async (actor) => {
    const id = Number(c.req.param("id"));
    const existing = await c.env.DASHBOARD_DB.prepare("SELECT * FROM operator_notes WHERE id = ?")
      .bind(id)
      .first<{ id: number; target_type: string; target_id: string; author_user_id: string; body: string }>();
    if (!existing) return apiError(c, 404, "not_found", "no such note");
    if (!actor.roles.includes("admin") && existing.author_user_id !== actor.userId) {
      return apiError(c, 403, "forbidden", "only the author or an admin can delete this note");
    }
    await c.env.DASHBOARD_DB.prepare("DELETE FROM operator_notes WHERE id = ?").bind(id).run();
    await writeAudit(c.env, c.req.raw, actor, {
      action: "note.delete",
      targetType: "note",
      targetId: String(id),
      before: existing,
      after: null,
    });
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }),
);
