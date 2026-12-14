import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import { listSeasons, maintainFame, scheduleSeason, seasonJson, TIERS, validateThresholds } from "../lib/fame.ts";

export const fameRoutes = new Hono<{ Bindings: Env }>();

fameRoutes.get("/api/v1/fame/seasons", (c) =>
  withStaff(c, { role: "admin" }, async () => {
    const [seasons, pendingRes, eventsCountRes] = await Promise.all([
      listSeasons(c.env),
      c.env.DB.prepare("SELECT kind, count(*) AS n FROM fame_pending GROUP BY kind").all<{ kind: string; n: number }>(),
      c.env.DB.prepare("SELECT count(*) AS n FROM fame_events WHERE created_at > ?")
        .bind(Date.now() - 30 * 24 * 60 * 60 * 1000)
        .first<{ n: number }>(),
    ]);
    const now = Date.now();
    const pending: Record<string, number> = {};
    for (const row of pendingRes.results) pending[row.kind] = Number(row.n);
    return c.json(
      {
        seasons: seasons.map((s) => seasonJson(s, now)),
        tiers: TIERS,
        pending,
        pending_total: Object.values(pending).reduce((a, b) => a + b, 0),
        events_30d: Number(eventsCountRes?.n ?? 0),
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

fameRoutes.put("/api/v1/fame/seasons/:number", (c) =>
  withStaff(c, { role: "admin" }, async (actor) => {
    const num = Number(c.req.param("number"));
    if (!Number.isSafeInteger(num) || num < 1) {
      return apiError(c, 400, "bad_request", "season number must be a positive integer");
    }
    const body = (await c.req.json().catch(() => null)) as { starts_at?: unknown; tiers?: unknown } | null;
    if (!body || typeof body.starts_at !== "string") {
      return apiError(c, 400, "bad_request", "starts_at ISO timestamp is required");
    }
    const startsAt = Date.parse(body.starts_at);
    if (!Number.isFinite(startsAt)) {
      return apiError(c, 400, "bad_request", "starts_at must be a valid ISO-8601 date");
    }

    let tiers: number[] | null = null;
    if (body.tiers !== undefined) {
      tiers = validateThresholds(body.tiers);
      if (!tiers) {
        return apiError(c, 400, "bad_request", `tiers must be ${TIERS.length} strictly rising integers starting at 0`);
      }
    }

    const before = (await listSeasons(c.env)).map((s) => seasonJson(s));
    const outcome = await scheduleSeason(c.env, num, startsAt, tiers);
    if (outcome !== "ok") {
      const map = {
        not_next: [409, "only the season after the newest can be scheduled"],
        started: [409, "this season has already started"],
        too_early: [400, "a season must start in the future, after the one before it"],
        too_late: [400, "a season must start before the one scheduled after it"],
      } as const;
      const [status, msg] = map[outcome];
      return apiError(c, status, outcome, msg);
    }

    const after = (await listSeasons(c.env)).map((s) => seasonJson(s));
    await writeAudit(c.env, c.req.raw, actor, {
      action: "fame.season.schedule",
      targetType: "season",
      targetId: String(num),
      before,
      after,
    });

    return c.json({ seasons: after }, 200, { "cache-control": "no-store" });
  }),
);

fameRoutes.post("/api/v1/fame/maintain", (c) =>
  withStaff(c, { role: "admin", allowEmptyBody: true }, async (actor, pool) => {
    const result = await maintainFame(c.env, pool);
    await writeAudit(c.env, c.req.raw, actor, {
      action: "fame.maintain",
      targetType: "season",
      targetId: "maintenance",
      after: result,
    });
    return c.json(result, 200, { "cache-control": "no-store" });
  }),
);

fameRoutes.get("/api/v1/fame/events", (c) =>
  withStaff(c, { role: "admin" }, async () => {
    const action = c.req.query("action");
    const repo = c.req.query("repo")?.trim().toLowerCase();
    const limit = Math.min(100, Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50));
    const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);

    const where = ["e.created_at > ?1"];
    const binds: unknown[] = [Date.now() - 30 * 24 * 60 * 60 * 1000];
    const bind = (v: unknown) => {
      binds.push(v);
      return `?${binds.length}`;
    };
    if (action) where.push(`e.action = ${bind(action)}`);
    if (repo) {
      const p = bind(`%${repo.replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(`lower(e.repo) LIKE ${p} ESCAPE '\\'`);
    }

    const { results } = await c.env.DB.prepare(
      `SELECT e.id, e.created_at, e.user_id, e.user_name, e.user_handle, e.repo, e.action,
              coalesce(v.outcome, e.outcome) AS outcome, r.user_points, r.gizlet_points
         FROM fame_events e
         LEFT JOIN fame_verdicts v ON v.event_id = e.id
         LEFT JOIN fame_records r ON r.event_id = e.id
        WHERE ${where.join(" AND ")}
        ORDER BY e.id DESC
        LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`,
    )
      .bind(...binds)
      .all<{
        id: number;
        created_at: number;
        user_id: string | null;
        user_name: string | null;
        user_handle: string | null;
        repo: string;
        action: string;
        outcome: string;
        user_points: number | null;
        gizlet_points: number | null;
      }>();

    const more = results.length > limit;
    return c.json(
      {
        events: results.slice(0, limit).map((e) => ({
          id: e.id,
          at: new Date(e.created_at).toISOString(),
          user_id: e.user_id,
          user_name: e.user_name,
          user_handle: e.user_handle,
          repo: e.repo,
          action: e.action,
          outcome: e.outcome,
          user_points: e.user_points ?? 0,
          gizlet_points: e.gizlet_points ?? 0,
        })),
        more,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);
