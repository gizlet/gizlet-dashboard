// Postgres migrations for the isolated `dashboard` schema and local PGlite fixture server.
//
//   node scripts/pg.ts migrate            # apply pending migrations/pg/*.sql to $DASHBOARD_DATABASE_URL (or $DATABASE_URL)
//   node scripts/pg.ts verify-local       # verify migrations/pg/*.sql on ephemeral PGlite (CI check)
//   node scripts/pg.ts init-local         # load tests/fixtures/pg-schema.sql into local PGlite
//   node scripts/pg.ts serve <port> [dir] # PGlite over TCP with pg_trgm enabled
//
// `migrate` strictly owns ONLY the `dashboard` schema and refuses to touch `public`.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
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
  console.error("usage: node scripts/pg.ts migrate | verify-local | init-local | serve <port> [dir]");
  process.exit(2);
}
