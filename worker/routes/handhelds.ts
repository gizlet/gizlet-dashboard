import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import { repositoryIdAt } from "../lib/github.ts";
import {
  adoptRepositoryId,
  claimLink,
  LINK_MIN,
  linkProblem,
  normalizeLinkId,
  normalizeLinkRow,
  shortUrl,
  type RawLinkRow,
} from "../lib/links.ts";
import { queryAll, queryExec, queryOne, sqlBinder } from "../lib/pg.ts";
import { isHostedKey, pagePath, parseRepoAddress, refOfKey } from "../lib/repo.ts";

export const handheldRoutes = new Hono<{ Bindings: Env }>();

export interface CatalogHandheld {
  id: string;
  name: string;
  maker: string;
  soc: string;
  screen: string;
  supported: boolean;
  tracked: boolean;
  wiki: string | null;
  space: string | null;
}

const PROGRESS = ["developing", "voting", "unpicked"] as const;
type PortProgress = (typeof PROGRESS)[number];

let catalogCache: { origin: string; at: number; items: CatalogHandheld[] } | null = null;
const CACHE_TTL_MS = 5 * 60 * 1000;

async function fetchHandheldCatalog(env: Pick<Env, "SITE_ORIGIN">): Promise<CatalogHandheld[]> {
  const now = Date.now();
  if (catalogCache && catalogCache.origin === env.SITE_ORIGIN && now - catalogCache.at < CACHE_TTL_MS) {
    return catalogCache.items;
  }
  const res = await fetch(`${env.SITE_ORIGIN.replace(/\/+$/, "")}/api/v1/handhelds/catalog`, {
    headers: { accept: "application/json", "user-agent": "gizlet-dashboard" },
  });
  if (!res.ok) {
    throw new Error(`upstream catalog HTTP ${res.status}`);
  }
  const data = (await res.json()) as { handhelds?: CatalogHandheld[] };
  const items = Array.isArray(data.handhelds) ? data.handhelds : [];
  catalogCache = { origin: env.SITE_ORIGIN, at: now, items };
  return items;
}

function isValidIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

handheldRoutes.get("/api/v1/handhelds", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const q = (c.req.query("q") ?? "").trim().toLowerCase();
    const statusFilter = c.req.query("status");
    const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query("limit") ?? "100", 10) || 100));
    const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);

    let catalog: CatalogHandheld[];
    try {
      catalog = await fetchHandheldCatalog(c.env);
    } catch (err) {
      return apiError(c, 502, "upstream_error", err instanceof Error ? err.message : "could not fetch handheld catalog");
    }

    const [wantsRows, portsRows] = await Promise.all([
      queryAll<{ handheld: string; n: number }>(pool, "SELECT handheld, COUNT(*)::integer AS n FROM wants GROUP BY handheld"),
      queryAll<{ handheld: string; progress: PortProgress; estimated_release_date: string | null }>(
        pool,
        "SELECT handheld, progress, estimated_release_date FROM handheld_ports",
      ),
    ]);
    const wants = new Map(wantsRows.map((r) => [r.handheld, Number(r.n)]));
    const ports = new Map(portsRows.map((r) => [r.handheld, r]));

    let rows = catalog.map((h) => {
      const port = ports.get(h.id);
      const progress: PortProgress | "released" = h.supported ? "released" : (port?.progress ?? (h.tracked ? "voting" : "unpicked"));
      return {
        ...h,
        wants: wants.get(h.id) ?? 0,
        progress,
        estimated_release_date: progress === "developing" ? (port?.estimated_release_date ?? null) : null,
      };
    });

    if (statusFilter && ["released", "developing", "voting", "unpicked"].includes(statusFilter)) {
      rows = rows.filter((r) => r.progress === statusFilter);
    }
    if (q) {
      rows = rows.filter((r) => `${r.id} ${r.name} ${r.maker} ${r.soc}`.toLowerCase().includes(q));
    }

    rows.sort((a, b) => {
      // Developing and tracked voting devices with votes first
      const rank = (p: string) => (p === "developing" ? 0 : p === "voting" ? 1 : p === "released" ? 2 : 3);
      return b.wants - a.wants || rank(a.progress) - rank(b.progress) || a.name.localeCompare(b.name);
    });

    const total = rows.length;
    return c.json(
      {
        handhelds: rows.slice(offset, offset + limit),
        total,
        more: offset + limit < total,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

handheldRoutes.put("/api/v1/handhelds/:id/port", (c) =>
  withStaff(c, { role: "curator" }, async (actor, pool) => {
    const id = c.req.param("id").trim();
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return apiError(c, 400, "bad_request", "JSON body required");

    let catalog: CatalogHandheld[];
    try {
      catalog = await fetchHandheldCatalog(c.env);
    } catch (err) {
      return apiError(c, 502, "upstream_error", err instanceof Error ? err.message : "could not fetch handheld catalog");
    }

    const entry = catalog.find((h) => h.id === id);
    if (!entry) return apiError(c, 404, "not_found", "handheld is not in the catalog");
    if (entry.supported) return apiError(c, 409, "supported", `${entry.name} is supported already`);

    const progress = body.progress;
    if (typeof progress !== "string" || !(PROGRESS as readonly string[]).includes(progress)) {
      return apiError(c, 400, "bad_request", "progress must be developing, voting, or unpicked");
    }

    const rawEta = body.estimated_release_date;
    let eta: string | null | undefined;
    if (rawEta === undefined) {
      eta = undefined;
    } else if (rawEta === null || rawEta === "") {
      eta = null;
    } else if (typeof rawEta === "string") {
      const trimmed = rawEta.trim();
      if (!isValidIsoDate(trimmed)) {
        return apiError(c, 400, "bad_request", "estimated_release_date must be a valid YYYY-MM-DD date");
      }
      eta = trimmed;
    } else {
      return apiError(c, 400, "bad_request", "estimated_release_date must be a string or null");
    }

    if (progress !== "developing" && eta) {
      return apiError(c, 400, "bad_request", "estimated_release_date is only allowed when progress is developing");
    }

    const before = await queryOne<{ progress: PortProgress; estimated_release_date: string | null }>(
      pool,
      "SELECT progress, estimated_release_date FROM handheld_ports WHERE handheld = $1",
      [id],
    );

    const finalEta = progress === "developing" ? (eta === undefined ? (before?.estimated_release_date ?? null) : eta) : null;

    await queryExec(
      pool,
      `INSERT INTO handheld_ports (handheld, progress, estimated_release_date) VALUES ($1, $2, $3)
       ON CONFLICT (handheld) DO UPDATE SET progress = excluded.progress, estimated_release_date = excluded.estimated_release_date`,
      [id, progress, finalEta],
    );

    await writeAudit(c.env, c.req.raw, actor, {
      action: "handheld.port",
      targetType: "handheld",
      targetId: id,
      before: before ?? null,
      after: { progress, estimated_release_date: finalEta },
    });

    return c.json(
      { handheld: id, progress, estimated_release_date: finalEta },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

// --- Short Links (Admin only) ---

handheldRoutes.get("/api/v1/links", (c) =>
  withStaff(c, { role: "admin" }, async (_actor, pool) => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 100);
    const status = c.req.query("status") ?? "all";
    const limit = Math.min(200, Math.max(1, Number.parseInt(c.req.query("limit") ?? "100", 10) || 100));
    const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);
    const nowDate = new Date();

    const where: string[] = [];
    const { params, bind } = sqlBinder();

    if (status === "active") where.push("expires_at IS NULL");
    else if (status === "held") where.push(`expires_at IS NOT NULL AND expires_at > ${bind(nowDate)}`);
    else where.push(`(expires_at IS NULL OR expires_at > ${bind(nowDate)})`);

    if (q) {
      const p = bind(`%${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(`(lower(id) LIKE ${p} ESCAPE '\\' OR lower(repo) LIKE ${p} ESCAPE '\\')`);
    }

    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const results = await queryAll<RawLinkRow>(
      pool,
      `SELECT * FROM links ${filter} ORDER BY (expires_at IS NOT NULL) ASC, created_at DESC LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`,
      params,
    );

    const more = results.length > limit;
    return c.json(
      {
        links: results.slice(0, limit).map((raw) => {
          const l = normalizeLinkRow(raw);
          return {
            id: l.id,
            url: shortUrl(c.env, l.id),
            repo: l.repo,
            repository_id: l.repository_id,
            user_id: l.user_id,
            status: l.expires_at === null ? "active" : "held",
            expires_at: l.expires_at ? new Date(l.expires_at).toISOString() : null,
            created_at: new Date(l.created_at).toISOString(),
          };
        }),
        more,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

handheldRoutes.put("/api/v1/links/:id", (c) =>
  withStaff(c, { role: "admin" }, async (actor, pool) => {
    const id = normalizeLinkId(c.req.param("id"));
    const problem = linkProblem(id, LINK_MIN);
    if (problem) {
      const code = problem === "reserved" ? "reserved" : problem === "too_short" ? "too_short" : "bad_link";
      return apiError(c, 400, code, `invalid short link id (${problem})`, { problem, min_length: LINK_MIN });
    }
    const body = (await c.req.json().catch(() => null)) as { repo?: unknown } | null;
    const ref = typeof body?.repo === "string" ? parseRepoAddress(body.repo) : null;
    if (!ref) return apiError(c, 400, "bad_request", "valid repo address is required");

    let g = await queryOne<{ repo: string; repository_id: number | null }>(
      pool,
      "SELECT repo, repository_id FROM gizlets WHERE repo = $1",
      [ref.key],
    );
    if (!g) return apiError(c, 404, "not_found", "gizlet is not indexed");

    if (g.repository_id == null && !isHostedKey(g.repo)) {
      const parsed = refOfKey(g.repo);
      if (parsed) {
        const ghId = await repositoryIdAt(c.env, parsed);
        if (typeof ghId === "number") {
          g = await adoptRepositoryId(c.env, g, ghId);
        }
      }
    }

    const rawBefore = await queryOne<RawLinkRow>(pool, "SELECT * FROM links WHERE id = $1", [id]);
    const before = rawBefore ? normalizeLinkRow(rawBefore) : null;
    const res = await claimLink(c.env, g, id, actor.userId, true);
    if (!res.ok) return apiError(c, res.code === "not_found" ? 404 : 409, res.code, "could not assign link");

    await writeAudit(c.env, c.req.raw, actor, {
      action: "link.assign",
      targetType: "link",
      targetId: id,
      before: before ? { repo: before.repo, expires_at: before.expires_at } : null,
      after: { repo: g.repo, repository_id: g.repository_id },
    });

    return c.json(
      {
        id,
        url: shortUrl(c.env, id),
        repo: g.repo,
        share_url: `${c.env.SITE_ORIGIN}${pagePath(g.repo)}`,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

handheldRoutes.delete("/api/v1/links/:id", (c) =>
  withStaff(c, { role: "admin", allowEmptyBody: true }, async (actor, pool) => {
    const id = normalizeLinkId(c.req.param("id"));
    const rawBefore = await queryOne<RawLinkRow>(pool, "SELECT * FROM links WHERE id = $1", [id]);
    if (!rawBefore) return apiError(c, 404, "not_found", "no such link");
    const before = normalizeLinkRow(rawBefore);

    const changes = await queryExec(pool, "DELETE FROM links WHERE id = $1", [id]);
    if (!changes) return apiError(c, 404, "not_found", "no such link");

    await writeAudit(c.env, c.req.raw, actor, {
      action: "link.delete",
      targetType: "link",
      targetId: id,
      before: { repo: before.repo, expires_at: before.expires_at },
      after: null,
    });

    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }),
);
