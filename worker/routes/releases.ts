import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import { hostedRef, repoRef } from "../lib/repo.ts";
import { parseJson, reportInfected, requeueRelease, type PackageRow, type ReleaseRow } from "../lib/registry.ts";
import { rescore } from "../lib/score.ts";

export const releaseRoutes = new Hono<{ Bindings: Env }>();

const KEY = ":host{github\\.com|gizlet\\.io}/:owner/:repo";
const STUCK_MS = 30 * 60 * 1000;

function parseKey(host: string, owner: string, repo: string) {
  return host === "gizlet.io" ? hostedRef(owner, repo) : repoRef(owner, repo);
}

releaseRoutes.get("/api/v1/releases", (c) =>
  withStaff(c, { role: "curator" }, async () => {
    const status = c.req.query("status");
    const scan = c.req.query("scan");
    const stuck = c.req.query("stuck") === "1";
    const q = (c.req.query("q") ?? "").trim().slice(0, 100);
    const limit = Math.min(100, Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50));
    const offset = Math.min(100_000, Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0));

    const where: string[] = [];
    const binds: unknown[] = [];
    const bind = (v: unknown) => {
      binds.push(v);
      return `?${binds.length}`;
    };

    if (status) where.push(`r.status = ${bind(status)}`);
    if (scan === "unscanned") where.push(`r.scan IS NULL`);
    else if (scan === "clean" || scan === "infected") where.push(`r.scan = ${bind(scan)}`);
    if (stuck) {
      where.push(`r.status IN ('pending', 'mirroring', 'checking') AND r.updated_at <= ${bind(Date.now() - STUCK_MS)}`);
    }
    if (q) {
      const p = bind(`%${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(`(lower(r.repo) LIKE ${p} ESCAPE '\\' OR lower(r.tag) LIKE ${p} ESCAPE '\\' OR lower(coalesce(r.error, '')) LIKE ${p} ESCAPE '\\')`);
    }

    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const now = Date.now();
    const { results } = await c.env.DB.prepare(
      `SELECT r.*, g.name AS gizlet_name, g.names AS gizlet_names
         FROM releases r LEFT JOIN gizlets g ON g.repo = r.repo
        ${filter}
        ORDER BY r.updated_at DESC
        LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`,
    )
      .bind(...binds)
      .all<ReleaseRow & { gizlet_name: string | null; gizlet_names: string | null }>();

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
          mirrored: r.mirrored === 1,
          stuck: ["pending", "mirroring", "checking"].includes(r.status) && now - r.updated_at >= STUCK_MS,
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
  withStaff(c, { role: "admin", allowEmptyBody: true }, async (actor) => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    const tag = c.req.param("tag");
    if (!r || !tag) return apiError(c, 404, "not_found", "invalid release reference");

    const before = await c.env.DB.prepare("SELECT status, revision, error FROM releases WHERE repo = ? AND tag = ?")
      .bind(r.key, tag)
      .first<Pick<ReleaseRow, "status" | "revision" | "error">>();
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
  withStaff(c, { role: "admin" }, async (actor) => {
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

    const rel = await c.env.DB.prepare("SELECT * FROM releases WHERE repo = ? AND tag = ?")
      .bind(r.key, tag)
      .first<ReleaseRow>();
    if (!rel) return apiError(c, 404, "not_found", `${r.key} has no indexed release ${tag}`);
    if (body.revision !== undefined && body.revision !== rel.revision) {
      return apiError(c, 409, "revision_changed", `release revision is now ${rel.revision}`, { revision: rel.revision });
    }
    if (result === "clean" && rel.status !== "ready") {
      return apiError(c, 409, "not_ready", "only a ready release can be marked clean");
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
      const upd = await c.env.DB.prepare(
        "UPDATE releases SET scan = 'clean', scan_report = ? WHERE repo = ? AND tag = ? AND revision = ? AND status = 'ready'",
      )
        .bind(reportJson, r.key, tag, rel.revision)
        .run();
      if (!upd.meta.changes) {
        return apiError(c, 409, "revision_changed", "release changed while recording scan");
      }
      await rescore(c.env, r.key);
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
      c.env.DB.prepare("SELECT * FROM releases WHERE repo = ? AND tag = ?").bind(r.key, tag).first<ReleaseRow>(),
      c.env.DB.prepare("SELECT * FROM packages WHERE repo = ? AND tag = ?").bind(r.key, tag).all<PackageRow>(),
      c.env.DB.prepare("SELECT marks FROM gizlets WHERE repo = ?").bind(r.key).first<{ marks: string }>(),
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
        mirrored: fresh?.mirrored === 1,
        scan: { result, ...report },
        quarantined_count: quarantinedCount,
        marks: parseJson<string[]>(g?.marks ?? null, []),
        packages: pkgs.results.map((p) => ({ file: p.file, target: p.target, tier: p.tier, size: p.size, sha256: p.sha256 })),
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);
