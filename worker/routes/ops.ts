import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { listAuditLogs, writeAudit } from "../audit.ts";
import { asJson, queryAll, queryExec, queryOne, sqlBinder, toMs } from "../lib/pg.ts";
import { readPlatformReleases } from "../lib/releases-r2.ts";
import { queryStatusProbes, summarizeHostProbes, summarizeRegionalProbes } from "../lib/probes.ts";

export const opsRoutes = new Hono<{ Bindings: Env }>();

export interface QueueTaskItem {
  id: string;
  repo: string;
  tag: string;
  file: string | null;
  status: string;
  stage: string | null;
  attempts: number;
  worker_id: string | null;
  error: string | null;
  updated_at: string;
  available_at: string | null;
  lease_expires_at: string | null;
  stuck: boolean;
}

export interface QueueStatus {
  id: "mirror" | "scan" | "firefly" | "deep_ai" | "device_perf";
  mode: "push" | "pull";
  queue_name: string;
  queued: number;
  running: number;
  retry: number;
  backlog: number;
  stuck: number;
  failed_24h: number;
  completed_24h: number;
  oldest_queued_at: string | null;
  active_jobs: QueueTaskItem[];
}

export interface QueueThroughputPoint {
  hour: string;
  mirror: number;
  scan: number;
  firefly: number;
  deep_ai: number;
  device_perf: number;
  failed: number;
}

const MIRROR_STUCK_MS = 30 * 60 * 1000;
const SCAN_STUCK_MS = 20 * 60 * 1000;
const REVIEW_OVERDUE_MS = 5 * 60 * 1000;
const REVIEW_LEASE_MS = 20 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ACTIVE_LIMIT = 15;

function isoOrNull(value: Date | string | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

opsRoutes.get("/api/v1/ops/queues", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const now = Date.now();
    const mirrorCutoff = new Date(now - MIRROR_STUCK_MS);
    const scanCutoff = new Date(now - SCAN_STUCK_MS);
    const reviewOverdueCutoff = new Date(now - REVIEW_OVERDUE_MS);
    const dayAgo = new Date(now - DAY_MS);
    const currentHourMs = Math.floor(now / HOUR_MS) * HOUR_MS;
    const chartStartMs = currentHourMs - 23 * HOUR_MS;
    const chartStart = new Date(chartStartMs);

    const [
      mirrorCounts,
      mirrorActive,
      scanCounts,
      scanActive,
      reviewCounts,
      reviewActive,
      mirrorHourly,
      scanHourly,
      reviewHourly,
    ] = await Promise.all([
      queryOne<{
        queued: string | number;
        running: string | number;
        backlog: string | number;
        stuck: string | number;
        failed_24h: string | number;
        completed_24h: string | number;
        oldest_queued_at: Date | string | null;
      }>(
        pool,
        `SELECT
           count(*) FILTER (WHERE status = 'pending') AS queued,
           count(*) FILTER (WHERE status IN ('mirroring', 'checking')) AS running,
           count(*) FILTER (WHERE status IN ('pending', 'mirroring', 'checking') AND updated_at <= $1) AS backlog,
           count(*) FILTER (WHERE status IN ('pending', 'mirroring', 'checking') AND updated_at <= $1) AS stuck,
           count(*) FILTER (WHERE status = 'failed' AND updated_at >= $2) AS failed_24h,
           count(*) FILTER (WHERE status = 'ready' AND updated_at >= $2) AS completed_24h,
           min(updated_at) FILTER (WHERE status = 'pending') AS oldest_queued_at
         FROM public.releases`,
        [mirrorCutoff, dayAgo],
      ),
      queryAll<{
        repo: string;
        tag: string;
        revision: number;
        status: string;
        error: string | null;
        updated_at: Date | string;
      }>(
        pool,
        `SELECT repo, tag, revision, status, error, updated_at
           FROM public.releases
          WHERE status IN ('pending', 'mirroring', 'checking')
          ORDER BY (updated_at <= $1) DESC, (status IN ('mirroring', 'checking')) DESC, updated_at ASC
          LIMIT $2`,
        [mirrorCutoff, ACTIVE_LIMIT],
      ),
      queryOne<{
        queued: string | number;
        running: string | number;
        retry: string | number;
        queued_overdue: string | number;
        quarantined: string | number;
        stuck: string | number;
        failed_24h: string | number;
        completed_24h: string | number;
        oldest_queued_at: Date | string | null;
      }>(
        pool,
        `SELECT
           count(*) FILTER (WHERE status = 'queued') AS queued,
           count(*) FILTER (WHERE status = 'running') AS running,
           count(*) FILTER (WHERE status = 'retry') AS retry,
           count(*) FILTER (WHERE status = 'queued' AND available_at <= $1) AS queued_overdue,
           (SELECT count(*) FROM public.releases WHERE status = 'quarantined') AS quarantined,
           count(*) FILTER (WHERE status = 'running' AND COALESCE(lease_expires_at, updated_at + interval '20 minutes') < now()) AS stuck,
           count(*) FILTER (WHERE status IN ('infected', 'failed') AND updated_at >= $2) AS failed_24h,
           count(*) FILTER (WHERE status = 'complete' AND updated_at >= $2) AS completed_24h,
           min(created_at) FILTER (WHERE status IN ('queued', 'retry')) AS oldest_queued_at
         FROM public.scan_jobs`,
        [reviewOverdueCutoff, dayAgo],
      ),
      queryAll<{
        id: string;
        repo: string;
        tag: string;
        revision: number;
        status: string;
        stage: string | null;
        attempts: number;
        worker_id: string | null;
        error: string | null;
        updated_at: Date | string;
        available_at: Date | string | null;
        lease_expires_at: Date | string | null;
      }>(
        pool,
        `SELECT id, repo, tag, revision, status, stage, attempts, worker_id, error, updated_at, available_at, lease_expires_at
           FROM (
             SELECT s.id, s.repo, s.tag, s.revision, s.status, s.stage, s.attempts, s.worker_id, s.error,
                    s.updated_at, s.available_at, s.lease_expires_at
               FROM public.scan_jobs s
              WHERE s.status IN ('queued', 'running', 'retry')
                 OR (
                   s.status = 'quarantined'
                   AND EXISTS (
                     SELECT 1 FROM public.releases cur
                      WHERE cur.repo = s.repo AND cur.tag = s.tag AND cur.revision = s.revision
                        AND cur.status = 'quarantined'
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM public.scan_jobs newer
                      WHERE newer.repo = s.repo AND newer.tag = s.tag AND newer.revision = s.revision
                        AND newer.seq > s.seq
                   )
                 )
             UNION ALL
             SELECT r.repo || '@' || r.tag || '#r' || r.revision, r.repo, r.tag, r.revision,
                    r.status, r.status, COALESCE(r.scan_attempts, 1), NULL::text, r.error,
                    r.updated_at, NULL::timestamptz, NULL::timestamptz
               FROM public.releases r
              WHERE r.status = 'quarantined'
                AND NOT EXISTS (
                  SELECT 1 FROM public.scan_jobs s
                   WHERE s.repo = r.repo AND s.tag = r.tag AND s.revision = r.revision
                     AND s.status IN ('queued', 'running', 'retry', 'quarantined')
                )
           ) combined
          ORDER BY (status = 'quarantined') DESC,
                   (status = 'running' AND COALESCE(lease_expires_at, updated_at + interval '20 minutes') < now()) DESC,
                   (status = 'running') DESC,
                   (status = 'retry') DESC,
                   updated_at ASC
          LIMIT $1`,
        [ACTIVE_LIMIT],
      ),
      queryAll<{
        track: "firefly" | "deep_ai" | "device_perf";
        queued: string | number;
        running: string | number;
        retry: string | number;
        queued_overdue: string | number;
        stuck: string | number;
        failed_24h: string | number;
        completed_24h: string | number;
        oldest_queued_at: Date | string | null;
      }>(
        pool,
        `SELECT
           track,
           count(*) FILTER (WHERE status = 'queued') AS queued,
           count(*) FILTER (WHERE status = 'running') AS running,
           count(*) FILTER (WHERE status = 'retry') AS retry,
           count(*) FILTER (WHERE status = 'queued' AND available_at <= $1) AS queued_overdue,
           count(*) FILTER (WHERE status = 'running' AND COALESCE(lease_expires_at, updated_at + interval '20 minutes') < now()) AS stuck,
           count(*) FILTER (WHERE status = 'failed' AND updated_at >= $2) AS failed_24h,
           count(*) FILTER (WHERE status = 'complete' AND updated_at >= $2) AS completed_24h,
           min(created_at) FILTER (WHERE status IN ('queued', 'retry')) AS oldest_queued_at
         FROM public.gizlet_review_jobs
         GROUP BY track`,
        [reviewOverdueCutoff, dayAgo],
      ),
      queryAll<{
        id: string;
        track: "firefly" | "deep_ai" | "device_perf";
        repo: string;
        tag: string;
        file: string;
        status: string;
        stage: string | null;
        attempts: number;
        worker_id: string | null;
        error: string | null;
        updated_at: Date | string;
        available_at: Date | string | null;
        lease_expires_at: Date | string | null;
      }>(
        pool,
        `SELECT id, track, repo, tag, file, status, stage, attempts, worker_id, error, updated_at, available_at, lease_expires_at
           FROM (
             SELECT j.*,
                    row_number() OVER (
                      PARTITION BY j.track
                      ORDER BY
                        (j.status = 'running' AND COALESCE(j.lease_expires_at, j.updated_at + interval '20 minutes') < now()) DESC,
                        (j.status = 'running') DESC,
                        (j.status = 'retry') DESC,
                        j.available_at ASC,
                        j.seq ASC
                    ) AS rn
               FROM public.gizlet_review_jobs j
              WHERE j.status IN ('queued', 'running', 'retry')
           ) ranked
          WHERE rn <= $1
          ORDER BY track ASC, rn ASC`,
        [ACTIVE_LIMIT],
      ),
      queryAll<{ hour: string; completed: string | number; failed: string | number }>(
        pool,
        `SELECT to_char(date_trunc('hour', updated_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:00:00"Z"') AS hour,
                count(*) FILTER (WHERE status = 'ready')::int AS completed,
                count(*) FILTER (WHERE status = 'failed')::int AS failed
           FROM public.releases
          WHERE updated_at >= $1::timestamptz
            AND status IN ('ready', 'failed')
          GROUP BY 1`,
        [chartStart],
      ),
      queryAll<{ hour: string; completed: string | number; failed: string | number }>(
        pool,
        `SELECT to_char(date_trunc('hour', updated_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:00:00"Z"') AS hour,
                count(*) FILTER (WHERE status = 'complete')::int AS completed,
                count(*) FILTER (WHERE status IN ('infected', 'failed'))::int AS failed
           FROM public.scan_jobs
          WHERE updated_at >= $1::timestamptz
            AND status IN ('complete', 'infected', 'failed')
          GROUP BY 1`,
        [chartStart],
      ),
      queryAll<{ hour: string; track: "firefly" | "deep_ai" | "device_perf"; completed: string | number; failed: string | number }>(
        pool,
        `SELECT to_char(date_trunc('hour', updated_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:00:00"Z"') AS hour,
                track,
                count(*) FILTER (WHERE status = 'complete')::int AS completed,
                count(*) FILTER (WHERE status = 'failed')::int AS failed
           FROM public.gizlet_review_jobs
          WHERE updated_at >= $1::timestamptz
            AND status IN ('complete', 'failed')
          GROUP BY 1, 2`,
        [chartStart],
      ),
    ]);

    const reviewByTrack = new Map(reviewCounts.map((r) => [r.track, r]));
    const activeByTrack = new Map<string, QueueTaskItem[]>();
    for (const row of reviewActive) {
      const leaseMs = row.lease_expires_at ? toMs(row.lease_expires_at) : toMs(row.updated_at) + REVIEW_LEASE_MS;
      const isStuck = row.status === "running" && leaseMs < now;
      const list = activeByTrack.get(row.track) ?? [];
      list.push({
        id: row.id,
        repo: row.repo,
        tag: row.tag,
        file: row.file,
        status: row.status,
        stage: row.stage,
        attempts: Number(row.attempts ?? 0),
        worker_id: row.worker_id,
        error: row.error,
        updated_at: new Date(row.updated_at).toISOString(),
        available_at: isoOrNull(row.available_at),
        lease_expires_at: isoOrNull(row.lease_expires_at),
        stuck: isStuck,
      });
      activeByTrack.set(row.track, list);
    }

    const buildReviewQueue = (
      id: "firefly" | "deep_ai" | "device_perf",
      mode: "push" | "pull",
      queueName: string,
    ): QueueStatus => {
      const counts = reviewByTrack.get(id);
      const queued = Number(counts?.queued ?? 0);
      const running = Number(counts?.running ?? 0);
      const retry = Number(counts?.retry ?? 0);
      const stuck = Number(counts?.stuck ?? 0);
      const overdue = Number(counts?.queued_overdue ?? 0);
      return {
        id,
        mode,
        queue_name: queueName,
        queued,
        running,
        retry,
        backlog: overdue + retry + stuck,
        stuck,
        failed_24h: Number(counts?.failed_24h ?? 0),
        completed_24h: Number(counts?.completed_24h ?? 0),
        oldest_queued_at: isoOrNull(counts?.oldest_queued_at),
        active_jobs: activeByTrack.get(id) ?? [],
      };
    };

    const scanQueued = Number(scanCounts?.queued ?? 0);
    const scanRunning = Number(scanCounts?.running ?? 0);
    const scanRetry = Number(scanCounts?.retry ?? 0);
    const scanOverdue = Number(scanCounts?.queued_overdue ?? 0);
    const scanQuarantined = Number(scanCounts?.quarantined ?? 0);
    const scanStuck = Number(scanCounts?.stuck ?? 0);

    const queues: QueueStatus[] = [
      {
        id: "mirror",
        mode: "push",
        queue_name: "gizlet-mirror",
        queued: Number(mirrorCounts?.queued ?? 0),
        running: Number(mirrorCounts?.running ?? 0),
        retry: 0,
        backlog: Number(mirrorCounts?.backlog ?? 0),
        stuck: Number(mirrorCounts?.stuck ?? 0),
        failed_24h: Number(mirrorCounts?.failed_24h ?? 0),
        completed_24h: Number(mirrorCounts?.completed_24h ?? 0),
        oldest_queued_at: isoOrNull(mirrorCounts?.oldest_queued_at),
        active_jobs: mirrorActive.map((r) => ({
          id: `${r.repo}@${r.tag}#r${r.revision}`,
          repo: r.repo,
          tag: r.tag,
          file: null,
          status: r.status,
          stage: r.status,
          attempts: 1,
          worker_id: "cf-queue:gizlet-mirror",
          error: r.error,
          updated_at: new Date(r.updated_at).toISOString(),
          available_at: null,
          lease_expires_at: null,
          stuck: now - toMs(r.updated_at) >= MIRROR_STUCK_MS,
        })),
      },
      {
        id: "scan",
        mode: "push",
        queue_name: "gizlet-scan",
        queued: scanQueued,
        running: scanRunning,
        retry: scanRetry,
        backlog: scanOverdue + scanRetry + scanStuck + scanQuarantined,
        stuck: scanStuck,
        failed_24h: Number(scanCounts?.failed_24h ?? 0),
        completed_24h: Number(scanCounts?.completed_24h ?? 0),
        oldest_queued_at: isoOrNull(scanCounts?.oldest_queued_at),
        active_jobs: scanActive.map((r) => {
          const leaseMs = r.lease_expires_at ? toMs(r.lease_expires_at) : toMs(r.updated_at) + SCAN_STUCK_MS;
          return {
            id: r.id,
            repo: r.repo,
            tag: r.tag,
            file: null,
            status: r.status,
            stage: r.stage,
            attempts: Number(r.attempts ?? 0),
            worker_id: r.worker_id,
            error: r.error,
            updated_at: new Date(r.updated_at).toISOString(),
            available_at: isoOrNull(r.available_at),
            lease_expires_at: isoOrNull(r.lease_expires_at),
            stuck: r.status === "running" && leaseMs < now,
          };
        }),
      },
      buildReviewQueue("firefly", "push", "gizlet-quality"),
      buildReviewQueue("deep_ai", "pull", "pull:deep_ai"),
      buildReviewQueue("device_perf", "pull", "pull:device_perf"),
    ];

    const bucketMap = new Map<string, QueueThroughputPoint>();
    const throughput_24h: QueueThroughputPoint[] = [];
    for (let i = 0; i < 24; i++) {
      const hour = `${new Date(chartStartMs + i * HOUR_MS).toISOString().slice(0, 13)}:00:00Z`;
      const pt: QueueThroughputPoint = {
        hour,
        mirror: 0,
        scan: 0,
        firefly: 0,
        deep_ai: 0,
        device_perf: 0,
        failed: 0,
      };
      bucketMap.set(hour, pt);
      throughput_24h.push(pt);
    }
    for (const row of mirrorHourly) {
      const pt = bucketMap.get(row.hour);
      if (!pt) continue;
      pt.mirror += Number(row.completed ?? 0);
      pt.failed += Number(row.failed ?? 0);
    }
    for (const row of scanHourly) {
      const pt = bucketMap.get(row.hour);
      if (!pt) continue;
      pt.scan += Number(row.completed ?? 0);
      pt.failed += Number(row.failed ?? 0);
    }
    for (const row of reviewHourly) {
      const pt = bucketMap.get(row.hour);
      if (!pt) continue;
      pt[row.track] += Number(row.completed ?? 0);
      pt.failed += Number(row.failed ?? 0);
    }

    return c.json(
      {
        generated_at: new Date(now).toISOString(),
        queues,
        throughput_24h,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

const MIRROR_STATUSES = ["pending", "mirroring", "checking", "scanning", "quarantined", "ready", "failed"] as const;
const SCAN_STATUSES = ["queued", "running", "retry", "complete", "quarantined", "infected", "failed", "stale"] as const;

opsRoutes.get("/api/v1/ops/queues/mirror", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 100);
    const status = (c.req.query("status") ?? "").trim();
    const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query("limit") ?? "25", 10) || 25));
    const offset = Math.min(100_000, Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0));
    const where: string[] = [];
    const { params, bind } = sqlBinder();
    if (status && (MIRROR_STATUSES as readonly string[]).includes(status)) {
      where.push(`r.status = ${bind(status)}`);
    }
    if (q) {
      const needle = bind(`%${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(`(lower(r.repo) LIKE ${needle} ESCAPE '\\' OR lower(r.tag) LIKE ${needle} ESCAPE '\\' OR lower(coalesce(r.error, '')) LIKE ${needle} ESCAPE '\\')`);
    }
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const now = Date.now();
    const rows = await queryAll<{
      repo: string;
      tag: string;
      revision: number;
      status: string;
      source: string;
      error: string | null;
      warnings: unknown;
      mirrored: boolean;
      scan: string | null;
      updated_at: Date | string;
    }>(
      pool,
      `SELECT r.repo, r.tag, r.revision, r.status, r.source, r.error, r.warnings, r.mirrored, r.scan, r.updated_at
         FROM public.releases r
         ${filter}
        ORDER BY r.updated_at DESC, r.repo ASC, r.tag ASC, r.revision DESC
        LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`,
      params,
    );
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map((r) => ({
      repo: r.repo,
      tag: r.tag,
      revision: Number(r.revision),
      status: r.status,
      source: r.source,
      error: r.error,
      warnings: asJson<string[]>(r.warnings, []),
      mirrored: Boolean(r.mirrored),
      scan: r.scan,
      updated_at: new Date(r.updated_at).toISOString(),
      stuck:
        ["pending", "mirroring", "checking"].includes(r.status) &&
        now - toMs(r.updated_at) >= MIRROR_STUCK_MS,
    }));
    return c.json(
      {
        items,
        more,
        limit,
        offset,
        next_offset: more ? offset + limit : null,
        previous_offset: offset > 0 ? Math.max(0, offset - limit) : null,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

opsRoutes.get("/api/v1/ops/queues/scan", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 100);
    const status = (c.req.query("status") ?? "").trim();
    const mode = (c.req.query("mode") ?? "").trim();
    const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query("limit") ?? "25", 10) || 25));
    const offset = Math.min(100_000, Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0));
    const where: string[] = [];
    const { params, bind } = sqlBinder();
    if (status && (SCAN_STATUSES as readonly string[]).includes(status)) {
      where.push(`s.status = ${bind(status)}`);
    }
    if (mode === "shadow" || mode === "enforce") {
      where.push(`s.mode = ${bind(mode)}`);
    }
    if (q) {
      const needle = bind(`%${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(
        `(lower(s.repo) LIKE ${needle} ESCAPE '\\' OR lower(s.tag) LIKE ${needle} ESCAPE '\\' OR lower(s.id) LIKE ${needle} ESCAPE '\\' OR lower(coalesce(s.error, '')) LIKE ${needle} ESCAPE '\\' OR lower(coalesce(s.worker_id, '')) LIKE ${needle} ESCAPE '\\' OR lower(coalesce(s.defs_version, '')) LIKE ${needle} ESCAPE '\\')`,
      );
    }
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const now = Date.now();
    const rows = await queryAll<{
      id: string;
      seq: number | string;
      repo: string;
      tag: string;
      revision: number;
      mode: string;
      status: string;
      stage: string | null;
      attempts: number;
      worker_id: string | null;
      defs_version: string | null;
      error: string | null;
      report_json: unknown;
      created_at: Date | string;
      started_at: Date | string | null;
      finished_at: Date | string | null;
      updated_at: Date | string;
      available_at: Date | string | null;
      lease_expires_at: Date | string | null;
    }>(
      pool,
      `SELECT s.id, s.seq, s.repo, s.tag, s.revision, s.mode, s.status, s.stage, s.attempts,
              s.worker_id, s.defs_version, s.error, s.report_json, s.created_at, s.started_at,
              s.finished_at, s.updated_at, s.available_at, s.lease_expires_at
         FROM public.scan_jobs s
         ${filter}
        ORDER BY s.seq DESC
        LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`,
      params,
    );
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map((r) => {
      const leaseMs = r.lease_expires_at ? toMs(r.lease_expires_at) : toMs(r.updated_at) + SCAN_STUCK_MS;
      return {
        id: r.id,
        seq: Number(r.seq),
        repo: r.repo,
        tag: r.tag,
        revision: Number(r.revision),
        mode: r.mode,
        status: r.status,
        stage: r.stage,
        attempts: Number(r.attempts ?? 0),
        worker_id: r.worker_id,
        defs_version: r.defs_version,
        error: r.error,
        report: r.report_json === null || r.report_json === undefined
          ? null
          : asJson<Record<string, unknown> | null>(r.report_json, null),
        created_at: new Date(r.created_at).toISOString(),
        started_at: isoOrNull(r.started_at),
        finished_at: isoOrNull(r.finished_at),
        updated_at: new Date(r.updated_at).toISOString(),
        available_at: isoOrNull(r.available_at),
        lease_expires_at: isoOrNull(r.lease_expires_at),
        stuck: r.status === "running" && leaseMs < now,
      };
    });
    return c.json(
      {
        items,
        more,
        limit,
        offset,
        next_offset: more ? offset + limit : null,
        previous_offset: offset > 0 ? Math.max(0, offset - limit) : null,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

opsRoutes.get("/api/v1/ops/health", (c) =>
  withStaff(c, { role: "admin" }, async (_actor, pool) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const currentHour = Math.floor(nowSec / 3600) * 3600;
    const probeSince = currentHour - 23 * 3600;

    const [probesRes, releases, pgCleanup, cloudSummary] = await Promise.all([
      queryStatusProbes(c.env.STATUS_DB, probeSince),
      readPlatformReleases(c.env.BUCKET).catch(() => ({ os: { stable: null, dev: null }, macos: null, windows: null })),
      pool
        .query<{
          cloud_trash_count: number;
          cloud_trash_bytes: number;
          deletion_cleanup_count: number;
          deleted_gizlets_pending_purge: number;
        }>(
          `SELECT
             (SELECT count(*) FROM cloud_trash) AS cloud_trash_count,
             coalesce((SELECT sum(size) FROM cloud_trash), 0) AS cloud_trash_bytes,
             (SELECT count(*) FROM account_deletion_cleanup) AS deletion_cleanup_count,
             (SELECT count(*) FROM deleted_gizlets WHERE purged_at IS NULL) AS deleted_gizlets_pending_purge`,
        )
        .then((r) => ({
          cloud_trash_count: Number(r.rows[0]?.cloud_trash_count ?? 0),
          cloud_trash_bytes: Number(r.rows[0]?.cloud_trash_bytes ?? 0),
          deletion_cleanup_count: Number(r.rows[0]?.deletion_cleanup_count ?? 0),
          deleted_gizlets_pending_purge: Number(r.rows[0]?.deleted_gizlets_pending_purge ?? 0),
        }))
        .catch(() => ({
          cloud_trash_count: 0,
          cloud_trash_bytes: 0,
          deletion_cleanup_count: 0,
          deleted_gizlets_pending_purge: 0,
        })),
      c.env.CLOUD.list({ limit: 1 })
        .then((l) => ({ reachable: true, has_objects: l.objects.length > 0 }))
        .catch(() => ({ reachable: false, has_objects: false })),
    ]);

    const hosts = summarizeHostProbes(probesRes, probeSince);
    const regions = summarizeRegionalProbes(probesRes, probeSince);

    return c.json(
      {
        releases,
        cleanup: pgCleanup,
        cloud_bucket: cloudSummary,
        hosts,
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
  withStaff(c, {}, async (_actor, pool) => {
    const targetType = c.req.query("target_type");
    const targetId = c.req.query("target_id")?.trim();
    if (!targetType || !(NOTE_TARGETS as readonly string[]).includes(targetType) || !targetId) {
      return apiError(c, 400, "bad_request", "target_type (gizlet|user|takedown) and target_id are required");
    }
    const results = await queryAll<{
      id: number;
      target_type: string;
      target_id: string;
      author_user_id: string;
      author_name: string;
      body: string;
      created_at: Date | string;
    }>(
      pool,
      "SELECT * FROM dashboard.operator_notes WHERE target_type = $1 AND target_id = $2 ORDER BY created_at DESC LIMIT 100",
      [targetType, targetId],
    );
    return c.json(
      { notes: results.map((n) => ({ ...n, created_at: new Date(n.created_at).toISOString() })) },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

opsRoutes.post("/api/v1/notes", (c) =>
  withStaff(c, {}, async (actor, pool) => {
    const body = (await c.req.json().catch(() => null)) as { target_type?: unknown; target_id?: unknown; body?: unknown } | null;
    const targetType = typeof body?.target_type === "string" ? body.target_type : "";
    const targetId = typeof body?.target_id === "string" ? body.target_id.trim() : "";
    const text = typeof body?.body === "string" ? body.body.trim().slice(0, 2000) : "";
    if (!(NOTE_TARGETS as readonly string[]).includes(targetType) || !targetId || !text) {
      return apiError(c, 400, "bad_request", "target_type, target_id, and non-empty body are required");
    }
    const authorId = actor.userId ?? "admin_token";
    const authorName = actor.user?.name ?? actor.user?.email ?? "Operator";
    const row = await queryOne<{
      id: number;
      target_type: string;
      target_id: string;
      author_user_id: string;
      author_name: string;
      body: string;
      created_at: Date | string;
    }>(
      pool,
      "INSERT INTO dashboard.operator_notes (target_type, target_id, author_user_id, author_name, body, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *",
      [targetType, targetId, authorId, authorName, text, new Date()],
    );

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
  withStaff(c, { allowEmptyBody: true }, async (actor, pool) => {
    const id = Number(c.req.param("id"));
    const existing = await queryOne<{ id: number; target_type: string; target_id: string; author_user_id: string; body: string }>(
      pool,
      "SELECT * FROM dashboard.operator_notes WHERE id = $1",
      [id],
    );
    if (!existing) return apiError(c, 404, "not_found", "no such note");
    if (!actor.roles.includes("admin") && existing.author_user_id !== actor.userId) {
      return apiError(c, 403, "forbidden", "only the author or an admin can delete this note");
    }
    await queryExec(pool, "DELETE FROM dashboard.operator_notes WHERE id = $1", [id]);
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
