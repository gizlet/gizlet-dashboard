import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import {
  DMCA_EMAIL,
  listTakedowns,
  optMeta,
  recordTakedown,
  reverseTakedownById,
  TAKEDOWN_KINDS,
  type TakedownKind,
} from "../lib/dmca.ts";
import { logEvent } from "../lib/fame.ts";
import { parseRepoAddress } from "../lib/repo.ts";
import { parseJson, setVisibility, type GizletRow } from "../lib/registry.ts";

export const moderationRoutes = new Hono<{ Bindings: Env }>();

interface CommentRow {
  id: number;
  repo: string;
  parent_id: number | null;
  user_id: string;
  author_name: string;
  author_image: string | null;
  author_github: string | null;
  developer: number;
  body: string;
  created_at: number;
  deleted_at: number | null;
}

moderationRoutes.get("/api/v1/dmca", (c) =>
  withStaff(c, { role: "curator" }, async () => {
    const repo = c.req.query("repo")?.trim() || undefined;
    const ownerKey = c.req.query("owner")?.trim() || undefined;
    const activeOnly = c.req.query("active") === "1";
    const { takedowns, strikes } = await listTakedowns(c.env, { repo, ownerKey, activeOnly });
    return c.json(
      {
        contact_email: DMCA_EMAIL,
        takedowns: takedowns.map((t) => ({
          ...t,
          created_at: new Date(t.created_at).toISOString(),
          reversed_at: t.reversed_at ? new Date(t.reversed_at).toISOString() : null,
        })),
        strikes: strikes.map((s) => ({
          ...s,
          last_takedown_at: new Date(s.last_takedown_at).toISOString(),
          blocked_at: s.blocked_at ? new Date(s.blocked_at).toISOString() : null,
        })),
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

moderationRoutes.post("/api/v1/dmca/takedowns", (c) =>
  withStaff(c, { role: "curator" }, async (actor) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return apiError(c, 400, "bad_request", "JSON body required");

    const ref = typeof body.repo === "string" ? parseRepoAddress(body.repo) : null;
    if (!ref) return apiError(c, 400, "bad_request", "valid repo is required");

    const vis = typeof body.visibility === "string" ? body.visibility.trim().toLowerCase() : "unpublished";
    if (vis !== "unpublished" && vis !== "blocked") {
      return apiError(c, 400, "bad_request", "visibility must be unpublished or blocked");
    }
    const isAdmin = actor.roles.includes("admin");
    if (vis === "blocked" && !isAdmin) {
      return apiError(c, 403, "admin_only", "only admins can block a gizlet");
    }

    const rawKind = typeof body.kind === "string" ? body.kind.trim().toLowerCase() : "dmca";
    if (!(TAKEDOWN_KINDS as readonly string[]).includes(rawKind)) {
      return apiError(c, 400, "bad_request", `kind must be one of: ${TAKEDOWN_KINDS.join(", ")}`);
    }
    const kind = rawKind as TakedownKind;
    const claimant = optMeta(body.claimant, 200);
    const reference = optMeta(body.reference, 120);
    const reason = optMeta(body.reason, 500) ?? (kind === "dmca" ? "DMCA copyright takedown notice" : "Policy takedown");

    const existing = await c.env.DB.prepare("SELECT * FROM gizlets WHERE repo = ?").bind(ref.key).first<GizletRow>();
    if (!existing) return apiError(c, 404, "not_found", "gizlet is not indexed");
    if (existing.visibility === "blocked" && !isAdmin) {
      return apiError(c, 403, "admin_only", "only admins can modify a blocked gizlet");
    }

    const ok = await setVisibility(c.env, ref.key, vis, reason, {
      keepBlocked: !isAdmin,
      actor: actor.user
        ? { id: actor.user.id, name: actor.user.name, image: actor.user.image, github: actor.user.githubLogin, handle: actor.user.handle }
        : null,
    });
    if (!ok) return apiError(c, 404, "not_found", "gizlet is not indexed");

    const td = await recordTakedown(c.env, existing, {
      kind,
      visibility: vis,
      claimant,
      reference,
      reason,
      actor: actor.user?.handle ?? actor.user?.name ?? actor.actorType,
    });

    await writeAudit(c.env, c.req.raw, actor, {
      action: "dmca.takedown",
      targetType: "takedown",
      targetId: String(td.id),
      before: { repo: ref.key, visibility: existing.visibility },
      after: { repo: ref.key, visibility: vis, kind, claimant, reference, strikes: td.strikeCount, repeat_infringer: td.repeatInfringer },
      reason,
    });

    return c.json(
      {
        id: td.id,
        repo: ref.key,
        visibility: vis,
        visibility_reason: reason,
        contact_email: DMCA_EMAIL,
        takedown: td,
        repeat_infringer_count: td.strikeCount,
        repeat_infringer: td.repeatInfringer,
      },
      201,
      { "cache-control": "no-store" },
    );
  }),
);

moderationRoutes.post("/api/v1/dmca/takedowns/:id{[0-9]{1,15}}/reverse", (c) =>
  withStaff(c, { role: "admin", allowEmptyBody: true }, async (actor) => {
    const id = Number(c.req.param("id"));
    const body = (await c.req.json().catch(() => null)) as { reason?: unknown; restore?: unknown } | null;
    const reason = optMeta(body?.reason, 500) ?? "Counter-notice reversal";
    const restore = body?.restore !== false;

    const reversed = await reverseTakedownById(c.env, id, reason);
    if (!reversed) return apiError(c, 404, "not_found", "no active takedown with this id");

    let restoredVisibility: string | null = null;
    if (restore && reversed.remainingActive === 0) {
      const changed = await setVisibility(c.env, reversed.takedown.repo, "published", `Restored: ${reason}`);
      if (changed) restoredVisibility = "published";
    }

    await writeAudit(c.env, c.req.raw, actor, {
      action: "dmca.reverse",
      targetType: "takedown",
      targetId: String(id),
      before: { repo: reversed.takedown.repo, active: true },
      after: {
        repo: reversed.takedown.repo,
        active: false,
        strike_count: reversed.strikeCount,
        repeat_infringer: reversed.repeatInfringer,
        restored_visibility: restoredVisibility,
      },
      reason,
    });

    return c.json(
      {
        takedown: {
          ...reversed.takedown,
          created_at: new Date(reversed.takedown.created_at).toISOString(),
          reversed_at: reversed.takedown.reversed_at ? new Date(reversed.takedown.reversed_at).toISOString() : null,
        },
        strike_count: reversed.strikeCount,
        repeat_infringer: reversed.repeatInfringer,
        restored_visibility: restoredVisibility,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

moderationRoutes.get("/api/v1/comments", (c) =>
  withStaff(c, { role: "curator" }, async () => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 100);
    const repo = (c.req.query("repo") ?? "").trim().toLowerCase();
    const author = (c.req.query("author") ?? "").trim().slice(0, 100);
    const includeDeleted = c.req.query("include_deleted") === "1";
    const limit = Math.min(100, Math.max(1, Number.parseInt(c.req.query("limit") ?? "50", 10) || 50));
    const offset = Math.min(100_000, Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0));

    const where: string[] = [];
    const binds: unknown[] = [];
    const bind = (v: unknown) => {
      binds.push(v);
      return `?${binds.length}`;
    };

    if (!includeDeleted) where.push("c.deleted_at IS NULL");
    if (repo) where.push(`c.repo = ${bind(repo)}`);
    if (author) {
      const p = bind(`%${author.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(`(lower(c.author_name) LIKE ${p} ESCAPE '\\' OR lower(coalesce(c.author_github, '')) LIKE ${p} ESCAPE '\\' OR c.user_id = ${bind(author)})`);
    }
    if (q) {
      const p = bind(`%${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
      where.push(`(lower(c.body) LIKE ${p} ESCAPE '\\' OR lower(c.repo) LIKE ${p} ESCAPE '\\' OR lower(c.author_name) LIKE ${p} ESCAPE '\\')`);
    }

    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const { results } = await c.env.DB.prepare(
      `SELECT c.*, g.name AS gizlet_name, g.names AS gizlet_names
         FROM comments c LEFT JOIN gizlets g ON g.repo = c.repo
        ${filter}
        ORDER BY c.id DESC
        LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`,
    )
      .bind(...binds)
      .all<CommentRow & { gizlet_name: string | null; gizlet_names: string | null }>();

    const more = results.length > limit;
    return c.json(
      {
        comments: results.slice(0, limit).map((row) => ({
          id: row.id,
          repo: row.repo,
          gizlet_name: row.gizlet_name,
          gizlet_names: parseJson<Record<string, string>>(row.gizlet_names, {}),
          parent_id: row.parent_id,
          user_id: row.user_id,
          author_name: row.author_name,
          author_github: row.author_github,
          developer: row.developer === 1,
          body: row.deleted_at !== null ? null : row.body,
          deleted: row.deleted_at !== null,
          created_at: new Date(row.created_at).toISOString(),
          deleted_at: row.deleted_at ? new Date(row.deleted_at).toISOString() : null,
        })),
        more,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

moderationRoutes.delete("/api/v1/comments/:id{[0-9]{1,15}}", (c) =>
  withStaff(c, { role: "curator", allowEmptyBody: true }, async (actor) => {
    const id = Number(c.req.param("id"));
    const existing = await c.env.DB.prepare("SELECT * FROM comments WHERE id = ? AND deleted_at IS NULL")
      .bind(id)
      .first<CommentRow>();
    if (!existing) return apiError(c, 404, "not_found", "no such comment");

    const now = Date.now();
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE comments SET deleted_at = ?, body = '' WHERE id = ?").bind(now, id),
      c.env.DB.prepare(
        "UPDATE gizlets SET comment_count = (SELECT COUNT(*) FROM comments WHERE repo = ?1 AND deleted_at IS NULL) WHERE repo = ?1",
      ).bind(existing.repo),
    ]);

    logEvent(c.env, c.executionCtx, {
      action: "uncomment",
      repo: existing.repo,
      actor: {
        id: existing.user_id,
        name: existing.author_name,
        image: existing.author_image,
        github: existing.author_github,
        handle: null,
      },
      detail: { comment_id: id, parent_id: existing.parent_id, by: "staff" },
    });

    await writeAudit(c.env, c.req.raw, actor, {
      action: "comment.delete",
      targetType: "comment",
      targetId: String(id),
      before: { repo: existing.repo, author_name: existing.author_name, body: existing.body },
      after: { deleted: true },
    });

    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }),
);
