import type { Env } from "./env.ts";
import type { ActorType } from "./auth.ts";
import type { Role } from "./lib/roles.ts";

export interface AuditActor {
  userId: string | null;
  email: string | null;
  actorType: ActorType;
  roles: Role[];
}

export interface AuditEntryInput {
  action: string;
  targetType:
    | "gizlet"
    | "release"
    | "blog_post"
    | "blog_featured"
    | "user"
    | "link"
    | "handheld"
    | "season"
    | "comment"
    | "featured"
    | "takedown"
    | "note"
    | "session";
  targetId: string;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

export interface AuditLogRow {
  id: number;
  created_at: number;
  actor_user_id: string | null;
  actor_email: string | null;
  actor_type: ActorType;
  actor_roles: string;
  action: string;
  target_type: string;
  target_id: string;
  before_json: string | null;
  after_json: string | null;
  reason: string | null;
  ip: string | null;
  user_agent: string | null;
}

const serialize = (v: unknown): string | null => {
  if (v === undefined) return null;
  try {
    return JSON.stringify(v);
  } catch {
    return null;
  }
};

export async function writeAudit(
  env: Pick<Env, "DASHBOARD_DB">,
  request: Request,
  actor: AuditActor,
  entry: AuditEntryInput,
): Promise<number> {
  const ip =
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    null;
  const ua = request.headers.get("user-agent")?.slice(0, 300) ?? null;
  const row = await env.DASHBOARD_DB.prepare(
    `INSERT INTO audit_logs
      (created_at, actor_user_id, actor_email, actor_type, actor_roles, action, target_type, target_id, before_json, after_json, reason, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      Date.now(),
      actor.userId,
      actor.email,
      actor.actorType,
      JSON.stringify(actor.roles),
      entry.action,
      entry.targetType,
      entry.targetId,
      serialize(entry.before),
      serialize(entry.after),
      entry.reason ?? null,
      ip,
      ua,
    )
    .first<{ id: number }>();
  return row?.id ?? 0;
}

export async function listAuditLogs(
  env: Pick<Env, "DASHBOARD_DB">,
  opts: {
    actorUserId?: string;
    actorQuery?: string;
    action?: string;
    targetType?: string;
    targetId?: string;
    since?: number;
    until?: number;
    limit?: number;
    offset?: number;
  } = {},
) {
  const where: string[] = [];
  const binds: unknown[] = [];
  const bind = (v: unknown) => {
    binds.push(v);
    return `?${binds.length}`;
  };
  if (opts.actorUserId) where.push(`actor_user_id = ${bind(opts.actorUserId)}`);
  if (opts.actorQuery) {
    const p = bind(`%${opts.actorQuery.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
    where.push(`(lower(coalesce(actor_email, '')) LIKE ${p} ESCAPE '\\' OR lower(coalesce(actor_user_id, '')) LIKE ${p} ESCAPE '\\' OR actor_type LIKE ${p} ESCAPE '\\')`);
  }
  if (opts.action) where.push(`action = ${bind(opts.action)}`);
  if (opts.targetType) where.push(`target_type = ${bind(opts.targetType)}`);
  if (opts.targetId) {
    const p = bind(`%${opts.targetId.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
    where.push(`lower(target_id) LIKE ${p} ESCAPE '\\'`);
  }
  if (opts.since !== undefined) where.push(`created_at >= ${bind(opts.since)}`);
  if (opts.until !== undefined) where.push(`created_at <= ${bind(opts.until)}`);

  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const offset = Math.max(0, opts.offset ?? 0);
  const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const { results } = await env.DASHBOARD_DB.prepare(
    `SELECT * FROM audit_logs ${filter} ORDER BY created_at DESC, id DESC LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`,
  )
    .bind(...binds)
    .all<AuditLogRow>();

  const more = results.length > limit;
  const rows = results.slice(0, limit).map((r) => ({
    id: r.id,
    created_at: new Date(r.created_at).toISOString(),
    actor_user_id: r.actor_user_id,
    actor_email: r.actor_email,
    actor_type: r.actor_type,
    actor_roles: safeJson<string[]>(r.actor_roles, []),
    action: r.action,
    target_type: r.target_type,
    target_id: r.target_id,
    before: safeJson<unknown>(r.before_json, null),
    after: safeJson<unknown>(r.after_json, null),
    reason: r.reason,
    ip: r.ip,
    user_agent: r.user_agent,
  }));
  return { logs: rows, more };
}

function safeJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
