import type { ActorType } from "./auth.ts";
import { asJson, fromMs, pgWrite, queryAll, queryOne, sqlBinder, type PgExecutor, type PgEnv } from "./lib/pg.ts";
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
    | "platform"
    | "season"
    | "comment"
    | "featured"
    | "takedown"
    | "note"
    | "session"
    | "quality_job"
    | "quality_appeal"
    | "quality_formula"
    | "firefly_rules"
    | "scan_job";
  targetId: string;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

export interface AuditLogRow {
  id: number;
  created_at: Date | string;
  actor_user_id: string | null;
  actor_email: string | null;
  actor_type: ActorType;
  actor_roles: unknown;
  action: string;
  target_type: string;
  target_id: string;
  before_json: unknown;
  after_json: unknown;
  reason: string | null;
  ip: string | null;
  user_agent: string | null;
}

const serialize = (v: unknown): string | null => {
  if (v === undefined || v === null) return null;
  try {
    return JSON.stringify(v);
  } catch {
    return null;
  }
};

export async function writeAudit(
  env: PgEnv,
  request: Request,
  actor: AuditActor,
  entry: AuditEntryInput,
  exec: PgExecutor = pgWrite(env),
): Promise<number> {
  const ip =
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    null;
  const ua = request.headers.get("user-agent")?.slice(0, 300) ?? null;
  const row = await queryOne<{ id: number }>(
    exec,
    `INSERT INTO dashboard.audit_logs
      (created_at, actor_user_id, actor_email, actor_type, actor_roles, action, target_type, target_id, before_json, after_json, reason, ip, user_agent)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13)
     RETURNING id`,
    [
      new Date(),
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
    ],
  );
  return row?.id ?? 0;
}

export async function listAuditLogs(
  env: PgEnv,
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
  const { params, bind } = sqlBinder();
  if (opts.actorUserId) where.push(`actor_user_id = ${bind(opts.actorUserId)}`);
  if (opts.actorQuery) {
    const p = bind(`%${opts.actorQuery.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
    where.push(
      `(lower(coalesce(actor_email, '')) LIKE ${p} ESCAPE '\\' OR lower(coalesce(actor_user_id, '')) LIKE ${p} ESCAPE '\\' OR actor_type LIKE ${p} ESCAPE '\\')`,
    );
  }
  if (opts.action) where.push(`action = ${bind(opts.action)}`);
  if (opts.targetType) where.push(`target_type = ${bind(opts.targetType)}`);
  if (opts.targetId) {
    const p = bind(`%${opts.targetId.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
    where.push(`lower(target_id) LIKE ${p} ESCAPE '\\'`);
  }
  if (opts.since !== undefined) where.push(`created_at >= ${bind(fromMs(opts.since))}`);
  if (opts.until !== undefined) where.push(`created_at <= ${bind(fromMs(opts.until))}`);

  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const offset = Math.max(0, opts.offset ?? 0);
  const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const results = await queryAll<AuditLogRow>(
    pgWrite(env),
    `SELECT * FROM dashboard.audit_logs ${filter} ORDER BY created_at DESC, id DESC LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}`,
    params,
  );

  const more = results.length > limit;
  const rows = results.slice(0, limit).map((r) => ({
    id: r.id,
    created_at: new Date(r.created_at).toISOString(),
    actor_user_id: r.actor_user_id,
    actor_email: r.actor_email,
    actor_type: r.actor_type,
    actor_roles: asJson<string[]>(r.actor_roles, []),
    action: r.action,
    target_type: r.target_type,
    target_id: r.target_id,
    before: asJson<unknown>(r.before_json, null),
    after: asJson<unknown>(r.after_json, null),
    reason: r.reason,
    ip: r.ip,
    user_agent: r.user_agent,
  }));
  return { logs: rows, more };
}
