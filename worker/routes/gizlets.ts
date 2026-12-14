import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import { validateFeaturedCollections, type FeaturedCollection } from "../lib/featured-config.ts";
import { ownerKeyForGizlet, parseTakedownOptions, recordTakedown, type TakedownRow, type StrikeRow } from "../lib/dmca.ts";
import { hostedRef, isHostedKey, repoRef } from "../lib/repo.ts";
import {
  deleteGizlet,
  dlUrl,
  isRemoved,
  markAwesome,
  parseJson,
  setVisibility,
  VISIBILITIES,
  type GizletRow,
  type PackageRow,
  type ReleaseRow,
  type Visibility,
} from "../lib/registry.ts";

export const gizletRoutes = new Hono<{ Bindings: Env }>();

const KEY = ":host{github\\.com|gizlet\\.io}/:owner/:repo";

function parseKey(host: string, owner: string, repo: string) {
  return host === "gizlet.io" ? hostedRef(owner, repo) : repoRef(owner, repo);
}

function actorForFame(actor: { user: { id: string; name: string; image: string | null; githubLogin: string | null; handle: string | null } | null }) {
  if (!actor.user) return null;
  return {
    id: actor.user.id,
    name: actor.user.name,
    image: actor.user.image,
    github: actor.user.githubLogin,
    handle: actor.user.handle,
  };
}

function gizletSummary(env: Env, g: GizletRow & { release_warnings?: string | null }) {
  const marks = parseJson<string[]>(g.marks, []);
  return {
    repo: g.repo,
    owner: g.owner,
    name_repo: g.name_repo,
    app_id: g.app_id,
    name: g.name,
    names: parseJson<Record<string, string>>(g.names, {}),
    description: g.description,
    kind: g.kind,
    category: g.category,
    platform: g.platform,
    source: isHostedKey(g.repo) ? "hosted" : "github",
    version: g.version,
    latest_tag: g.latest_tag,
    stable_tag: g.stable_tag,
    icon_url: !isRemoved(g.visibility) && g.icon && g.latest_tag ? dlUrl(env, g.repo, g.latest_tag, g.icon) : null,
    private: g.private === 1,
    visibility: g.visibility,
    locked: g.visibility_locked === 1,
    reason: g.visibility_reason,
    publish: g.publish !== 0,
    marks,
    awesome: marks.includes("awesome"),
    scanned: marks.includes("scanned"),
    score: g.score,
    flame: g.flame,
    downloads: g.downloads,
    likes: g.like_count,
    comments: g.comment_count,
    warnings: parseJson<string[]>(g.release_warnings ?? null, []),
    takedown_kind: g.takedown_kind,
    takedown_reference: g.takedown_reference,
    takedown_claimant: g.takedown_claimant,
    updated_at: new Date(g.updated_at).toISOString(),
  };
}

gizletRoutes.get("/api/v1/gizlets", (c) =>
  withStaff(c, { role: "curator" }, async (actor) => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 100);
    const visibility = c.req.query("visibility");
    const kind = c.req.query("kind");
    const platform = c.req.query("platform");
    const source = c.req.query("source");
    const warnings = c.req.query("warnings");
    const publish = c.req.query("publish");
    const sort = c.req.query("sort") ?? "updated";
    const limit = Math.min(100, Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50));
    const offset = Math.min(100_000, Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0));

    if (visibility && !(VISIBILITIES as readonly string[]).includes(visibility)) {
      return apiError(c, 400, "bad_request", "invalid visibility filter");
    }

    const where: string[] = [];
    const binds: unknown[] = [];
    const bind = (v: unknown) => {
      binds.push(v);
      return `?${binds.length}`;
    };

    if (q) {
      const p = bind(`%${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(`(lower(g.repo) LIKE ${p} ESCAPE '\\' OR lower(g.name) LIKE ${p} ESCAPE '\\' OR lower(g.owner) LIKE ${p} ESCAPE '\\' OR lower(g.app_id) LIKE ${p} ESCAPE '\\')`);
    }
    if (visibility) where.push(`g.visibility = ${bind(visibility)}`);
    if (kind) where.push(`g.kind = ${bind(kind)}`);
    if (platform) {
      if (platform === "native") where.push(`g.kind = 'app' AND (g.platform = 'native' OR g.platform IS NULL)`);
      else where.push(`g.platform = ${bind(platform)}`);
    }
    if (source === "hosted") where.push(`g.repo LIKE 'gizlet.io/%'`);
    else if (source === "github") where.push(`g.repo LIKE 'github.com/%'`);
    if (publish === "0") where.push(`g.publish = 0`);
    else if (publish === "1") where.push(`g.publish = 1`);
    if (warnings === "1") where.push(`coalesce(r.warnings, '[]') != '[]'`);
    else if (warnings === "0") where.push(`coalesce(r.warnings, '[]') = '[]'`);

    const orderMap: Record<string, string> = {
      updated: "g.updated_at DESC, g.repo ASC",
      flame: "g.flame DESC, g.updated_at DESC",
      downloads: "g.downloads DESC, g.updated_at DESC",
      score: "g.score DESC, g.updated_at DESC",
      name: "lower(g.name) ASC, g.repo ASC",
    };
    const orderBy = orderMap[sort] ?? orderMap.updated;
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const { results } = await c.env.DB.prepare(
      `SELECT g.*, r.warnings AS release_warnings
         FROM gizlets g
         LEFT JOIN releases r ON r.repo = g.repo AND r.tag = g.latest_tag
        ${filter}
        ORDER BY ${orderBy}
        LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`,
    )
      .bind(...binds)
      .all<GizletRow & { release_warnings: string | null }>();

    const more = results.length > limit;
    return c.json(
      {
        gizlets: results.slice(0, limit).map((g) => gizletSummary(c.env, g)),
        more,
        admin: actor.roles.includes("admin"),
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

gizletRoutes.get(`/api/v1/gizlets/${KEY}`, (c) =>
  withStaff(c, { role: "curator" }, async () => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    if (!r) return apiError(c, 404, "not_found", "invalid repository key");
    const g = await c.env.DB.prepare("SELECT * FROM gizlets WHERE repo = ?").bind(r.key).first<GizletRow>();
    if (!g) return apiError(c, 404, "not_found", "gizlet is not indexed");

    const ownerKey = await ownerKeyForGizlet(c.env, g);
    const [releasesRes, packagesRes, takedownsRes, strikeRow, notesRes] = await Promise.all([
      c.env.DB.prepare("SELECT * FROM releases WHERE repo = ? ORDER BY published_at DESC LIMIT 30").bind(r.key).all<ReleaseRow>(),
      c.env.DB.prepare("SELECT * FROM packages WHERE repo = ? ORDER BY tag DESC, tier, target").bind(r.key).all<PackageRow>(),
      c.env.DB.prepare("SELECT * FROM takedowns WHERE repo = ? ORDER BY created_at DESC LIMIT 20").bind(r.key).all<TakedownRow>(),
      c.env.DB.prepare("SELECT * FROM infringer_strikes WHERE owner_key = ?").bind(ownerKey).first<StrikeRow>(),
      c.env.DASHBOARD_DB.prepare(
        "SELECT id, target_type, target_id, author_user_id, author_name, body, created_at FROM operator_notes WHERE target_type = 'gizlet' AND target_id = ? ORDER BY created_at DESC LIMIT 50",
      )
        .bind(r.key)
        .all<{ id: number; target_type: string; target_id: string; author_user_id: string; author_name: string; body: string; created_at: number }>(),
    ]);

    const latestRel = releasesRes.results.find((rel) => rel.tag === g.latest_tag);
    return c.json(
      {
        gizlet: gizletSummary(c.env, { ...g, release_warnings: latestRel?.warnings ?? null }),
        owner_key: ownerKey,
        strikes: strikeRow ?? { owner_key: ownerKey, strike_count: 0, last_takedown_at: null, blocked_at: null },
        releases: releasesRes.results.map((rel) => ({
          repo: rel.repo,
          tag: rel.tag,
          version: rel.version,
          status: rel.status,
          source: rel.source ?? "github",
          revision: rel.revision,
          error: rel.error,
          warnings: parseJson<string[]>(rel.warnings, []),
          mirrored: rel.mirrored === 1,
          scan: rel.scan ? { result: rel.scan, ...parseJson<Record<string, unknown>>(rel.scan_report, {}) } : null,
          published_at: new Date(rel.published_at).toISOString(),
          updated_at: new Date(rel.updated_at).toISOString(),
          packages: packagesRes.results
            .filter((p) => p.tag === rel.tag && p.revision === rel.revision)
            .map((p) => ({ file: p.file, target: p.target, tier: p.tier, size: p.size, sha256: p.sha256 })),
        })),
        takedowns: takedownsRes.results.map((t) => ({
          ...t,
          created_at: new Date(t.created_at).toISOString(),
          reversed_at: t.reversed_at ? new Date(t.reversed_at).toISOString() : null,
        })),
        notes: notesRes.results.map((n) => ({
          ...n,
          created_at: new Date(n.created_at).toISOString(),
        })),
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

gizletRoutes.post(`/api/v1/gizlets/${KEY}/visibility`, (c) =>
  withStaff(c, { role: "curator" }, async (actor) => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    if (!r) return apiError(c, 404, "not_found", "invalid repository key");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return apiError(c, 400, "bad_request", "JSON body required");

    const v = typeof body.visibility === "string" ? body.visibility.trim().toLowerCase() : "";
    if (v !== "auto" && !(VISIBILITIES as readonly string[]).includes(v)) {
      return apiError(c, 400, "bad_request", "visibility must be published, listed, unpublished, blocked, or auto");
    }
    const isAdmin = actor.roles.includes("admin");
    if (v === "blocked" && !isAdmin) {
      return apiError(c, 403, "admin_only", "only admins can block a gizlet");
    }
    const existing = await c.env.DB.prepare("SELECT * FROM gizlets WHERE repo = ?").bind(r.key).first<GizletRow>();
    if (!existing) return apiError(c, 404, "not_found", "gizlet is not indexed");
    if (existing.visibility === "blocked" && !isAdmin) {
      return apiError(c, 403, "admin_only", "only admins can unblock a blocked gizlet");
    }
    if (!isAdmin && (v === "published" || v === "listed" || v === "auto")) {
      const activeTakedown = await c.env.DB.prepare(
        "SELECT 1 AS hit FROM takedowns WHERE repo = ? AND reversed_at IS NULL LIMIT 1",
      )
        .bind(r.key)
        .first<{ hit: number }>();
      if (activeTakedown) {
        return apiError(c, 403, "admin_only", "only admins can restore a gizlet with an active takedown");
      }
    }

    const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) || null : null;
    const td = parseTakedownOptions(body, v, reason);
    if ("error" in td) return apiError(c, 400, "bad_request", td.error);

    const ok = await setVisibility(c.env, r.key, v as Visibility | "auto", reason, {
      keepBlocked: !isAdmin,
      actor: actorForFame(actor),
    });
    if (!ok) {
      const [check, activeTakedown] = await Promise.all([
        c.env.DB.prepare("SELECT visibility FROM gizlets WHERE repo = ?").bind(r.key).first<{ visibility: string }>(),
        c.env.DB.prepare("SELECT 1 AS hit FROM takedowns WHERE repo = ? AND reversed_at IS NULL LIMIT 1")
          .bind(r.key)
          .first<{ hit: number }>(),
      ]);
      if (check?.visibility === "blocked" && !isAdmin) return apiError(c, 403, "admin_only", "only admins can unblock a blocked gizlet");
      if (activeTakedown && !isAdmin) return apiError(c, 403, "admin_only", "only admins can restore a gizlet with an active takedown");
      return apiError(c, 404, "not_found", "gizlet is not indexed");
    }

    let takedown: Awaited<ReturnType<typeof recordTakedown>> | null = null;
    if (td.record) {
      takedown = await recordTakedown(c.env, existing, {
        ...td.record,
        actor: actor.user?.handle ?? actor.user?.name ?? actor.actorType,
      });
    }

    const fresh = (await c.env.DB.prepare("SELECT * FROM gizlets WHERE repo = ?").bind(r.key).first<GizletRow>())!;
    await writeAudit(c.env, c.req.raw, actor, {
      action: "gizlet.visibility",
      targetType: "gizlet",
      targetId: r.key,
      before: { visibility: existing.visibility, locked: existing.visibility_locked === 1, reason: existing.visibility_reason },
      after: { visibility: fresh.visibility, locked: fresh.visibility_locked === 1, reason: fresh.visibility_reason, takedown },
      reason,
    });

    return c.json(
      {
        gizlet: gizletSummary(c.env, fresh),
        ...(takedown ? { takedown, repeat_infringer_count: takedown.strikeCount, repeat_infringer: takedown.repeatInfringer } : {}),
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

gizletRoutes.delete(`/api/v1/gizlets/${KEY}`, (c) =>
  withStaff(c, { role: "admin", allowEmptyBody: true }, async (actor) => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    if (!r) return apiError(c, 404, "not_found", "invalid repository key");
    const existing = await c.env.DB.prepare("SELECT repo, name, visibility, version FROM gizlets WHERE repo = ?")
      .bind(r.key)
      .first<Pick<GizletRow, "repo" | "name" | "visibility" | "version">>();
    if (!existing) return apiError(c, 404, "not_found", "gizlet is not indexed");

    const ok = await deleteGizlet(c.env, r.key);
    if (!ok) return apiError(c, 404, "not_found", "gizlet is not indexed");

    await writeAudit(c.env, c.req.raw, actor, {
      action: "gizlet.delete",
      targetType: "gizlet",
      targetId: r.key,
      before: existing,
      after: { deleted: true },
      reason: "Permanent delete from dashboard",
    });

    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }),
);

const setAwesomeHandler = (on: boolean) => (c: Parameters<typeof withStaff>[0]) =>
  withStaff(c, { role: "curator", allowEmptyBody: true }, async (actor) => {
    const r = parseKey(c.req.param("host") ?? "", c.req.param("owner") ?? "", c.req.param("repo") ?? "");
    if (!r) return apiError(c, 404, "not_found", "invalid repository key");
    const existing = await c.env.DB.prepare("SELECT repo, marks, score FROM gizlets WHERE repo = ?")
      .bind(r.key)
      .first<Pick<GizletRow, "repo" | "marks" | "score">>();
    if (!existing) return apiError(c, 404, "not_found", "gizlet is not indexed");

    let note: string | null = null;
    if (on) {
      const body = (await c.req.json().catch(() => null)) as { note?: unknown } | null;
      if (body && typeof body.note === "string") note = body.note.trim().slice(0, 500) || null;
    }

    const result = await markAwesome(c.env, c.executionCtx, r.key, on, note, actorForFame(actor));
    if (!result) return apiError(c, 404, "not_found", "gizlet is not indexed");

    const fresh = (await c.env.DB.prepare("SELECT * FROM gizlets WHERE repo = ?").bind(r.key).first<GizletRow>())!;
    await writeAudit(c.env, c.req.raw, actor, {
      action: on ? "gizlet.awesome.set" : "gizlet.awesome.remove",
      targetType: "gizlet",
      targetId: r.key,
      before: { marks: parseJson<string[]>(existing.marks, []), score: existing.score },
      after: { marks: result.marks, score: result.score },
      reason: note,
    });

    return c.json({ gizlet: gizletSummary(c.env, fresh) }, 200, { "cache-control": "no-store" });
  });

gizletRoutes.put(`/api/v1/gizlets/${KEY}/marks/awesome`, setAwesomeHandler(true));
gizletRoutes.delete(`/api/v1/gizlets/${KEY}/marks/awesome`, setAwesomeHandler(false));

// --- Store Featured Collections (D1 collections & collection_items) ---

async function readFeaturedFromD1(env: Pick<Env, "DB">): Promise<FeaturedCollection[]> {
  const [{ results: cols = [] } = {}, { results: items = [] } = {}] = await env.DB.batch<
    { id: string; title: string; titles: string; layout: string; position: number } | { collection_id: string; repo: string; position: number }
  >([
    env.DB.prepare("SELECT id, title, titles, layout, position FROM collections ORDER BY position, id"),
    env.DB.prepare("SELECT collection_id, repo, position FROM collection_items ORDER BY position, repo"),
  ]);
  const byCol = new Map<string, string[]>();
  for (const row of items as { collection_id: string; repo: string; position: number }[]) {
    const list = byCol.get(row.collection_id) ?? [];
    list.push(row.repo);
    byCol.set(row.collection_id, list);
  }
  return (cols as { id: string; title: string; titles: string; layout: string; position: number }[]).map((col) => ({
    id: col.id,
    title: col.title,
    titles: parseJson<Record<string, string>>(col.titles, {}),
    layout: (col.layout === "hero" || col.layout === "grid" ? col.layout : "row") as "hero" | "row" | "grid",
    repos: byCol.get(col.id) ?? [],
  }));
}

gizletRoutes.get("/api/v1/featured", (c) =>
  withStaff(c, { role: "curator" }, async () => {
    const collections = await readFeaturedFromD1(c.env);
    return c.json({ collections }, 200, { "cache-control": "no-store" });
  }),
);

gizletRoutes.put("/api/v1/featured", (c) =>
  withStaff(c, { role: "curator" }, async (actor) => {
    const body = (await c.req.json().catch(() => null)) as { collections?: unknown } | null;
    if (!body || typeof body !== "object") return apiError(c, 400, "bad_request", "JSON body with collections array required");
    let collections: FeaturedCollection[];
    try {
      collections = validateFeaturedCollections(body.collections);
    } catch (err) {
      return apiError(c, 400, "bad_request", err instanceof Error ? err.message : "invalid collections");
    }

    const before = await readFeaturedFromD1(c.env);
    const stmts: D1PreparedStatement[] = [
      c.env.DB.prepare("DELETE FROM collection_items"),
      c.env.DB.prepare("DELETE FROM collections"),
    ];
    collections.forEach((col, pos) => {
      stmts.push(
        c.env.DB.prepare("INSERT INTO collections (id, title, titles, layout, position) VALUES (?, ?, ?, ?, ?)").bind(
          col.id,
          col.title,
          JSON.stringify(col.titles ?? {}),
          col.layout,
          pos,
        ),
      );
      col.repos.forEach((repo, rPos) => {
        stmts.push(
          c.env.DB.prepare("INSERT INTO collection_items (collection_id, repo, position) VALUES (?, ?, ?)").bind(
            col.id,
            repo,
            rPos,
          ),
        );
      });
    });
    await c.env.DB.batch(stmts);
    const after = await readFeaturedFromD1(c.env);

    await writeAudit(c.env, c.req.raw, actor, {
      action: "featured.update",
      targetType: "featured",
      targetId: "collections",
      before,
      after,
    });

    return c.json({ collections: after }, 200, { "cache-control": "no-store" });
  }),
);
