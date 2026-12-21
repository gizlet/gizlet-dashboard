import { Hono } from "hono";
import type { Env } from "../env.ts";
import { withStaff } from "../auth.ts";
import { hasRole } from "../lib/roles.ts";
import { postJson, listPosts } from "../lib/blog.ts";
import { queryOverviewHttpSummary } from "../lib/analytics.ts";
import { fillDailySeries, parseOverviewRange, utcDayWindow } from "../lib/overview.ts";
import { queryAll, queryOne } from "../lib/pg.ts";
import { shelfOf, stringArray } from "../lib/catalog.ts";
import { parseJson } from "../lib/registry.ts";

export const overviewRoutes = new Hono<{ Bindings: Env }>();

interface ProbeAgg {
  host: string;
  hour: number;
  total: number;
  ok: number;
  avg_latency: number | null;
}

overviewRoutes.get("/api/v1/overview", (c) =>
  withStaff(c, {}, async (actor, pool) => {
    const { range, days } = parseOverviewRange(c.req.query("range"));
    const now = Date.now();
    const dayWindow = utcDayWindow(now, days);
    const nowSec = Math.floor(now / 1000);
    const currentHour = Math.floor(nowSec / 3600) * 3600;
    const probeSince = currentHour - 23 * 3600;

    const canGizlets = hasRole(actor.roles, "curator");
    const canBlog = hasRole(actor.roles, "editor");
    const isAdmin = actor.roles.includes("admin");

    const [
      gizletCounts,
      awaitingTotalRow,
      trendRows,
      newAppsRows,
      releasePublishRows,
      awaitingRows,
      blogRows,
      probeRows,
      pgStats,
      registrationRows,
      httpSummary,
    ] = await Promise.all([
      canGizlets
        ? queryOne<{
            total: number;
            listed: number;
            published: number;
            runtimes: number;
            unpublished: number;
            blocked: number;
            total_downloads: number;
          }>(
            pool,
            `SELECT
               count(*) AS total,
               count(*) FILTER (WHERE visibility = 'listed' AND kind <> 'runtime') AS listed,
               count(*) FILTER (WHERE visibility = 'published' AND kind <> 'runtime') AS published,
               count(*) FILTER (WHERE kind = 'runtime') AS runtimes,
               count(*) FILTER (WHERE visibility = 'unpublished') AS unpublished,
               count(*) FILTER (WHERE visibility = 'blocked') AS blocked,
               coalesce(sum(downloads), 0) + coalesce((SELECT sum(delta) FROM download_counters), 0) AS total_downloads
             FROM gizlets`,
          )
        : Promise.resolve(null),
      canGizlets
        ? queryOne<{ n: number }>(
            pool,
            `SELECT count(*) AS n
               FROM gizlets g
               JOIN releases r ON r.repo = g.repo AND r.tag = g.latest_tag AND r.status = 'ready'
              WHERE g.visibility = 'published' AND NOT g.visibility_locked AND g.publish AND g.kind <> 'runtime'`,
          )
        : Promise.resolve(null),
      canGizlets
        ? queryAll<{ day: string; downloads: number; events: number }>(
            pool,
            `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                    count(*) FILTER (WHERE action = 'download') AS downloads,
                    count(*) AS events
               FROM fame_events
              WHERE created_at >= $1::timestamptz
              GROUP BY 1
              ORDER BY 1 ASC`,
            [dayWindow.startIso],
          )
        : Promise.resolve([]),
      canGizlets
        ? queryAll<{ day: string; new_apps: number }>(
            pool,
            `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                    count(*) AS new_apps
               FROM gizlets
              WHERE kind <> 'runtime'
                AND latest_tag IS NOT NULL
                AND created_at >= $1::timestamptz
              GROUP BY 1
              ORDER BY 1 ASC`,
            [dayWindow.startIso],
          )
        : Promise.resolve(null),
      canGizlets
        ? queryAll<{ day: string; releases: number }>(
            pool,
            `WITH publish_events AS (
               SELECT r.repo,
                      r.tag,
                      r.published_at AS ts
                 FROM releases r
                 LEFT JOIN gizlets g ON g.repo = r.repo
                WHERE coalesce(g.kind, 'app') <> 'runtime'
                  AND r.status = 'ready'
                  AND r.published_at >= $1::timestamptz
                  AND NOT EXISTS (
                    SELECT 1
                      FROM hosted_builds hb
                     WHERE hb.repo = r.repo
                       AND hb.status = 'submitted'
                       AND coalesce(nullif(hb.tag, ''), 'v' || hb.version || '-dev.' || hb.build) = r.tag
                  )
               UNION ALL
               SELECT hb.repo,
                      coalesce(nullif(hb.tag, ''), 'v' || hb.version || '-dev.' || hb.build) AS tag,
                      coalesce(hb.submitted_at, hb.created_at) AS ts
                 FROM hosted_builds hb
                 LEFT JOIN gizlets g ON g.repo = hb.repo
                 LEFT JOIN releases r
                   ON r.repo = hb.repo
                  AND r.tag = coalesce(nullif(hb.tag, ''), 'v' || hb.version || '-dev.' || hb.build)
                WHERE coalesce(g.kind, 'app') <> 'runtime'
                  AND hb.status = 'submitted'
                  AND coalesce(r.status, 'ready') = 'ready'
                  AND coalesce(hb.submitted_at, hb.created_at) >= $1::timestamptz
             )
             SELECT to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                    count(*) AS releases
               FROM publish_events
              GROUP BY 1
              ORDER BY 1 ASC`,
            [dayWindow.startIso],
          )
        : Promise.resolve(null),
      canGizlets
        ? queryAll<{
            repo: string;
            name: string;
            names: unknown;
            owner: string;
            kind: string;
            category: string;
            tags: string[] | string;
            platform: string | null;
            version: string | null;
            latest_tag: string | null;
            updated_at: Date | string;
            release_warnings: unknown;
          }>(
            pool,
            `SELECT g.repo, g.name, g.names, g.owner, g.kind, g.category, g.tags, g.platform, g.version, g.latest_tag, g.updated_at,
                    r.warnings AS release_warnings
               FROM gizlets g
               JOIN releases r ON r.repo = g.repo AND r.tag = g.latest_tag AND r.status = 'ready'
              WHERE g.visibility = 'published' AND NOT g.visibility_locked AND g.publish AND g.kind <> 'runtime'
              ORDER BY g.updated_at DESC
              LIMIT 12`,
          )
        : Promise.resolve([]),
      canBlog ? listPosts(c.env) : Promise.resolve([]),
      c.env.STATUS_DB.prepare(
        `SELECT host, (bucket / 3600) * 3600 AS hour,
                count(*) AS total,
                sum(CASE WHEN http_status = 200 THEN 1 ELSE 0 END) AS ok,
                avg(latency_ms) AS avg_latency
           FROM status_probes
          WHERE bucket >= ?
          GROUP BY host, hour
          ORDER BY hour ASC`,
      )
        .bind(probeSince)
        .all<ProbeAgg>()
        .then((r) => r.results)
        .catch(() => [] as ProbeAgg[]),
      isAdmin
        ? pool
            .query<{
              users: number;
              active_devices: number;
              active_os_devices: number;
              active_desktop_devices: number;
              active_publish_devices: number;
              cloud_profiles: number;
            }>(
              `SELECT
                 (SELECT count(*) FROM "user") AS users,
                 (SELECT count(*) FROM "session" WHERE "clientId" IS NOT NULL AND "updatedAt" >= now() - interval '30 days') AS active_devices,
                 (SELECT count(*) FROM "session" WHERE "clientId" = 'gizlet-os' AND "updatedAt" >= now() - interval '30 days') AS active_os_devices,
                 (SELECT count(*) FROM "session" WHERE "clientId" = 'gizlet-desktop' AND "updatedAt" >= now() - interval '30 days') AS active_desktop_devices,
                 (SELECT count(*) FROM "session" WHERE "clientId" = 'gizlet-publish' AND "updatedAt" >= now() - interval '30 days') AS active_publish_devices,
                 (SELECT count(*) FROM cloud_profile WHERE "deletedAt" IS NULL) AS cloud_profiles`,
            )
            .then((r) => {
              const row = r.rows[0];
              const total = Number(row?.active_devices ?? 0);
              const os = Number(row?.active_os_devices ?? 0);
              const desktop = Number(row?.active_desktop_devices ?? 0);
              const publish = Number(row?.active_publish_devices ?? 0);
              return {
                users: Number(row?.users ?? 0),
                active_devices: total,
                active_devices_by_client: {
                  os,
                  desktop,
                  publish,
                  other: Math.max(0, total - os - desktop - publish),
                },
                cloud_profiles: Number(row?.cloud_profiles ?? 0),
              };
            })
            .catch(() => ({
              users: 0,
              active_devices: 0,
              active_devices_by_client: { os: 0, desktop: 0, publish: 0, other: 0 },
              cloud_profiles: 0,
            }))
        : Promise.resolve(null),
      isAdmin
        ? pool
            .query<{ day: string; users: number }>(
              `SELECT to_char(date_trunc('day', "createdAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
                      count(*)::int AS users
                 FROM "user"
                WHERE "createdAt" >= $1::timestamptz
                GROUP BY 1
                ORDER BY 1 ASC`,
              [dayWindow.startIso],
            )
            .then((r) => r.rows)
            .catch((err) => {
              console.error("Failed to query daily user registrations", err);
              return [] as { day: string; users: number }[];
            })
        : Promise.resolve(null),
      isAdmin ? queryOverviewHttpSummary(c.env).catch(() => null) : Promise.resolve(null),
    ]);

    // Build continuous daily UTC series for charts
    const trend = fillDailySeries(dayWindow.days, trendRows, (day, hit) => ({
      day,
      downloads: Number(hit?.downloads ?? 0),
      events: Number(hit?.events ?? 0),
    }));

    const registrations = registrationRows
      ? fillDailySeries(dayWindow.days, registrationRows, (day, hit) => ({
          day,
          users: Number(hit?.users ?? 0),
        }))
      : null;

    const newAppsByDay = new Map((newAppsRows ?? []).map((r) => [r.day, Number(r.new_apps ?? 0)]));
    const releasesByDay = new Map((releasePublishRows ?? []).map((r) => [r.day, Number(r.releases ?? 0)]));
    const publishes = canGizlets
      ? dayWindow.days.map((day) => ({
          day,
          new_apps: newAppsByDay.get(day) ?? 0,
          releases: releasesByDay.get(day) ?? 0,
        }))
      : null;

    // Build 24h hourly buckets for gizlet.io & gizlet.cc
    const hosts = ["gizlet.io", "gizlet.cc"].map((host) => {
      const byHour = new Map(probeRows.filter((p) => p.host === host).map((p) => [p.hour, p]));
      let totalProbes = 0;
      let okProbes = 0;
      let latSum = 0;
      let latCount = 0;
      const hours = Array.from({ length: 24 }, (_, idx) => {
        const h = probeSince + idx * 3600;
        const row = byHour.get(h);
        if (!row || row.total === 0) return { hour: new Date(h * 1000).toISOString(), status: "empty" as const, latency_ms: null };
        totalProbes += row.total;
        okProbes += row.ok;
        if (row.avg_latency != null) {
          latSum += row.avg_latency * row.total;
          latCount += row.total;
        }
        const status = row.ok === row.total ? ("ok" as const) : row.ok > 0 ? ("partial" as const) : ("down" as const);
        return { hour: new Date(h * 1000).toISOString(), status, latency_ms: row.avg_latency ? Math.round(row.avg_latency) : null };
      });
      return {
        host,
        uptime_pct: totalProbes > 0 ? Math.round((okProbes / totalProbes) * 1000) / 10 : null,
        avg_latency_ms: latCount > 0 ? Math.round(latSum / latCount) : null,
        hours,
      };
    });

    const blogSummary = canBlog
      ? {
          total: blogRows.length,
          published: blogRows.filter((p) => p.published_slug !== null).length,
          drafts: blogRows.filter((p) => p.published_slug === null).length,
          changed: blogRows.filter((p) => postJson(c.env, p, false).state === "changed").length,
          recent: blogRows.slice(0, 8).map((p) => postJson(c.env, p, false)),
        }
      : null;

    return c.json(
      {
        range,
        gizlets: gizletCounts
          ? {
              total: Number(gizletCounts.total ?? 0),
              listed: Number(gizletCounts.listed ?? 0),
              published: Number(gizletCounts.published ?? 0),
              runtimes: Number(gizletCounts.runtimes ?? 0),
              unpublished: Number(gizletCounts.unpublished ?? 0),
              blocked: Number(gizletCounts.blocked ?? 0),
              total_downloads: Number(gizletCounts.total_downloads ?? 0),
              awaiting_review: Number(awaitingTotalRow?.n ?? awaitingRows.length),
            }
          : null,
        accounts: pgStats,
        http_activity: httpSummary,
        blog: blogSummary,
        trend,
        registrations,
        publishes,
        awaiting: awaitingRows.map((r) => ({
          repo: r.repo,
          name: r.name,
          names: parseJson<Record<string, string>>(r.names, {}),
          owner: r.owner,
          kind: r.kind,
          shelf: shelfOf({ kind: r.kind, category: r.category, tags: stringArray(r.tags) }),
          platform: r.platform,
          source: r.repo.startsWith("gizlet.io/") ? "hosted" : "github",
          version: r.version,
          tag: r.latest_tag,
          warnings: parseJson<string[]>(r.release_warnings, []),
          updated_at: new Date(r.updated_at).toISOString(),
        })),
        probes: hosts,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);
