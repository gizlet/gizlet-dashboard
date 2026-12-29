import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import { asJson, isPgCode, queryAll, queryOne } from "../lib/pg.ts";

export const platformRoutes = new Hono<{ Bindings: Env }>();

const PLATFORM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const LANG_KEY_RE = /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{2,8})*$/;

interface PlatformRow {
  id: string;
  name: string;
  names: Record<string, string> | string;
  color: string;
  aliases: string[] | string;
  folder_hints: string[] | string;
  sort_order: number;
  enabled: boolean;
  system: boolean;
  gizlet_count?: number;
  created_at: Date | string;
  updated_at: Date | string;
}

function normalizeStringList(raw: unknown, field: string, maxItems = 32): string[] | { error: string } {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return { error: `${field} must be an array of strings` };
  if (raw.length > maxItems) return { error: `${field} may contain at most ${maxItems} entries` };
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return { error: `${field} entries must be strings` };
    const trimmed = item.trim().toLowerCase();
    if (!trimmed) continue;
    if (trimmed.length > 32) return { error: `${field} entry "${trimmed.slice(0, 20)}..." exceeds 32 chars` };
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function normalizeNames(raw: unknown): Record<string, string> | { error: string } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "names must be an object mapping locale to string" };
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const k = key.trim();
    if (!LANG_KEY_RE.test(k) || k.length > 16) return { error: `invalid locale key "${k}" in names` };
    if (typeof val !== "string") return { error: `names.${k} must be a string` };
    const trimmed = val.trim();
    if (!trimmed) continue;
    if (trimmed.length > 64) return { error: `names.${k} exceeds 64 chars` };
    out[k] = trimmed;
  }
  return out;
}

function formatPlatform(row: PlatformRow) {
  const namesRaw = asJson<Record<string, unknown>>(row.names, {});
  const names: Record<string, string> = {};
  for (const [k, v] of Object.entries(namesRaw)) {
    if (typeof v === "string" && v.trim()) names[k] = v;
  }
  const toArr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    id: row.id,
    name: row.name,
    names,
    color: row.color,
    aliases: toArr(row.aliases),
    folder_hints: toArr(row.folder_hints),
    sort_order: Number(row.sort_order ?? 100),
    enabled: Boolean(row.enabled),
    system: Boolean(row.system),
    gizlet_count: Number(row.gizlet_count ?? 0),
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

async function checkAliasConflicts(
  pool: import("pg").Pool,
  selfId: string,
  aliases: readonly string[],
): Promise<string | null> {
  if (!aliases.length) return null;
  if (aliases.includes(selfId)) return `alias "${selfId}" duplicates platform id`;
  const rows = await queryAll<{ id: string; aliases: string[] }>(
    pool,
    "SELECT id, aliases FROM platforms WHERE id <> $1",
    [selfId],
  );
  const used = new Map<string, string>();
  for (const r of rows) {
    used.set(r.id.toLowerCase(), r.id);
    for (const a of Array.isArray(r.aliases) ? r.aliases : []) {
      used.set(a.toLowerCase(), r.id);
    }
  }
  for (const alias of aliases) {
    const owner = used.get(alias.toLowerCase());
    if (owner) return `alias "${alias}" conflicts with platform "${owner}"`;
  }
  return null;
}

platformRoutes.get("/api/v1/platforms", (c) =>
  withStaff(c, { role: "curator" }, async (_actor, pool) => {
    const rows = await queryAll<PlatformRow>(
      pool,
      `SELECT p.*, COALESCE(c.n, 0)::integer AS gizlet_count
         FROM platforms p
         LEFT JOIN (
           SELECT COALESCE(platform, 'native') AS platform_id, COUNT(*)::integer AS n
             FROM gizlets
            WHERE kind = 'app'
            GROUP BY 1
         ) c ON c.platform_id = p.id
        ORDER BY p.sort_order ASC, p.id ASC`,
    );
    return c.json({ platforms: rows.map(formatPlatform) }, 200, { "cache-control": "no-store" });
  }),
);

platformRoutes.post("/api/v1/platforms", (c) =>
  withStaff(c, { role: "admin" }, async (actor, pool) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return apiError(c, 400, "bad_request", "JSON body required");

    const id = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
    if (!PLATFORM_ID_RE.test(id)) {
      return apiError(c, 400, "bad_request", "id must match ^[a-z0-9][a-z0-9_-]{0,31}$");
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 64) {
      return apiError(c, 400, "bad_request", "name must be 1..64 characters");
    }
    const names = normalizeNames(body.names);
    if ("error" in names) return apiError(c, 400, "bad_request", names.error);

    const colorRaw = typeof body.color === "string" ? body.color.trim().toLowerCase() : "";
    if (!HEX_COLOR_RE.test(colorRaw)) {
      return apiError(c, 400, "bad_request", "color must be a #RRGGBB hex code");
    }
    const aliases = normalizeStringList(body.aliases, "aliases");
    if (!Array.isArray(aliases)) return apiError(c, 400, "bad_request", aliases.error);

    const folderHints = normalizeStringList(body.folder_hints, "folder_hints");
    if (!Array.isArray(folderHints)) return apiError(c, 400, "bad_request", folderHints.error);

    const sortOrder = body.sort_order === undefined ? 500 : Number(body.sort_order);
    if (!Number.isInteger(sortOrder) || sortOrder < -1000 || sortOrder > 100_000) {
      return apiError(c, 400, "bad_request", "sort_order must be an integer between -1000 and 100000");
    }
    const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return apiError(c, 400, "bad_request", "enabled must be a boolean");
    }

    const aliasConflict = await checkAliasConflicts(pool, id, aliases);
    if (aliasConflict) return apiError(c, 409, "conflict", aliasConflict);

    // Also ensure the new platform's own id doesn't collide with another platform's alias.
    const selfConflict = await checkAliasConflicts(pool, "__new__", [id]);
    if (selfConflict) return apiError(c, 409, "conflict", `platform id "${id}" is already in use`);

    let created: PlatformRow;
    try {
      created = (await queryOne<PlatformRow>(
        pool,
        `INSERT INTO platforms (id, name, names, color, aliases, folder_hints, sort_order, enabled, system)
         VALUES ($1, $2, $3::jsonb, $4, $5::text[], $6::text[], $7, $8, false)
         RETURNING *`,
        [id, name, JSON.stringify(names), colorRaw, aliases, folderHints, sortOrder, enabled],
      ))!;
    } catch (err) {
      if (isPgCode(err, "23505")) {
        return apiError(c, 409, "conflict", `platform "${id}" already exists`);
      }
      throw err;
    }

    const formatted = formatPlatform({ ...created, gizlet_count: 0 });
    await writeAudit(c.env, c.req.raw, actor, {
      action: "platform.create",
      targetType: "platform",
      targetId: id,
      after: formatted,
    });

    return c.json({ platform: formatted }, 201, { "cache-control": "no-store" });
  }),
);

platformRoutes.patch("/api/v1/platforms/:id", (c) =>
  withStaff(c, { role: "admin" }, async (actor, pool) => {
    const id = c.req.param("id").trim().toLowerCase();
    const existing = await queryOne<PlatformRow>(pool, "SELECT * FROM platforms WHERE id = $1", [id]);
    if (!existing) return apiError(c, 404, "not_found", `platform "${id}" not found`);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return apiError(c, 400, "bad_request", "JSON body required");

    let name = existing.name;
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 64) {
        return apiError(c, 400, "bad_request", "name must be 1..64 characters");
      }
      name = body.name.trim();
    }

    let names = asJson<Record<string, string>>(existing.names, {});
    if (body.names !== undefined) {
      const parsed = normalizeNames(body.names);
      if ("error" in parsed) return apiError(c, 400, "bad_request", parsed.error);
      names = parsed;
    }

    let color = existing.color;
    if (body.color !== undefined) {
      const colorRaw = typeof body.color === "string" ? body.color.trim().toLowerCase() : "";
      if (!HEX_COLOR_RE.test(colorRaw)) {
        return apiError(c, 400, "bad_request", "color must be a #RRGGBB hex code");
      }
      color = colorRaw;
    }

    let aliases = Array.isArray(existing.aliases) ? existing.aliases : [];
    if (body.aliases !== undefined) {
      const parsed = normalizeStringList(body.aliases, "aliases");
      if (!Array.isArray(parsed)) return apiError(c, 400, "bad_request", parsed.error);
      const conflict = await checkAliasConflicts(pool, id, parsed);
      if (conflict) return apiError(c, 409, "conflict", conflict);
      aliases = parsed;
    }

    let folderHints = Array.isArray(existing.folder_hints) ? existing.folder_hints : [];
    if (body.folder_hints !== undefined) {
      const parsed = normalizeStringList(body.folder_hints, "folder_hints");
      if (!Array.isArray(parsed)) return apiError(c, 400, "bad_request", parsed.error);
      folderHints = parsed;
    }

    let sortOrder = Number(existing.sort_order ?? 100);
    if (body.sort_order !== undefined) {
      const n = Number(body.sort_order);
      if (!Number.isInteger(n) || n < -1000 || n > 100_000) {
        return apiError(c, 400, "bad_request", "sort_order must be an integer between -1000 and 100000");
      }
      sortOrder = n;
    }

    let enabled = Boolean(existing.enabled);
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") {
        return apiError(c, 400, "bad_request", "enabled must be a boolean");
      }
      if (existing.system && !body.enabled) {
        return apiError(c, 400, "bad_request", "system platforms cannot be disabled");
      }
      enabled = body.enabled;
    }

    const updated = (await queryOne<PlatformRow>(
      pool,
      `UPDATE platforms
          SET name = $2,
              names = $3::jsonb,
              color = $4,
              aliases = $5::text[],
              folder_hints = $6::text[],
              sort_order = $7,
              enabled = $8,
              updated_at = now()
        WHERE id = $1
        RETURNING *`,
      [id, name, JSON.stringify(names), color, aliases, folderHints, sortOrder, enabled],
    ))!;

    const countRow = await queryOne<{ n: number }>(
      pool,
      "SELECT COUNT(*)::integer AS n FROM gizlets WHERE kind = 'app' AND COALESCE(platform, 'native') = $1",
      [id],
    );
    const before = formatPlatform(existing);
    const after = formatPlatform({ ...updated, gizlet_count: Number(countRow?.n ?? 0) });

    await writeAudit(c.env, c.req.raw, actor, {
      action: "platform.update",
      targetType: "platform",
      targetId: id,
      before,
      after,
    });

    return c.json({ platform: after }, 200, { "cache-control": "no-store" });
  }),
);
