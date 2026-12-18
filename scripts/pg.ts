// Postgres migrations for the isolated `dashboard` schema + backfill verification + local PGlite fixture server.
//
//   node scripts/pg.ts migrate               # apply pending migrations/pg/*.sql to $DASHBOARD_DATABASE_URL (or $DATABASE_URL)
//   node scripts/pg.ts cutover-status        # print 'done' or 'pending' for the one-time legacy D1 -> dashboard cutover
//   node scripts/pg.ts freeze-legacy-d1      # install BEFORE INSERT/UPDATE/DELETE ABORT triggers on legacy D1 (engine-level freeze)
//   node scripts/pg.ts unfreeze-legacy-d1    # remove freeze triggers from legacy D1 (rollback helper only)
//   node scripts/pg.ts backfill-d1           # idempotently backfill audit_logs & operator_notes from frozen legacy D1 preserving IDs
//   node scripts/pg.ts verify-cutover        # verify dashboard tables, identity sequences, and legacy D1 row-level parity
//   node scripts/pg.ts mark-cutover-complete # verify D1 is frozen + full parity and record __d1_backfill_verified
//   node scripts/pg.ts verify-local          # verify migrations/pg/*.sql on ephemeral PGlite (CI check)
//   node scripts/pg.ts init-local         # load tests/fixtures/pg-schema.sql into local PGlite
//   node scripts/pg.ts serve <port> [dir] # PGlite over TCP with pg_trgm enabled
//
// `migrate` strictly owns ONLY the `dashboard` schema and refuses to touch `public`.
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import pg from "pg";
import { servePGlite } from "./pg-server.ts";

const MIGRATIONS_DIR = join(import.meta.dirname, "..", "migrations", "pg");
const FIXTURE_SCHEMA = join(import.meta.dirname, "..", "tests", "fixtures", "pg-schema.sql");

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function assertDashboardSchemaOnly(name: string, sql: string): void {
  const clean = stripSqlComments(sql);
  if (/\bpublic\s*\./i.test(clean)) {
    throw new Error(`${name}: refusing to execute migration referencing public schema`);
  }
  if (/\bsearch_path\b/i.test(clean)) {
    throw new Error(`${name}: refusing to execute migration modifying search_path`);
  }
  const schemaMatches = clean.matchAll(/\b(?:create|alter|drop)\s+schema\s+(?:if\s+(?:not\s+)?exists\s+)?(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?)/gi);
  for (const m of schemaMatches) {
    if (m[1]?.toLowerCase() !== "dashboard") {
      throw new Error(`${name}: refusing to execute schema DDL for non-dashboard schema '${m[1]}'`);
    }
  }
}

const LEGACY_DASHBOARD_D1_ID = process.env.LEGACY_DASHBOARD_D1_ID || "6a8ef7c9-1b0b-43e8-8e1b-64c065fca4d1";

async function queryLegacyD1<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[] | null> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required to query legacy gizlet-dashboard D1");
  }
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(LEGACY_DASHBOARD_D1_ID)}/query`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(params.length ? { sql, params } : { sql }),
    },
  );
  if (res.status === 404) return null; // Legacy D1 retired after soak period
  const json = (await res.json()) as { success?: boolean; errors?: { code?: number; message?: string }[]; result?: { results?: T[] }[] };
  if (!res.ok || !json.success) {
    const notFound = json.errors?.some((e) => e.code === 7404 || /not found/i.test(e.message ?? ""));
    if (notFound) return null;
    throw new Error(`Legacy D1 query failed (${res.status}): ${JSON.stringify(json.errors ?? json)}`);
  }
  return json.result?.[0]?.results ?? [];
}

async function fetchAllLegacyD1(
  queryD1: typeof queryLegacyD1,
  table: "audit_logs" | "operator_notes",
): Promise<Record<string, unknown>[] | null> {
  const out: Record<string, unknown>[] = [];
  let afterId = 0;
  const pageSize = 500;
  for (;;) {
    const page = await queryD1<Record<string, unknown>>(
      `SELECT * FROM ${table} WHERE id > ? ORDER BY id ASC LIMIT ?`,
      [afterId, pageSize],
    );
    if (page === null) return null;
    out.push(...page);
    if (page.length < pageSize) return out;
    const lastId = Number(page[page.length - 1]?.id ?? 0);
    if (lastId <= afterId) return out;
    afterId = lastId;
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined || value === "") return "null";
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = value;
    }
  }
  const sort = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(sort);
    const rec = v as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(rec).sort()) sorted[k] = sort(rec[k]);
    return sorted;
  };
  return JSON.stringify(sort(parsed));
}

function parseJsonOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "string") {
    try {
      JSON.parse(value);
      return value;
    } catch {
      return JSON.stringify(value);
    }
  }
  return JSON.stringify(value);
}

export function parseRolesJson(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value.map(String));
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return JSON.stringify(parsed.map(String));
    } catch {
      // fall through
    }
  }
  return "[]";
}

export async function advanceSequence(client: pg.PoolClient | pg.Pool, table: "dashboard.audit_logs" | "dashboard.operator_notes"): Promise<void> {
  const { rows } = await client.query<{ max_id: string | null }>(`SELECT MAX(id)::text AS max_id FROM ${table}`);
  const maxId = Number(rows[0]?.max_id ?? 0);
  if (maxId > 0) {
    await client.query(`SELECT setval(pg_get_serial_sequence($1, 'id'), $2::bigint, true)`, [table, maxId]);
  }
}

export async function backfillRows(
  pool: pg.Pool,
  audits: readonly Record<string, unknown>[],
  notes: readonly Record<string, unknown>[],
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const r of audits) {
      await client.query(
        `INSERT INTO dashboard.audit_logs (
           id, created_at, actor_user_id, actor_email, actor_type, actor_roles,
           action, target_type, target_id, before_json, after_json, reason, ip, user_agent
         ) OVERRIDING SYSTEM VALUE VALUES (
           $1, to_timestamp($2::double precision / 1000.0), $3, $4, $5, $6::jsonb,
           $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14
         ) ON CONFLICT (id) DO NOTHING`,
        [
          Number(r.id),
          Number(r.created_at),
          r.actor_user_id ?? null,
          r.actor_email ?? null,
          String(r.actor_type ?? "session"),
          parseRolesJson(r.actor_roles),
          String(r.action),
          String(r.target_type),
          String(r.target_id),
          parseJsonOrNull(r.before_json),
          parseJsonOrNull(r.after_json),
          r.reason ?? null,
          r.ip ?? null,
          r.user_agent ?? null,
        ],
      );
    }
    for (const r of notes) {
      await client.query(
        `INSERT INTO dashboard.operator_notes (
           id, target_type, target_id, author_user_id, author_name, body, created_at
         ) OVERRIDING SYSTEM VALUE VALUES (
           $1, $2, $3, $4, $5, $6, to_timestamp($7::double precision / 1000.0)
         ) ON CONFLICT (id) DO NOTHING`,
        [
          Number(r.id),
          String(r.target_type),
          String(r.target_id),
          String(r.author_user_id),
          String(r.author_name),
          String(r.body),
          Number(r.created_at),
        ],
      );
    }
    await advanceSequence(client, "dashboard.audit_logs");
    await advanceSequence(client, "dashboard.operator_notes");
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function backfillFromLegacyD1(pool: pg.Pool): Promise<void> {
  const audits = await fetchAllLegacyD1(queryLegacyD1, "audit_logs");
  const notes = await fetchAllLegacyD1(queryLegacyD1, "operator_notes");
  if (audits === null || notes === null) {
    console.log("legacy gizlet-dashboard D1 not found (retired); nothing to backfill");
    return;
  }
  await backfillRows(pool, audits, notes);
  console.log(`backfilled legacy D1 -> dashboard schema (audit_logs=${audits.length}, operator_notes=${notes.length})`);
}

const LEGACY_FREEZE_TRIGGERS = [
  { name: "_cutover_freeze_audit_logs_ins", table: "audit_logs", op: "INSERT" },
  { name: "_cutover_freeze_audit_logs_upd", table: "audit_logs", op: "UPDATE" },
  { name: "_cutover_freeze_audit_logs_del", table: "audit_logs", op: "DELETE" },
  { name: "_cutover_freeze_operator_notes_ins", table: "operator_notes", op: "INSERT" },
  { name: "_cutover_freeze_operator_notes_upd", table: "operator_notes", op: "UPDATE" },
  { name: "_cutover_freeze_operator_notes_del", table: "operator_notes", op: "DELETE" },
] as const;

export async function freezeLegacyD1(queryD1: typeof queryLegacyD1 = queryLegacyD1): Promise<boolean> {
  const probe = await queryD1<{ ok: number }>("SELECT 1 AS ok");
  if (probe === null) {
    console.log("legacy gizlet-dashboard D1 not found (retired); nothing to freeze");
    return false;
  }
  for (const t of LEGACY_FREEZE_TRIGGERS) {
    await queryD1(
      `CREATE TRIGGER IF NOT EXISTS ${t.name} BEFORE ${t.op} ON ${t.table} BEGIN SELECT RAISE(ABORT, 'legacy D1 frozen for Postgres cutover'); END`,
    );
  }
  await assertLegacyD1Frozen(queryD1);
  console.log(`installed and verified ${LEGACY_FREEZE_TRIGGERS.length} engine-level freeze triggers on legacy D1`);
  return true;
}

export async function unfreezeLegacyD1(queryD1: typeof queryLegacyD1 = queryLegacyD1): Promise<void> {
  const probe = await queryD1<{ ok: number }>("SELECT 1 AS ok");
  if (probe === null) return;
  for (const t of LEGACY_FREEZE_TRIGGERS) {
    await queryD1(`DROP TRIGGER IF EXISTS ${t.name}`);
  }
  console.log("removed freeze triggers from legacy D1");
}

async function assertLegacyD1Frozen(queryD1: typeof queryLegacyD1): Promise<void> {
  const rows = await queryD1<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '_cutover_freeze_%'`,
  );
  if (rows === null) return; // Legacy D1 retired
  const present = new Set(rows.map((r) => r.name));
  const missing = LEGACY_FREEZE_TRIGGERS.map((t) => t.name).filter((n) => !present.has(n));
  if (missing.length > 0) {
    throw new Error(
      `Legacy D1 is NOT frozen (missing triggers: ${missing.join(", ")}). Run \`node scripts/pg.ts freeze-legacy-d1\` before backfilling or marking cutover complete.`,
    );
  }
}

export async function getCutoverStatus(pool: pg.Pool, queryD1: typeof queryLegacyD1 = queryLegacyD1): Promise<"done" | "pending"> {
  const marker = await pool.query<{ name: string }>(
    `SELECT name FROM dashboard._migrations WHERE name = '__d1_backfill_verified'`,
  );
  if (marker.rows.length > 0) return "done";
  const probe = await queryD1<{ ok: number }>("SELECT 1 AS ok");
  if (probe === null) return "done"; // Legacy D1 already retired / never existed
  return "pending";
}

export async function verifyCutoverReady(
  pool: pg.Pool,
  queryD1: typeof queryLegacyD1 = queryLegacyD1,
  options: { recordMarker?: boolean } = {},
): Promise<void> {
  const { recordMarker = false } = options;
  const tables = ["dashboard.audit_logs", "dashboard.operator_notes"] as const;
  const marker = await pool.query<{ name: string }>(
    `SELECT name FROM dashboard._migrations WHERE name = '__d1_backfill_verified'`,
  );
  const alreadyVerified = marker.rows.length > 0;

  // Always enforce IDENTITY sequence alignment even after cutover completes.
  for (const table of tables) {
    const pgStats = (
      await pool.query<{ max_id: string | null }>(`SELECT max(id)::text AS max_id FROM ${table}`)
    ).rows[0]!;
    const pgMaxId = Number(pgStats.max_id ?? 0);
    if (pgMaxId > 0) {
      const seqNameRow = (
        await pool.query<{ seq: string | null }>(`SELECT pg_get_serial_sequence($1, 'id') AS seq`, [table])
      ).rows[0];
      const seqName = seqNameRow?.seq;
      if (!seqName || !/^[a-zA-Z0-9_."]+$/.test(seqName)) {
        throw new Error(`${table}: unable to resolve IDENTITY sequence (${seqName})`);
      }
      const seqRow = (
        await pool.query<{ last_value: string | null; is_called: boolean }>(
          `SELECT last_value::text AS last_value, is_called FROM ${seqName}`,
        )
      ).rows[0];
      const lastVal = Number(seqRow?.last_value ?? 0);
      if (!seqRow || !seqRow.is_called || lastVal < pgMaxId) {
        throw new Error(
          `${table}: IDENTITY sequence (last_value=${lastVal}, is_called=${seqRow?.is_called}) is behind MAX(id)=${pgMaxId}; advance sequence before cutover`,
        );
      }
    }
  }

  if (alreadyVerified) {
    console.log("verified dashboard cutover marker (__d1_backfill_verified) and IDENTITY sequences");
    return;
  }

  // Row-by-row identity and full-column content parity against legacy D1 (catches both missing late writes
  // and ID collisions where a Postgres row reused a late legacy D1 ID).
  const d1Audits = await fetchAllLegacyD1(queryD1, "audit_logs");
  const d1Notes = await fetchAllLegacyD1(queryD1, "operator_notes");
  if (d1Audits === null || d1Notes === null) {
    console.log("verified dashboard IDENTITY sequences; legacy D1 retired");
    return;
  }

  const pgAudits = new Map(
    (
      await pool.query<{
        id: string;
        created_at: Date;
        actor_user_id: string | null;
        actor_email: string | null;
        actor_type: string;
        actor_roles: unknown;
        action: string;
        target_type: string;
        target_id: string;
        before_json: unknown;
        after_json: unknown;
        reason: string | null;
        ip: string | null;
        user_agent: string | null;
      }>(
        "SELECT id::text AS id, created_at, actor_user_id, actor_email, actor_type, actor_roles, action, target_type, target_id, before_json, after_json, reason, ip, user_agent FROM dashboard.audit_logs",
      )
    ).rows.map((r) => [Number(r.id), r]),
  );

  for (const d1 of d1Audits) {
    const id = Number(d1.id);
    const pgRow = pgAudits.get(id);
    if (!pgRow) {
      throw new Error(
        `dashboard.audit_logs backfill incomplete: legacy D1 row id=${id} is missing in Postgres. Freeze legacy writes and run \`node scripts/pg.ts backfill-d1\`.`,
      );
    }
    const d1Ms = Number(d1.created_at);
    const pgMs = Math.round(pgRow.created_at.getTime());
    if (
      pgMs !== d1Ms ||
      pgRow.action !== String(d1.action) ||
      pgRow.target_type !== String(d1.target_type) ||
      pgRow.target_id !== String(d1.target_id) ||
      pgRow.actor_type !== String(d1.actor_type ?? "session") ||
      (pgRow.actor_user_id ?? null) !== (d1.actor_user_id ?? null) ||
      (pgRow.actor_email ?? null) !== (d1.actor_email ?? null) ||
      (pgRow.reason ?? null) !== (d1.reason ?? null) ||
      (pgRow.ip ?? null) !== (d1.ip ?? null) ||
      (pgRow.user_agent ?? null) !== (d1.user_agent ?? null) ||
      canonicalJson(pgRow.actor_roles) !== canonicalJson(parseRolesJson(d1.actor_roles)) ||
      canonicalJson(pgRow.before_json) !== canonicalJson(parseJsonOrNull(d1.before_json)) ||
      canonicalJson(pgRow.after_json) !== canonicalJson(parseJsonOrNull(d1.after_json))
    ) {
      throw new Error(
        `dashboard.audit_logs parity mismatch on id=${id}: legacy D1 row does not match Postgres row (possible un-frozen late D1 write / ID collision).`,
      );
    }
  }

  const pgNotes = new Map(
    (
      await pool.query<{
        id: string;
        target_type: string;
        target_id: string;
        author_user_id: string;
        author_name: string;
        body: string;
        created_at: Date;
      }>(
        "SELECT id::text AS id, target_type, target_id, author_user_id, author_name, body, created_at FROM dashboard.operator_notes",
      )
    ).rows.map((r) => [Number(r.id), r]),
  );

  for (const d1 of d1Notes) {
    const id = Number(d1.id);
    const pgRow = pgNotes.get(id);
    if (!pgRow) {
      throw new Error(
        `dashboard.operator_notes backfill incomplete: legacy D1 row id=${id} is missing in Postgres. Freeze legacy writes and run \`node scripts/pg.ts backfill-d1\`.`,
      );
    }
    const d1Ms = Number(d1.created_at);
    const pgMs = Math.round(pgRow.created_at.getTime());
    if (
      pgMs !== d1Ms ||
      pgRow.target_type !== String(d1.target_type) ||
      pgRow.target_id !== String(d1.target_id) ||
      pgRow.author_user_id !== String(d1.author_user_id) ||
      pgRow.author_name !== String(d1.author_name) ||
      pgRow.body !== String(d1.body)
    ) {
      throw new Error(
        `dashboard.operator_notes parity mismatch on id=${id}: legacy D1 row does not match Postgres row (possible un-frozen late D1 write / ID collision).`,
      );
    }
  }

  console.log(
    `verified row-level parity: dashboard.audit_logs (${d1Audits.length}/${pgAudits.size}), dashboard.operator_notes (${d1Notes.length}/${pgNotes.size})`,
  );

  // Only record permanent cutover completion after confirming legacy D1 is engine-frozen
  // (all 6 BEFORE INSERT/UPDATE/DELETE RAISE(ABORT) triggers present) so even long-running
  // in-flight legacy Worker isolates cannot append late rows to D1 afterward.
  if (recordMarker) {
    await assertLegacyD1Frozen(queryD1);
    await pool.query(
      `INSERT INTO dashboard._migrations (name) VALUES ('__d1_backfill_verified') ON CONFLICT (name) DO NOTHING`,
    );
    console.log("recorded dashboard.__d1_backfill_verified cutover completion marker");
  }
}

async function migrateDashboard(pool: pg.Pool): Promise<string[]> {
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'dashboard') THEN
        CREATE SCHEMA dashboard;
      END IF;
    END
    $$;
  `);
  await pool.query(
    "CREATE TABLE IF NOT EXISTS dashboard._migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const done = new Set((await pool.query<{ name: string }>("SELECT name FROM dashboard._migrations")).rows.map((r) => r.name));
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];

  for (const name of files) {
    if (done.has(name)) continue;
    const sql = await readFile(join(MIGRATIONS_DIR, name), "utf8");
    assertDashboardSchemaOnly(name, sql);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL search_path = dashboard");
      await client.query(sql);
      await client.query("INSERT INTO dashboard._migrations (name) VALUES ($1)", [name]);
      await client.query("COMMIT");
      applied.push(name);
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      client.release();
    }
  }
  return applied;
}

async function initFixtureSchema(url: string): Promise<void> {
  if (!url.includes("127.0.0.1") && !url.includes("localhost")) {
    throw new Error("Refusing to run fixture schema against non-local database URL");
  }
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const check = await pool.query<{ tbl: string | null }>(`SELECT to_regclass('dashboard.audit_logs') AS tbl`);
    if (check.rows[0]?.tbl) {
      console.log("local fixture schema already initialized");
      return;
    }
    const sql = await readFile(FIXTURE_SCHEMA, "utf8");
    await pool.query(sql);
    console.log("initialized local PG fixture schema");
  } finally {
    await pool.end();
  }
}

async function verifyLocal(): Promise<void> {
  const db = await PGlite.create(undefined, { extensions: { pg_trgm } });
  const server = await servePGlite(db, 0);
  const pool = new pg.Pool({ connectionString: server.url, max: 1 });
  try {
    const first = await migrateDashboard(pool);
    const second = await migrateDashboard(pool);
    if (second.length !== 0) {
      throw new Error(`Expected idempotent second migration run, got: ${second.join(", ")}`);
    }
    const tables = await pool.query<{ schemaname: string; tablename: string }>(
      `SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('public', 'dashboard') ORDER BY schemaname, tablename`,
    );
    const publicTables = tables.rows.filter((r) => r.schemaname === "public");
    if (publicTables.length > 0) {
      throw new Error(`Dashboard migrations unexpectedly created public tables: ${publicTables.map((t) => t.tablename).join(", ")}`);
    }
    const dashTables = new Set(tables.rows.filter((r) => r.schemaname === "dashboard").map((t) => t.tablename));
    for (const required of ["_migrations", "audit_logs", "operator_notes"]) {
      if (!dashTables.has(required)) {
        throw new Error(`Missing expected dashboard.${required} table`);
      }
    }
    console.log(`verified dashboard PG migrations (${first.join(", ") || "none"})`);
  } finally {
    await pool.end();
    await server.stop();
    await db.close();
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
const [command, arg, dir] = process.argv.slice(2);
if (command === "migrate") {
  const url = process.env.DASHBOARD_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error("DASHBOARD_DATABASE_URL (or DATABASE_URL) is not set");
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const applied = await migrateDashboard(pool);
    console.log(applied.length ? `applied ${applied.join(", ")}` : "no pending migrations");
  } finally {
    await pool.end();
  }
} else if (command === "cutover-status") {
  const url = process.env.DASHBOARD_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error("DASHBOARD_DATABASE_URL (or DATABASE_URL) is not set");
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    console.log(await getCutoverStatus(pool));
  } finally {
    await pool.end();
  }
} else if (command === "freeze-legacy-d1") {
  await freezeLegacyD1();
} else if (command === "unfreeze-legacy-d1") {
  await unfreezeLegacyD1();
} else if (command === "backfill-d1") {
  const url = process.env.DASHBOARD_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error("DASHBOARD_DATABASE_URL (or DATABASE_URL) is not set");
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await migrateDashboard(pool);
    await backfillFromLegacyD1(pool);
    // Verify parity without setting the permanent cutover marker; late D1 writes before cutover must still be caught.
    await verifyCutoverReady(pool, queryLegacyD1, { recordMarker: false });
  } finally {
    await pool.end();
  }
} else if (command === "verify-cutover") {
  const url = process.env.DASHBOARD_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error("DASHBOARD_DATABASE_URL (or DATABASE_URL) is not set");
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await verifyCutoverReady(pool, queryLegacyD1, { recordMarker: false });
  } finally {
    await pool.end();
  }
} else if (command === "mark-cutover-complete") {
  const url = process.env.DASHBOARD_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error("DASHBOARD_DATABASE_URL (or DATABASE_URL) is not set");
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await verifyCutoverReady(pool, queryLegacyD1, { recordMarker: true });
  } finally {
    await pool.end();
  }
} else if (command === "verify-local") {
  await verifyLocal();
} else if (command === "init-local") {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  await initFixtureSchema(url);
} else if (command === "serve") {
  const db = await PGlite.create(dir || undefined, { extensions: { pg_trgm } });
  const server = await servePGlite(db, Number(arg ?? 54321));
  console.log(server.url);
  const stop = () => server.stop().then(() => db.close()).then(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} else {
  console.error("usage: node scripts/pg.ts migrate | cutover-status | freeze-legacy-d1 | unfreeze-legacy-d1 | backfill-d1 | verify-cutover | mark-cutover-complete | verify-local | init-local | serve <port> [dir]");
  process.exit(2);
}
}
