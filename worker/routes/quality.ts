import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import { asJson, isPgCode, queryAll, queryOne, sqlBinder, withTransaction, type PgExecutor } from "../lib/pg.ts";
import { hostedRef, repoRef } from "../lib/repo.ts";

export const qualityRoutes = new Hono<{ Bindings: Env }>();

const KEY = ":host{github\\.com|gizlet\\.io}/:owner/:repo";
type QualityJobRow = {
  id: string;
  seq: number | string;
  repo: string;
  tag: string;
  revision: number;
  file: string;
  target: string;
  tier: string;
  sha256: string | null;
  source: string;
  actor: string | null;
  dry_run: boolean;
  judger_name: string;
  judger_version: string;
  status: string;
  stage: string | null;
  attempts: number;
  error: string | null;
  created_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  updated_at: Date | string;
  available_at: Date | string | null;
  neurons: number | null;
  score?: number | null;
  grade?: string | null;
  summary?: string | null;
  findings?: unknown;
  review_created_at?: Date | string | null;
};

function parseKey(host: string, owner: string, repo: string) {
  return host === "gizlet.io" ? hostedRef(owner, repo) : repoRef(owner, repo);
}

function iso(value: Date | string | null | undefined) {
  return value ? new Date(value).toISOString() : null;
}

function serializeJob(row: QualityJobRow) {
  return {
    id: row.id,
    seq: Number(row.seq),
    repo: row.repo,
    tag: row.tag,
    revision: row.revision,
    file: row.file,
    target: row.target,
    tier: row.tier,
    sha256: row.sha256,
    source: row.source,
    actor: row.actor,
    dry_run: Boolean(row.dry_run),
    judger_name: row.judger_name,
    judger_version: row.judger_version,
    status: row.status,
    stage: row.stage,
    attempts: row.attempts,
    error: row.error,
    created_at: iso(row.created_at),
    started_at: iso(row.started_at),
    finished_at: iso(row.finished_at),
    updated_at: iso(row.updated_at),
    available_at: iso(row.available_at),
    neurons: row.neurons === null || row.neurons === undefined ? null : Number(row.neurons),
    review: row.score === undefined && row.grade === undefined && row.summary === undefined
      ? null
      : {
          score: row.score === null || row.score === undefined ? null : Number(row.score),
          grade: row.grade ?? null,
          summary: row.summary ?? null,
          findings: asJson<unknown[]>(row.findings, []),
          created_at: iso(row.review_created_at),
        },
  };
}

function jobSelect(where: string, order = "j.seq DESC") {
  return `
    SELECT j.*, r.score, r.grade, r.summary, r.findings, r.created_at AS review_created_at
      FROM public.gizlet_review_jobs j
      LEFT JOIN public.gizlet_reviews r ON r.job_id = j.id
      ${where}
      ORDER BY ${order}`;
}

async function enqueueQuality(pool: PgExecutor, actor: Parameters<Parameters<typeof withStaff>[2]>[0], input: {
  repo: string;
  tag: string;
  file: string;
  revision: number;
  sha256: string | null;
  dryRun: boolean;
}) {
  const idRow = await queryOne<{ id: string | null }>(
    pool,
    "SELECT public.quality_enqueue($1, $2, $3, $4, $5, $6, $7) AS id",
    [input.repo, input.tag, input.revision, input.file, input.sha256, actor.userId ?? actor.actorType, input.dryRun],
  );
  if (!idRow?.id) return null;
  const job = await queryOne<QualityJobRow>(pool, jobSelect("WHERE j.id = $1"), [idRow.id]);
  if (!job) throw new Error("quality job missing in enqueue transaction");
  return job;
}

async function dispatchQuality(
  c: Parameters<typeof withStaff>[0],
  actor: Parameters<Parameters<typeof withStaff>[2]>[0],
  job: QualityJobRow,
): Promise<"sent" | "pending"> {
  // The job and audit entry have committed together. The scheduled outbox sweep recovers lost messages.
  let delivery: "sent" | "pending" = "sent";
  try {
    await c.env.QUALITY.send({ id: job.id });
  } catch {
    delivery = "pending";
    console.warn("quality queue delivery deferred to dispatchQuality sweep");
  }

  // Keep the delivery outcome auditable without exposing provider or transport details.
  await writeAudit(c.env, c.req.raw, actor, {
    action: "quality.dispatch",
    targetType: "quality_job",
    targetId: job.id,
    before: { delivery: "pending" },
    after: { delivery },
    reason: delivery === "pending" ? "dispatch deferred" : null,
  }).catch(() => console.warn("quality dispatch outcome audit unavailable"));
  return delivery;
}

qualityRoutes.get("/api/v1/quality/jobs", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 100);
    const status = c.req.query("status")?.trim();
    const source = c.req.query("source")?.trim();
    const judger = c.req.query("judger_version")?.trim();
    const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50));
    const offset = Math.min(100_000, Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0));
    const where: string[] = [];
    const { params, bind } = sqlBinder();
    if (status && ["queued", "running", "retry", "complete", "failed", "stale"].includes(status)) where.push(`j.status = ${bind(status)}`);
    if (source && ["auto", "manual"].includes(source)) where.push(`j.source = ${bind(source)}`);
    if (judger) where.push(`j.judger_version = ${bind(judger.slice(0, 80))}`);
    if (q) {
      const needle = bind(`%${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(`(lower(j.repo) LIKE ${needle} ESCAPE '\\' OR lower(j.tag) LIKE ${needle} ESCAPE '\\' OR lower(j.file) LIKE ${needle} ESCAPE '\\' OR lower(j.id) LIKE ${needle} ESCAPE '\\')`);
    }
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = await queryAll<QualityJobRow>(pool, `${jobSelect(filter)} LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`, params);
    const more = rows.length > limit;
    return c.json({ jobs: rows.slice(0, limit).map(serializeJob), more, limit, offset, next_offset: more ? offset + limit : null, previous_offset: offset > 0 ? Math.max(0, offset - limit) : null }, 200, { "cache-control": "no-store" });
  }),
);

qualityRoutes.get("/api/v1/quality/jobs/:id", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const row = await queryOne<QualityJobRow>(pool, jobSelect("WHERE j.id = $1", "j.seq ASC"), [c.req.param("id")]);
    if (!row) return apiError(c, 404, "not_found", "quality job not found");
    const attempts = await queryAll<{ status: string; stage: string | null; attempts: number; error: string | null; judger_name: string; judger_version: string; dry_run: boolean; updated_at: Date | string }>(
      pool,
      "SELECT status, stage, attempts, error, judger_name, judger_version, dry_run, updated_at FROM public.gizlet_review_jobs WHERE (repo, tag, revision, file, dry_run, sha256) = ($1, $2, $3, $4, $5, $6) ORDER BY seq DESC LIMIT 25",
      [row.repo, row.tag, row.revision, row.file, row.dry_run, row.sha256],
    );
    return c.json({ job: serializeJob(row), attempts: attempts.map((a) => ({ ...a, updated_at: iso(a.updated_at) })) }, 200, { "cache-control": "no-store" });
  }),
);

qualityRoutes.get(`/api/v1/quality/releases/${KEY}/:tag`, (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    const tag = c.req.param("tag");
    if (!r || !tag) return apiError(c, 404, "not_found", "invalid release reference");
    const release = await queryOne<{ repo: string; tag: string; revision: number; status: string }>(pool, "SELECT repo, tag, revision, status FROM releases WHERE repo = $1 AND tag = $2", [r.key, tag]);
    if (!release) return apiError(c, 404, "not_found", "release not found");
    const packages = await queryAll<{ file: string; target: string; tier: string; size: number | null; sha256: string | null; revision: number }>(
      pool,
      `SELECT p.file, p.target, p.tier, p.size, p.sha256, p.revision
         FROM packages p WHERE p.repo = $1 AND p.tag = $2 AND p.revision = $3 AND p.file LIKE '%.gzl' AND p.object IS NOT NULL AND p.sha256 IS NOT NULL ORDER BY p.file ASC`,
      [r.key, tag, release.revision],
    );
    const jobs = await queryAll<QualityJobRow>(pool, jobSelect("WHERE j.repo = $1 AND j.tag = $2 AND j.revision = $3", "j.seq DESC"), [r.key, tag, release.revision]);
    return c.json({ release, packages, jobs: jobs.map(serializeJob) }, 200, { "cache-control": "no-store" });
  }),
);

qualityRoutes.post(`/api/v1/quality/releases/${KEY}/:tag/score`, (c) =>
  withStaff(c, { role: "admin" }, async (actor, pool) => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    const tag = c.req.param("tag");
    if (!r || !tag) return apiError(c, 404, "not_found", "invalid release reference");
    const body = (await c.req.json().catch(() => null)) as { file?: unknown; revision?: unknown; sha256?: unknown; dry_run?: unknown } | null;
    const file = typeof body?.file === "string" ? body.file.trim().slice(0, 300) : "";
    const revision = Number(body?.revision);
    const sha256 = typeof body?.sha256 === "string" && body.sha256.trim() ? body.sha256.trim().slice(0, 128) : null;
    if (typeof body?.dry_run !== "boolean") return apiError(c, 400, "bad_request", "dry_run must be boolean");
    const dryRun = body.dry_run;
    if (!file || !Number.isInteger(revision) || revision < 1) return apiError(c, 400, "bad_request", "file and integer revision are required");
    const packageRow = await queryOne<{ file: string; revision: number; sha256: string | null }>(pool, "SELECT file, revision, sha256 FROM packages WHERE repo = $1 AND tag = $2 AND file = $3", [r.key, tag, file]);
    if (!packageRow) return apiError(c, 404, "not_found", "package not found");
    if (!packageRow.sha256) return apiError(c, 409, "package_not_ready", "package digest is not yet available");
    if (packageRow.revision !== revision || (sha256 && packageRow.sha256 !== sha256)) return apiError(c, 409, "revision_changed", "package revision or digest changed", { revision: packageRow.revision, sha256: packageRow.sha256 });
    const job = await withTransaction(pool, async (tx) => {
      const queued = await enqueueQuality(tx, actor, { repo: r.key, tag, file, revision, sha256: packageRow.sha256, dryRun });
      if (!queued) return null;
      await writeAudit(c.env, c.req.raw, actor, {
        action: dryRun ? "quality.score_dry_run" : "quality.score_formal",
        targetType: "quality_job", targetId: queued.id,
        after: { repo: r.key, tag, revision, file, dry_run: dryRun, judger_version: queued.judger_version, delivery: "pending" },
      }, tx);
      return queued;
    });
    if (!job) return apiError(c, 409, "quality_not_enqueueable", "this package revision is stale");
    const delivery = await dispatchQuality(c, actor, job);
    return c.json({ job: serializeJob(job), delivery }, 202, { "cache-control": "no-store" });
  }),
);

qualityRoutes.post("/api/v1/quality/jobs/:id/retry", (c) =>
  withStaff(c, { role: "admin" }, async (actor, pool) => {
    const id = c.req.param("id");
    const row = await withTransaction(pool, async (tx) => {
      const before = await queryOne<QualityJobRow>(tx, "SELECT * FROM public.gizlet_review_jobs WHERE id = $1 FOR UPDATE", [id]);
      if (!before) return null;
      if (before.status !== "failed") return false;
      const replacement = await queryOne(tx, `SELECT 1 FROM public.gizlet_review_jobs
        WHERE (repo, tag, revision, file, dry_run) = ($1, $2, $3, $4, $5)
          AND (seq > $6 OR status IN ('queued','running','retry')) LIMIT 1`,
        [before.repo, before.tag, before.revision, before.file, before.dry_run, before.seq]);
      if (replacement) return false;
      const returned = await queryOne<{ id: string | null }>(tx, "SELECT public.quality_retry($1) AS id", [id]);
      if (!returned?.id) return false;
      const queued = await queryOne<QualityJobRow>(tx, jobSelect("WHERE j.id = $1"), [returned.id]);
      if (!queued) throw new Error("quality job missing in retry transaction");
      await writeAudit(c.env, c.req.raw, actor, {
        action: "quality.retry", targetType: "quality_job", targetId: id,
        before: { status: before.status, attempts: before.attempts },
        after: { status: queued.status, attempts: queued.attempts, delivery: "pending" },
      }, tx);
      return queued;
    }).catch((error: unknown) => {
      // A concurrent replacement can win after the check. The transaction has rolled back.
      const constraint = (error as { constraint?: string } | null)?.constraint;
      if (isPgCode(error, "23505") && (constraint === "quality_one_active" || constraint === "quality_fixture_one_active")) return false as const;
      throw error;
    });
    if (row === null) return apiError(c, 404, "not_found", "quality job not found");
    if (row === false) return apiError(c, 409, "quality_not_retryable", "only the latest failed job for this package and mode can be retried");
    const delivery = await dispatchQuality(c, actor, row);
    return c.json({ job: serializeJob(row), delivery }, 202, { "cache-control": "no-store" });
  }),
);

qualityRoutes.get("/api/v1/quality/appeals", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const status = c.req.query("status")?.trim();
    const q = (c.req.query("q") ?? "").trim().slice(0, 100);
    const where: string[] = [];
    const { params, bind } = sqlBinder();
    if (["open", "accepted", "rejected"].includes(status ?? "")) where.push(`a.status = ${bind(status)}`);
    if (q) {
      const needle = bind(`%${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(`(lower(a.id) LIKE ${needle} ESCAPE '\\' OR lower(a.job_id) LIKE ${needle} ESCAPE '\\' OR lower(a.message) LIKE ${needle} ESCAPE '\\' OR lower(a.rule) LIKE ${needle} ESCAPE '\\')`);
    }
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const appeals = await queryAll<Record<string, unknown>>(pool, `SELECT a.*, j.repo, j.tag, j.file, j.judger_version, r.score FROM public.gizlet_review_appeals a JOIN public.gizlet_review_jobs j ON j.id = a.job_id LEFT JOIN public.gizlet_reviews r ON r.job_id = j.id ${filter} ORDER BY a.created_at DESC LIMIT 200`, params);
    return c.json({ appeals: appeals.map((a) => ({ ...a, created_at: iso(a.created_at as Date | string), resolved_at: iso(a.resolved_at as Date | string | null) })) }, 200, { "cache-control": "no-store" });
  }),
);

qualityRoutes.post("/api/v1/quality/appeals/:id/resolve", (c) =>
  withStaff(c, { role: "admin" }, async (actor, pool) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as { accepted?: unknown; resolution?: unknown } | null;
    if (typeof body?.accepted !== "boolean") return apiError(c, 400, "bad_request", "accepted must be boolean");
    const accepted = body.accepted;
    const resolution = typeof body?.resolution === "string" ? body.resolution.trim().slice(0, 2000) : "";
    if (!resolution) return apiError(c, 400, "bad_request", "resolution is required");
    return withTransaction(pool, async (tx) => {
      const before = await queryOne<Record<string, unknown>>(tx, "SELECT * FROM public.gizlet_review_appeals WHERE id = $1 FOR UPDATE", [id]);
      if (!before) return apiError(c, 404, "not_found", "appeal not found");
      if (before.status !== "open") return apiError(c, 409, "appeal_resolved", "appeal is already resolved");
      const result = await queryOne<{ resolved: boolean }>(tx, "SELECT public.quality_resolve($1, $2, $3, $4) AS resolved", [id, accepted, resolution, actor.userId ?? actor.actorType]);
      if (!result?.resolved) return apiError(c, 409, "appeal_conflict", "appeal changed while resolving");
      const after = await queryOne<Record<string, unknown>>(tx, "SELECT * FROM public.gizlet_review_appeals WHERE id = $1", [id]);
      await writeAudit(c.env, c.req.raw, actor, { action: accepted ? "quality.appeal.accept" : "quality.appeal.reject", targetType: "quality_appeal", targetId: id, before: { status: before.status }, after: { status: after?.status, resolution } }, tx);
      return c.json({ appeal: after ? { ...after, created_at: iso(after.created_at as Date | string), resolved_at: iso(after.resolved_at as Date | string | null) } : null }, 200, { "cache-control": "no-store" });
    });
  }),
);

qualityRoutes.get("/api/v1/quality/stats", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const coverage = await queryOne<{ packages: string | number; assessed: string | number; complete: string | number; queued: string | number }>(pool, `
      SELECT count(*) AS packages,
        count(q.job_id) AS assessed,
        count(q.job_id) AS complete,
        count(*) FILTER (WHERE active.status IN ('queued','running','retry')) AS queued
      FROM packages p JOIN releases rel ON rel.repo = p.repo AND rel.tag = p.tag AND rel.revision = p.revision AND rel.status = 'ready'
      LEFT JOIN public.quality_scores q ON q.repo = p.repo AND q.tag = p.tag AND q.revision = p.revision AND q.file = p.file
      LEFT JOIN LATERAL (
        SELECT j.status FROM public.gizlet_review_jobs j
        WHERE j.repo = p.repo AND j.tag = p.tag AND j.revision = p.revision AND j.file = p.file AND NOT j.dry_run
        ORDER BY j.seq DESC LIMIT 1
      ) active ON true
      WHERE p.file LIKE '%.gzl' AND p.object IS NOT NULL AND p.sha256 IS NOT NULL`);
    const distribution = await queryAll<{ bucket: string; count: string | number }>(pool, `
      SELECT CASE WHEN q.score >= 95 THEN 'A+' WHEN q.score >= 90 THEN 'A' WHEN q.score >= 80 THEN 'B' WHEN q.score >= 70 THEN 'C' WHEN q.score >= 60 THEN 'D' ELSE 'F' END AS bucket, count(*) AS count
      FROM public.quality_scores q JOIN packages p ON p.repo = q.repo AND p.tag = q.tag AND p.revision = q.revision AND p.file = q.file AND p.file LIKE '%.gzl' AND p.object IS NOT NULL AND p.sha256 IS NOT NULL JOIN releases rel ON rel.repo = p.repo AND rel.tag = p.tag AND rel.revision = p.revision AND rel.status = 'ready' GROUP BY 1 ORDER BY 1`);
    const issues = await queryAll<{ rule: string; count: string | number }>(pool, `
      SELECT coalesce(item->>'rule', 'unknown') AS rule, count(*) AS count
      FROM public.quality_scores q JOIN gizlet_reviews r ON r.job_id = q.job_id JOIN packages p ON p.repo = q.repo AND p.tag = q.tag AND p.revision = q.revision AND p.file = q.file AND p.file LIKE '%.gzl' AND p.object IS NOT NULL AND p.sha256 IS NOT NULL JOIN releases rel ON rel.repo = p.repo AND rel.tag = p.tag AND rel.revision = p.revision AND rel.status = 'ready' CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.findings) = 'array' THEN r.findings ELSE '[]'::jsonb END) item
      GROUP BY item->>'rule' ORDER BY count(*) DESC LIMIT 10`);
    const cost = await queryOne<{ neurons: string | number; jobs: string | number; dry_run_neurons: string | number; formal_neurons: string | number }>(pool, "SELECT coalesce(sum(neurons), 0) AS neurons, count(*) FILTER (WHERE neurons > 0) AS jobs, coalesce(sum(neurons) FILTER (WHERE dry_run), 0) AS dry_run_neurons, coalesce(sum(neurons) FILTER (WHERE NOT dry_run), 0) AS formal_neurons FROM public.gizlet_review_jobs");
    return c.json({ coverage: { packages: Number(coverage?.packages ?? 0), assessed: Number(coverage?.assessed ?? 0), complete: Number(coverage?.complete ?? 0), queued: Number(coverage?.queued ?? 0) }, distribution: distribution.map((x) => ({ bucket: x.bucket, count: Number(x.count) })), common_issues: issues.map((x) => ({ rule: x.rule, count: Number(x.count) })), cost: { neurons: Number(cost?.neurons ?? 0), jobs: Number(cost?.jobs ?? 0), dry_run_neurons: Number(cost?.dry_run_neurons ?? 0), formal_neurons: Number(cost?.formal_neurons ?? 0), estimate: true } }, 200, { "cache-control": "no-store" });
  }),
);

qualityRoutes.get("/api/v1/quality/rank-preview", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const rows = await queryAll<{ repo: string; name: string | null; base_rank_score: number | null; quality_score: number | null; status: string | null; factor: number; effective_rank_score: number }>(pool, `
      SELECT g.repo, g.name, g.rank_score AS base_rank_score, q.score AS quality_score,
        CASE WHEN q.score IS NULL THEN 1::double precision ELSE 0.5 + q.score::double precision / 200 END AS factor,
        g.rank_score * CASE WHEN q.score IS NULL THEN 1::double precision ELSE 0.5 + q.score::double precision / 200 END AS effective_rank_score,
        CASE WHEN q.score IS NULL THEN NULL ELSE 'complete' END AS status
      FROM gizlets g
      LEFT JOIN LATERAL (
        SELECT p.file, p.revision, p.tag
        FROM packages p
        WHERE p.repo = g.repo AND p.tag = g.latest_tag AND p.object IS NOT NULL AND p.file LIKE '%.gzl'
        ORDER BY CASE WHEN p.target = 'aarch64-unknown-linux-gnu' AND p.tier = 'lite' THEN 0 ELSE 1 END, p.file ASC
        LIMIT 1
      ) package ON true
      LEFT JOIN public.quality_scores q ON q.repo = g.repo AND q.tag = package.tag AND q.revision = package.revision AND q.file = package.file
      WHERE g.visibility <> 'blocked' ORDER BY effective_rank_score DESC NULLS LAST, g.flame DESC NULLS LAST, g.updated_at DESC LIMIT 100`);
    return c.json({ rows: rows.map((r) => ({ ...r, base_rank_score: r.base_rank_score === null ? null : Number(r.base_rank_score), quality_score: r.quality_score === null ? null : Number(r.quality_score), factor: Number(r.factor), effective_rank_score: Number(r.effective_rank_score) })) }, 200, { "cache-control": "no-store" });
  }),
);
