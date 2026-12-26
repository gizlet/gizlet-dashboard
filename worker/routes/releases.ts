import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import { fromMs, markExploreFacetsDirty, queryAll, queryExec, queryOne, sqlBinder, toMs, withTransaction } from "../lib/pg.ts";
import { hostedRef, repoRef } from "../lib/repo.ts";
import { parseJson, promoteReadyRelease, reportInfected, requeueRelease, type PackageRow, type ReleaseRow } from "../lib/registry.ts";
import { rescore } from "../lib/score.ts";

export const releaseRoutes = new Hono<{ Bindings: Env }>();

const KEY = ":host{github\\.com|gizlet\\.io}/:owner/:repo";
const STUCK_MS = 30 * 60 * 1000;

function parseKey(host: string, owner: string, repo: string) {
  return host === "gizlet.io" ? hostedRef(owner, repo) : repoRef(owner, repo);
}

releaseRoutes.get("/api/v1/releases", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const status = c.req.query("status");
    const scan = c.req.query("scan");
    const stuck = c.req.query("stuck") === "1";
    const q = (c.req.query("q") ?? "").trim().slice(0, 100);
    const limit = Math.min(100, Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50));
    const offset = Math.min(100_000, Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0));

    const where: string[] = [];
    const { params, bind } = sqlBinder();

    if (status) where.push(`r.status = ${bind(status)}`);
    if (scan === "unscanned") where.push(`r.scan IS NULL`);
    else if (scan === "clean" || scan === "review" || scan === "infected") where.push(`r.scan = ${bind(scan)}`);
    if (stuck) {
      where.push(`r.status IN ('pending', 'mirroring', 'checking', 'scanning') AND r.updated_at <= ${bind(fromMs(Date.now() - STUCK_MS))}`);
    }
    if (q) {
      const p = bind(`%${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(
        `(lower(r.repo) LIKE ${p} ESCAPE '\\' OR lower(r.tag) LIKE ${p} ESCAPE '\\' OR lower(coalesce(r.error, '')) LIKE ${p} ESCAPE '\\')`,
      );
    }

    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const now = Date.now();
    const results = await queryAll<ReleaseRow & { gizlet_name: string | null; gizlet_names: unknown }>(
      pool,
      `SELECT r.*, g.name AS gizlet_name, g.names AS gizlet_names
         FROM releases r LEFT JOIN gizlets g ON g.repo = r.repo
        ${filter}
        ORDER BY r.updated_at DESC, r.repo ASC, r.tag DESC
        LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`,
      params,
    );

    const more = results.length > limit;
    return c.json(
      {
        releases: results.slice(0, limit).map((r) => ({
          repo: r.repo,
          gizlet_name: r.gizlet_name,
          gizlet_names: parseJson<Record<string, string>>(r.gizlet_names, {}),
          tag: r.tag,
          version: r.version,
          status: r.status,
          source: r.source ?? "github",
          revision: r.revision,
          error: r.error,
          warnings: parseJson<string[]>(r.warnings, []),
          mirrored: Boolean(r.mirrored),
          stuck: ["pending", "mirroring", "checking", "scanning"].includes(r.status) && now - toMs(r.updated_at) >= STUCK_MS,
          scan: r.scan ? { result: r.scan, ...parseJson<Record<string, unknown>>(r.scan_report, {}) } : null,
          published_at: new Date(r.published_at).toISOString(),
          updated_at: new Date(r.updated_at).toISOString(),
        })),
        more,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

releaseRoutes.post(`/api/v1/gizlets/${KEY}/releases/:tag/requeue`, (c) =>
  withStaff(c, { role: "admin", allowEmptyBody: true }, async (actor, pool) => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    const tag = c.req.param("tag");
    if (!r || !tag) return apiError(c, 404, "not_found", "invalid release reference");

    const before = await queryOne<Pick<ReleaseRow, "status" | "revision" | "error">>(
      pool,
      "SELECT status, revision, error FROM releases WHERE repo = $1 AND tag = $2",
      [r.key, tag],
    );
    if (!before) return apiError(c, 404, "not_found", `${r.key} has no indexed release ${tag}`);

    const updated = await requeueRelease(c.env, r.key, tag);
    if (!updated) return apiError(c, 404, "not_found", `${r.key} has no indexed release ${tag}`);

    await writeAudit(c.env, c.req.raw, actor, {
      action: "release.requeue",
      targetType: "release",
      targetId: `${r.key}@${tag}`,
      before,
      after: { status: updated.status, revision: updated.revision },
      reason: "Requeued to gizlet-mirror queue",
    });

    return c.json(
      {
        repo: updated.repo,
        tag: updated.tag,
        status: updated.status,
        revision: updated.revision,
        updated_at: new Date(updated.updated_at).toISOString(),
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

releaseRoutes.post(`/api/v1/gizlets/${KEY}/releases/:tag/scan`, (c) =>
  withStaff(c, { role: "admin" }, async (actor, pool) => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    const tag = c.req.param("tag");
    if (!r || !tag) return apiError(c, 404, "not_found", "invalid release reference");

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return apiError(c, 400, "bad_request", "JSON body required");

    const result = body.result;
    if (result !== "clean" && result !== "infected") {
      return apiError(c, 400, "bad_request", "result must be clean or infected");
    }
    const engine = typeof body.engine === "string" ? body.engine.trim().slice(0, 100) || null : null;
    const reportUrl = typeof body.report_url === "string" ? body.report_url.trim().slice(0, 500) || null : null;
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) || null : null;
    if (reportUrl && !/^https:\/\//.test(reportUrl)) {
      return apiError(c, 400, "bad_request", "report_url must start with https://");
    }

    const rel = await queryOne<ReleaseRow>(pool, "SELECT * FROM releases WHERE repo = $1 AND tag = $2", [r.key, tag]);
    if (!rel) return apiError(c, 404, "not_found", `${r.key} has no indexed release ${tag}`);
    if (body.revision !== undefined && body.revision !== rel.revision) {
      return apiError(c, 409, "revision_changed", `release revision is now ${rel.revision}`, { revision: rel.revision });
    }
    if (result === "clean" && !["ready", "quarantined", "scanning"].includes(rel.status)) {
      return apiError(c, 409, "not_ready", "only a ready, scanning, or quarantined release can be marked clean");
    }

    const report = {
      engine,
      report_url: reportUrl,
      note,
      scanned_at: new Date().toISOString(),
    };
    const reportJson = JSON.stringify(report);

    let quarantinedCount = 0;
    if (result === "clean") {
      const cleanOutcome = await withTransaction(pool, async (tx) => {
        // Canonical lock order matching gizlet/src/scan-jobs.ts:
        // infected:global (shared) -> release:ptr:<repo> -> gizlets -> releases -> scan_jobs.
        await tx.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('infected:global', 0))");
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`release:ptr:${r.key}`]);
        await tx.query("SELECT 1 FROM gizlets WHERE repo = $1 FOR UPDATE", [r.key]);
        const locked = await queryOne<Pick<ReleaseRow, "status" | "revision">>(
          tx,
          "SELECT status, revision FROM releases WHERE repo = $1 AND tag = $2 FOR UPDATE",
          [r.key, tag],
        );
        if (!locked || locked.revision !== rel.revision || !["ready", "quarantined", "scanning"].includes(locked.status)) {
          return { updated: false, becameReady: false };
        }
        const becameReady = locked.status === "quarantined" || locked.status === "scanning";
        await tx.query(
          `UPDATE releases
              SET scan = 'clean', scan_report = $1::jsonb,
                  status = CASE WHEN status IN ('quarantined', 'scanning') THEN 'ready' ELSE status END,
                  error = CASE WHEN status IN ('quarantined', 'scanning') THEN NULL ELSE error END,
                  updated_at = now()
            WHERE repo = $2 AND tag = $3 AND revision = $4`,
          [reportJson, r.key, tag, rel.revision],
        );
        await tx.query(
          `UPDATE scan_jobs
              SET status = 'complete', stage = 'staff_override', lease_expires_at = NULL,
                  finished_at = now(), updated_at = now()
            WHERE repo = $1 AND tag = $2 AND revision = $3 AND status IN ('queued', 'running', 'retry', 'quarantined')`,
          [r.key, tag, rel.revision],
        );
        if (becameReady) {
          await promoteReadyRelease(tx, r.key, tag, rel.revision);
        }
        return { updated: true, becameReady };
      });
      if (!cleanOutcome.updated) {
        return apiError(c, 409, "revision_changed", "release changed while recording scan");
      }
      await rescore(c.env, r.key);
      if (cleanOutcome.becameReady) {
        await markExploreFacetsDirty(c.env).catch(() => {});
      }
    } else {
      const errText = `malware scan failed${engine ? ` (${engine})` : ""}${note ? `: ${note}` : ""}`;
      const outcome = await reportInfected(
        c.env,
        { repo: r.key, tag, revision: rel.revision },
        reportJson,
        errText,
      );
      if (!outcome.matched) {
        return apiError(c, 409, "revision_changed", "release changed while recording scan");
      }
      quarantinedCount = outcome.quarantinedCount;
    }

    const [fresh, pkgs, g] = await Promise.all([
      queryOne<ReleaseRow>(pool, "SELECT * FROM releases WHERE repo = $1 AND tag = $2", [r.key, tag]),
      queryAll<PackageRow>(pool, "SELECT * FROM packages WHERE repo = $1 AND tag = $2", [r.key, tag]),
      queryOne<{ marks: string[] }>(pool, "SELECT marks FROM gizlets WHERE repo = $1", [r.key]),
    ]);

    await writeAudit(c.env, c.req.raw, actor, {
      action: `release.scan.${result}`,
      targetType: "release",
      targetId: `${r.key}@${tag}`,
      before: { status: rel.status, scan: rel.scan, revision: rel.revision },
      after: { status: fresh?.status ?? null, scan: result, quarantined_count: quarantinedCount, report },
      reason: note,
    });

    return c.json(
      {
        repo: fresh?.repo ?? r.key,
        tag: fresh?.tag ?? tag,
        version: fresh?.version ?? rel.version,
        status: fresh?.status ?? rel.status,
        revision: fresh?.revision ?? rel.revision,
        error: fresh?.error ?? null,
        warnings: parseJson<string[]>(fresh?.warnings ?? null, []),
        mirrored: Boolean(fresh?.mirrored),
        scan: { result, ...report },
        quarantined_count: quarantinedCount,
        marks: parseJson<string[]>(g?.marks ?? null, []),
        packages: pkgs.map((p) => ({ file: p.file, target: p.target, tier: p.tier, size: p.size, sha256: p.sha256 })),
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

releaseRoutes.post(`/api/v1/gizlets/${KEY}/releases/:tag/rescan`, (c) =>
  withStaff(c, { role: "admin", allowEmptyBody: true }, async (actor, pool) => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    const tag = c.req.param("tag");
    if (!r || !tag) return apiError(c, 404, "not_found", "invalid release reference");

    const txResult = await withTransaction(pool, async (tx) => {
      // Canonical lock order matching scan/requeue/completeScan: release:ptr:<repo> -> gizlets -> releases.
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`release:ptr:${r.key}`]);
      await tx.query("SELECT 1 FROM gizlets WHERE repo = $1 FOR NO KEY UPDATE", [r.key]);
      const rel = await queryOne<Pick<ReleaseRow, "status" | "revision">>(
        tx,
        "SELECT status, revision FROM releases WHERE repo = $1 AND tag = $2 FOR UPDATE",
        [r.key, tag],
      );
      if (!rel) return { error: "not_found" as const };
      if (!["ready", "quarantined", "scanning"].includes(rel.status)) {
        return { error: "not_scannable" as const };
      }

      const mode = rel.status === "quarantined" || rel.status === "scanning" ? "enforce" : "shadow";
      const job = await queryOne<{ id: string }>(
        tx,
        `INSERT INTO scan_jobs (repo, tag, revision, mode, status, stage)
         VALUES ($1, $2, $3, $4, 'queued', 'queued')
         ON CONFLICT (repo, tag, revision) WHERE status IN ('queued', 'running', 'retry')
         DO UPDATE SET id = scan_jobs.id
         RETURNING id`,
        [r.key, tag, rel.revision, mode],
      );
      if (!job) return { error: "rescan_failed" as const };

      await tx.query(
        `UPDATE releases
            SET status = CASE WHEN status = 'quarantined' THEN 'scanning' ELSE status END,
                scan_queued_at = now(),
                updated_at = now()
          WHERE repo = $1 AND tag = $2 AND revision = $3`,
        [r.key, tag, rel.revision],
      );

      await writeAudit(
        c.env,
        c.req.raw,
        actor,
        {
          action: "release.rescan",
          targetType: "release",
          targetId: `${r.key}@${tag}`,
          before: { status: rel.status, revision: rel.revision },
          after: { job_id: job.id, mode, delivery: "pending" },
        },
        tx,
      );
      return { id: job.id, revision: rel.revision, mode };
    });

    if ("error" in txResult) {
      if (txResult.error === "not_found") return apiError(c, 404, "not_found", `${r.key} has no indexed release ${tag}`);
      if (txResult.error === "not_scannable") return apiError(c, 409, "not_scannable", "only ready, scanning, or quarantined releases can be rescanned");
      return apiError(c, 409, "rescan_failed", "could not enqueue scan job");
    }

    let delivery: "sent" | "pending" = "pending";
    if (c.env.SCAN) {
      try {
        await c.env.SCAN.send({ id: txResult.id, repo: r.key, tag, revision: txResult.revision });
        delivery = "sent";
      } catch {
        delivery = "pending";
      }
    }

    await writeAudit(c.env, c.req.raw, actor, {
      action: "release.rescan.dispatch",
      targetType: "scan_job",
      targetId: txResult.id,
      before: { delivery: "pending" },
      after: { delivery },
      reason: delivery === "pending" ? "dispatch deferred" : null,
    }).catch(() => console.warn("rescan dispatch outcome audit unavailable"));

    return c.json({ job_id: txResult.id, delivery, mode: txResult.mode }, 202, { "cache-control": "no-store" });
  }),
);
