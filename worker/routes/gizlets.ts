import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import {
  normalizeStrike,
  normalizeTakedown,
  ownerKeyForGizlet,
  parseTakedownOptions,
  recordTakedown,
  type TakedownKind,
} from "../lib/dmca.ts";
import { queryAll, queryOne, sqlBinder } from "../lib/pg.ts";
import { hostedRef, isHostedKey, repoRef } from "../lib/repo.ts";
import {
  canonicalCategory,
  canonicalSubcategories,
  isCategoryFilter,
  isGizletShelf,
  isStoreShelf,
  parseSlugFilter,
  platformConditionSql,
  shelfCaseSql,
  shelfConditionSql,
  shelfOf,
  STORE_SHELVES,
  stringArray,
  subcategoryConditionSql,
  type StoreShelf,
} from "../lib/catalog.ts";
import {
  deleteGizlet,
  dlUrl,
  isBlocked,
  parseJson,
  setGizletAwesome,
  setGizletHero,
  setVisibility,
  VISIBILITIES,
  type GizletRow,
  type PackageRow,
  type ReleaseRow,
  type Visibility,
} from "../lib/registry.ts";

export const gizletRoutes = new Hono<{ Bindings: Env }>();

const KEY = ":host{github\\.com|gizlet\\.io}/:owner/:repo";
const MAX_APP_PACKAGE_LIMIT_MIB = 65_536;
const MIB = 1024 * 1024;

function parseKey(host: string, owner: string, repo: string) {
  return host === "gizlet.io" ? hostedRef(owner, repo) : repoRef(owner, repo);
}

function actorForFame(actor: {
  user: { id: string; name: string; image: string | null; githubLogin: string | null; handle: string | null } | null;
}) {
  if (!actor.user) return null;
  return {
    id: actor.user.id,
    name: actor.user.name,
    image: actor.user.image,
    github: actor.user.githubLogin,
    handle: actor.user.handle,
  };
}

function gizletSummary(env: Env, g: GizletRow & { release_warnings?: unknown }) {
  const marks = parseJson<string[]>(g.marks, []);
  const tags = stringArray(g.tags);
  const category = canonicalCategory(g.kind, g.category, tags);
  const shelf = shelfOf({ kind: g.kind, category: g.category, tags });
  const subcategories = canonicalSubcategories({ kind: g.kind, category: g.category, tags });
  const permissions = stringArray(g.permissions);
  return {
    repo: g.repo,
    owner: g.owner,
    name_repo: g.name_repo,
    app_id: g.app_id,
    name: g.name,
    names: parseJson<Record<string, string>>(g.names, {}),
    description: g.description,
    kind: g.kind,
    category,
    shelf,
    subcategories,
    tags,
    permissions,
    platform: g.platform,
    source: isHostedKey(g.repo) ? "hosted" : "github",
    version: g.version,
    latest_tag: g.latest_tag,
    stable_tag: g.stable_tag,
    icon_url: !isBlocked(g.visibility) && g.icon && g.latest_tag ? dlUrl(env, g.repo, g.latest_tag, g.icon) : null,
    cover_url: !isBlocked(g.visibility) && g.cover && g.latest_tag ? dlUrl(env, g.repo, g.latest_tag, g.cover) : null,
    private: Boolean(g.private),
    app_package_limit_mib:
      g.app_package_limit_bytes == null ? null : Math.round(Number(g.app_package_limit_bytes) / MIB),
    visibility: g.visibility,
    locked: Boolean(g.visibility_locked),
    reason: g.visibility_reason,
    publish: Boolean(g.publish),
    awesome: Boolean(g.awesome),
    hero: Boolean(g.hero),
    requires_local_assets: Boolean(g.requires_local_assets),
    marks,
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
  withStaff(c, { role: "curator" }, async (actor, pool) => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 100);
    const visibility = c.req.query("visibility");
    const kind = c.req.query("kind");
    const shelfRaw = c.req.query("shelf")?.trim().toLowerCase() ?? "";
    const categoryRaw = c.req.query("category")?.trim().toLowerCase() ?? "";
    const subcategory = parseSlugFilter(c.req.query("subcategory"));
    const platform = parseSlugFilter(c.req.query("platform"));
    const source = c.req.query("source");
    const warnings = c.req.query("warnings");
    const publish = c.req.query("publish");
    const awesome = c.req.query("awesome");
    const hero = c.req.query("hero");
    const requiresLocalAssets = c.req.query("requires_local_assets");
    const sort = c.req.query("sort") ?? "updated";
    const limit = Math.min(100, Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50));
    const offset = Math.min(100_000, Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0));

    if (visibility && !(VISIBILITIES as readonly string[]).includes(visibility)) {
      return apiError(c, 400, "bad_request", "invalid visibility filter");
    }
    if (shelfRaw && !isGizletShelf(shelfRaw)) {
      return apiError(c, 400, "bad_request", "invalid shelf filter");
    }
    if (categoryRaw && !isCategoryFilter(categoryRaw)) {
      return apiError(c, 400, "bad_request", "invalid category filter");
    }
    if (subcategory === "invalid") {
      return apiError(c, 400, "bad_request", "invalid subcategory filter");
    }
    if (platform === "invalid") {
      return apiError(c, 400, "bad_request", "invalid platform filter");
    }

    const where: string[] = [];
    const { params, bind } = sqlBinder();

    if (q) {
      const p = bind(`%${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(
        `(lower(g.repo) LIKE ${p} ESCAPE '\\' OR lower(g.name) LIKE ${p} ESCAPE '\\' OR lower(g.owner) LIKE ${p} ESCAPE '\\' OR lower(g.app_id) LIKE ${p} ESCAPE '\\' OR EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(g.names) = 'object' THEN g.names ELSE '{}'::jsonb END) AS n(k, v) WHERE jsonb_typeof(n.v) = 'string' AND lower(n.v #>> '{}') LIKE ${p} ESCAPE '\\'))`,
      );
    }
    if (visibility) where.push(`g.visibility = ${bind(visibility)}`);
    if (kind) where.push(`g.kind = ${bind(kind)}`);
    if (shelfRaw && isGizletShelf(shelfRaw)) {
      where.push(shelfConditionSql(shelfRaw, bind, "g"));
    }
    if (categoryRaw && isCategoryFilter(categoryRaw)) {
      where.push(shelfConditionSql(categoryRaw, bind, "g"));
    }
    if (subcategory) {
      where.push(subcategoryConditionSql(subcategory, bind, "g"));
    }
    if (platform) {
      const includeExclusiveShelves =
        shelfRaw === "installer" ||
        shelfRaw === "launcher" ||
        categoryRaw === "installer" ||
        categoryRaw === "launcher" ||
        subcategory === "installer" ||
        subcategory === "installers" ||
        subcategory === "launcher" ||
        subcategory === "launchers" ||
        subcategory === "home-screen";
      where.push(platformConditionSql(platform, bind, "g", { includeExclusiveShelves }));
    }
    if (source === "hosted") where.push(`g.repo LIKE 'gizlet.io/%'`);
    else if (source === "github") where.push(`g.repo LIKE 'github.com/%'`);
    if (publish === "0") where.push(`NOT g.publish`);
    else if (publish === "1") where.push(`g.publish`);
    if (awesome === "0") where.push(`NOT g.awesome`);
    else if (awesome === "1") where.push(`g.awesome`);
    if (hero === "0") where.push(`NOT g.hero`);
    else if (hero === "1") where.push(`g.hero`);
    if (requiresLocalAssets === "0") where.push(`NOT g.requires_local_assets`);
    else if (requiresLocalAssets === "1") where.push(`g.requires_local_assets`);
    if (warnings === "1") where.push(`coalesce(r.warnings, '[]'::jsonb) <> '[]'::jsonb`);
    else if (warnings === "0") where.push(`coalesce(r.warnings, '[]'::jsonb) = '[]'::jsonb`);

    const orderMap: Record<string, string> = {
      updated: "g.updated_at DESC, g.repo ASC",
      flame: "g.flame DESC, g.updated_at DESC",
      downloads: "g.downloads DESC, g.updated_at DESC",
      score: "g.score DESC, g.updated_at DESC",
      name: "lower(g.name) ASC, g.repo ASC",
    };
    const orderBy = orderMap[sort] ?? orderMap.updated;
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const results = await queryAll<GizletRow & { release_warnings: unknown }>(
      pool,
      `SELECT g.*, r.warnings AS release_warnings
         FROM gizlets g
         LEFT JOIN releases r ON r.repo = g.repo AND r.tag = g.latest_tag
        ${filter}
        ORDER BY ${orderBy}
        LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`,
      params,
    );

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
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    if (!r) return apiError(c, 404, "not_found", "invalid repository key");
    const g = await queryOne<GizletRow>(pool, "SELECT * FROM gizlets WHERE repo = $1", [r.key]);
    if (!g) return apiError(c, 404, "not_found", "gizlet is not indexed");

    const ownerKey = await ownerKeyForGizlet(c.env, g, pool);
    const [releases, packages, rawTakedowns, rawStrike, notes] = await Promise.all([
      queryAll<ReleaseRow>(pool, "SELECT * FROM releases WHERE repo = $1 ORDER BY published_at DESC LIMIT 30", [r.key]),
      queryAll<PackageRow>(pool, "SELECT * FROM packages WHERE repo = $1 ORDER BY tag DESC, tier, target", [r.key]),
      queryAll<{
        id: number;
        repo: string;
        owner_key: string;
        kind: TakedownKind;
        visibility: string;
        claimant: string | null;
        reference: string | null;
        reason: string | null;
        actor: string | null;
        created_at: Date | string;
        reversed_at: Date | string | null;
        reversed_reason: string | null;
      }>(pool, "SELECT * FROM takedowns WHERE repo = $1 ORDER BY created_at DESC LIMIT 20", [r.key]),
      queryOne<{
        owner_key: string;
        strike_count: number;
        last_takedown_at: Date | string;
        blocked_at: Date | string | null;
      }>(pool, "SELECT * FROM infringer_strikes WHERE owner_key = $1", [ownerKey]),
      queryAll<{
        id: number;
        target_type: string;
        target_id: string;
        author_user_id: string;
        author_name: string;
        body: string;
        created_at: Date | string;
      }>(
        pool,
        "SELECT id, target_type, target_id, author_user_id, author_name, body, created_at FROM dashboard.operator_notes WHERE target_type = 'gizlet' AND target_id = $1 ORDER BY created_at DESC LIMIT 50",
        [r.key],
      ),
    ]);

    const latestRel = releases.find((rel) => rel.tag === g.latest_tag);
    const strikeRow = rawStrike ? normalizeStrike(rawStrike) : null;
    return c.json(
      {
        gizlet: gizletSummary(c.env, { ...g, release_warnings: latestRel?.warnings ?? null }),
        owner_key: ownerKey,
        strikes: strikeRow ?? { owner_key: ownerKey, strike_count: 0, last_takedown_at: null, blocked_at: null },
        releases: releases.map((rel) => ({
          repo: rel.repo,
          tag: rel.tag,
          version: rel.version,
          status: rel.status,
          source: rel.source ?? "github",
          revision: rel.revision,
          error: rel.error,
          warnings: parseJson<string[]>(rel.warnings, []),
          mirrored: Boolean(rel.mirrored),
          scan: rel.scan ? { result: rel.scan, ...parseJson<Record<string, unknown>>(rel.scan_report, {}) } : null,
          published_at: new Date(rel.published_at).toISOString(),
          updated_at: new Date(rel.updated_at).toISOString(),
          packages: packages
            .filter((p) => p.tag === rel.tag && p.revision === rel.revision)
            .map((p) => ({ file: p.file, target: p.target, tier: p.tier, size: p.size, sha256: p.sha256 })),
        })),
        takedowns: rawTakedowns.map((raw) => {
          const t = normalizeTakedown(raw);
          return {
            ...t,
            created_at: new Date(t.created_at).toISOString(),
            reversed_at: t.reversed_at ? new Date(t.reversed_at).toISOString() : null,
          };
        }),
        notes: notes.map((n) => ({
          ...n,
          created_at: new Date(n.created_at).toISOString(),
        })),
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

gizletRoutes.put(`/api/v1/gizlets/${KEY}/app-package-limit`, (c) =>
  withStaff(c, { role: "admin" }, async (actor, pool) => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    if (!r) return apiError(c, 404, "not_found", "invalid repository key");

    const body = (await c.req.json().catch(() => null)) as { limit_mib?: unknown } | null;
    if (!body || typeof body !== "object" || !("limit_mib" in body)) {
      return apiError(c, 400, "bad_request", "limit_mib must be an integer between 1 and 65536, or null");
    }
    const raw = body.limit_mib;
    let limitMib: number | null;
    if (raw === null) {
      limitMib = null;
    } else if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1 && raw <= MAX_APP_PACKAGE_LIMIT_MIB) {
      limitMib = raw;
    } else {
      return apiError(
        c,
        400,
        "bad_request",
        `limit_mib must be an integer between 1 and ${MAX_APP_PACKAGE_LIMIT_MIB}, or null`,
      );
    }

    const existing = await queryOne<Pick<GizletRow, "repo" | "kind" | "app_package_limit_bytes">>(
      pool,
      "SELECT repo, kind, app_package_limit_bytes FROM gizlets WHERE repo = $1",
      [r.key],
    );
    if (!existing) return apiError(c, 404, "not_found", "gizlet is not indexed");
    if (existing.kind !== "app") {
      return apiError(c, 400, "bad_request", "only app gizlets have an app package limit");
    }

    const prevMib =
      existing.app_package_limit_bytes == null ? null : Math.round(Number(existing.app_package_limit_bytes) / MIB);
    const limitBytes = limitMib === null ? null : limitMib * MIB;
    await pool.query("UPDATE gizlets SET app_package_limit_bytes = $1 WHERE repo = $2", [limitBytes, r.key]);

    await writeAudit(c.env, c.req.raw, actor, {
      action: "gizlet.app_package_limit",
      targetType: "gizlet",
      targetId: r.key,
      before: { app_package_limit_mib: prevMib },
      after: { app_package_limit_mib: limitMib },
    });

    return c.json({ repo: r.key, app_package_limit_mib: limitMib }, 200, { "cache-control": "no-store" });
  }),
);

gizletRoutes.post(`/api/v1/gizlets/${KEY}/visibility`, (c) =>
  withStaff(c, { role: "curator" }, async (actor, pool) => {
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
    const existing = await queryOne<GizletRow>(pool, "SELECT * FROM gizlets WHERE repo = $1", [r.key]);
    if (!existing) return apiError(c, 404, "not_found", "gizlet is not indexed");
    if (existing.visibility === "blocked" && !isAdmin) {
      return apiError(c, 403, "admin_only", "only admins can unblock a blocked gizlet");
    }
    if (!isAdmin && (v === "published" || v === "listed" || v === "auto")) {
      const activeTakedown = await queryOne<{ hit: number }>(
        pool,
        "SELECT 1 AS hit FROM takedowns WHERE repo = $1 AND reversed_at IS NULL LIMIT 1",
        [r.key],
      );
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
        queryOne<{ visibility: string }>(pool, "SELECT visibility FROM gizlets WHERE repo = $1", [r.key]),
        queryOne<{ hit: number }>(pool, "SELECT 1 AS hit FROM takedowns WHERE repo = $1 AND reversed_at IS NULL LIMIT 1", [r.key]),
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

    const fresh = (await queryOne<GizletRow>(pool, "SELECT * FROM gizlets WHERE repo = $1", [r.key]))!;
    await writeAudit(c.env, c.req.raw, actor, {
      action: "gizlet.visibility",
      targetType: "gizlet",
      targetId: r.key,
      before: { visibility: existing.visibility, locked: Boolean(existing.visibility_locked), reason: existing.visibility_reason },
      after: { visibility: fresh.visibility, locked: Boolean(fresh.visibility_locked), reason: fresh.visibility_reason, takedown },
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

const setAwesomeHandler = (awesome: boolean) => (c: Parameters<typeof withStaff>[0]) =>
  withStaff(c, { role: "curator", allowEmptyBody: true }, async (actor) => {
    const r = parseKey(c.req.param("host") ?? "", c.req.param("owner") ?? "", c.req.param("repo") ?? "");
    if (!r) return apiError(c, 404, "not_found", "invalid repository key");

    const result = await setGizletAwesome(c.env, r.key, awesome);
    if (result.status === "not_found") return apiError(c, 404, "not_found", "gizlet is not indexed");
    if (result.status === "runtime") {
      return apiError(c, 400, "bad_request", "runtime gizlets cannot be marked awesome");
    }
    if (result.status === "requires_local_assets") {
      return apiError(c, 400, "bad_request", "gizlets requiring local assets cannot be marked awesome");
    }

    await writeAudit(c.env, c.req.raw, actor, {
      action: awesome ? "gizlet.awesome.set" : "gizlet.awesome.clear",
      targetType: "gizlet",
      targetId: r.key,
      before: { awesome: result.before },
      after: { awesome },
    });

    return c.json({ gizlet: gizletSummary(c.env, result.gizlet) }, 200, { "cache-control": "no-store" });
  });

gizletRoutes.put(`/api/v1/gizlets/${KEY}/awesome`, setAwesomeHandler(true));
gizletRoutes.delete(`/api/v1/gizlets/${KEY}/awesome`, setAwesomeHandler(false));

const setHeroHandler = (hero: boolean) => (c: Parameters<typeof withStaff>[0]) =>
  withStaff(c, { role: "curator", allowEmptyBody: true }, async (actor) => {
    const r = parseKey(c.req.param("host") ?? "", c.req.param("owner") ?? "", c.req.param("repo") ?? "");
    if (!r) return apiError(c, 404, "not_found", "invalid repository key");

    const result = await setGizletHero(c.env, r.key, hero);
    if (result.status === "not_found") return apiError(c, 404, "not_found", "gizlet is not indexed");
    if (result.status === "runtime") {
      return apiError(c, 400, "bad_request", "runtime gizlets cannot be marked hero");
    }
    if (result.status === "requires_local_assets") {
      return apiError(c, 400, "bad_request", "gizlets requiring local assets cannot be marked hero");
    }

    await writeAudit(c.env, c.req.raw, actor, {
      action: hero ? "gizlet.hero.set" : "gizlet.hero.clear",
      targetType: "gizlet",
      targetId: r.key,
      before: { hero: result.before },
      after: { hero },
    });

    return c.json({ gizlet: gizletSummary(c.env, result.gizlet) }, 200, { "cache-control": "no-store" });
  });

gizletRoutes.put(`/api/v1/gizlets/${KEY}/hero`, setHeroHandler(true));
gizletRoutes.delete(`/api/v1/gizlets/${KEY}/hero`, setHeroHandler(false));

gizletRoutes.delete(`/api/v1/gizlets/${KEY}`, (c) =>
  withStaff(c, { role: "admin", allowEmptyBody: true }, async (actor, pool) => {
    const r = parseKey(c.req.param("host"), c.req.param("owner"), c.req.param("repo"));
    if (!r) return apiError(c, 404, "not_found", "invalid repository key");
    const existing = await queryOne<Pick<GizletRow, "repo" | "name" | "visibility" | "version">>(
      pool,
      "SELECT repo, name, visibility, version FROM gizlets WHERE repo = $1",
      [r.key],
    );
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

// --- Store Featured (Listed gizlets in unified default ranking + curated awesome/hero lists) ---

gizletRoutes.get("/api/v1/featured", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const shelfRaw = c.req.query("shelf")?.trim().toLowerCase() ?? "";
    if (shelfRaw && !isStoreShelf(shelfRaw)) {
      return apiError(c, 400, "bad_request", "invalid shelf filter");
    }
    const shelf: StoreShelf | null = shelfRaw && isStoreShelf(shelfRaw) ? shelfRaw : null;
    const now = new Date();

    const rankBinder = sqlBinder([now]);
    const rankShelfClause = shelf ? ` AND ${shelfConditionSql(shelf, rankBinder.bind, "g")}` : "";

    const awesomeBinder = sqlBinder([now]);
    const awesomeShelfClause = shelf ? ` AND ${shelfConditionSql(shelf, awesomeBinder.bind, "g")}` : "";

    const heroBinder = sqlBinder([now]);
    const heroShelfClause = shelf ? ` AND ${shelfConditionSql(shelf, heroBinder.bind, "g")}` : "";

    const countBinder = sqlBinder();
    const shelfExpr = shelfCaseSql("g", countBinder.bind);

    const [rows, awesomeRows, heroRows, shelfCountRows] = await Promise.all([
      queryAll<GizletRow & { live_rank_score: number }>(
        pool,
        `SELECT g.*, gizlet_rank_score(g.flame, g.created_at, g.updated_at, $1::timestamptz) AS live_rank_score
           FROM gizlets g
          WHERE g.visibility = 'listed'
            AND g.publish
            AND g.kind <> 'runtime'
            AND NOT g.requires_local_assets
            AND EXISTS (SELECT 1 FROM releases lr WHERE lr.repo = g.repo AND lr.tag = g.latest_tag AND lr.status = 'ready')${rankShelfClause}
          ORDER BY live_rank_score DESC, g.flame DESC, g.updated_at DESC, g.repo ASC
          LIMIT 60`,
        rankBinder.params,
      ),
      queryAll<GizletRow & { live_rank_score: number }>(
        pool,
        `SELECT g.*, gizlet_rank_score(g.flame, g.created_at, g.updated_at, $1::timestamptz) AS live_rank_score
           FROM gizlets g
          WHERE g.awesome
            AND g.kind <> 'runtime'
            AND NOT g.requires_local_assets${awesomeShelfClause}
          ORDER BY g.flame DESC, g.updated_at DESC, g.repo ASC
          LIMIT 200`,
        awesomeBinder.params,
      ),
      queryAll<GizletRow & { live_rank_score: number }>(
        pool,
        `SELECT g.*, gizlet_rank_score(g.flame, g.created_at, g.updated_at, $1::timestamptz) AS live_rank_score
           FROM gizlets g
          WHERE g.hero
            AND g.kind <> 'runtime'
            AND NOT g.requires_local_assets${heroShelfClause}
          ORDER BY g.flame DESC, g.updated_at DESC, g.repo ASC`,
        heroBinder.params,
      ),
      queryAll<{ shelf: string; awesome_count: number; listed_count: number }>(
        pool,
        `SELECT ${shelfExpr} AS shelf,
                count(*) FILTER (WHERE g.awesome)::integer AS awesome_count,
                count(*) FILTER (
                  WHERE g.visibility = 'listed'
                    AND g.publish
                    AND EXISTS (SELECT 1 FROM releases lr WHERE lr.repo = g.repo AND lr.tag = g.latest_tag AND lr.status = 'ready')
                )::integer AS listed_count
           FROM gizlets g
          WHERE g.kind <> 'runtime'
            AND NOT g.requires_local_assets
          GROUP BY 1`,
        countBinder.params,
      ),
    ]);

    const awesomeByShelf = Object.fromEntries(STORE_SHELVES.map((s) => [s, 0])) as Record<StoreShelf, number>;
    const listedByShelf = Object.fromEntries(STORE_SHELVES.map((s) => [s, 0])) as Record<StoreShelf, number>;
    for (const row of shelfCountRows) {
      if (isStoreShelf(row.shelf)) {
        awesomeByShelf[row.shelf] = Number(row.awesome_count ?? 0);
        listedByShelf[row.shelf] = Number(row.listed_count ?? 0);
      }
    }

    const toItem = (g: GizletRow & { live_rank_score: number }) => ({
      ...gizletSummary(c.env, g),
      created_at: new Date(g.created_at).toISOString(),
      rank_score: Math.round(Number(g.live_rank_score ?? 0) * 100) / 100,
    });

    return c.json(
      {
        mode: "default",
        shelf,
        gizlets: rows.map(toItem),
        awesome: awesomeRows.map(toItem),
        hero: heroRows.map(toItem),
        awesome_by_shelf: awesomeByShelf,
        listed_by_shelf: listedByShelf,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);
