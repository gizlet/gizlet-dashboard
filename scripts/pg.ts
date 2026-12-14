// Local-only PGlite server + fixture schema bootstrap for dev and automated tests.
// NEVER run against production Neon Postgres (gizlet/gizlet owns Neon PG migrations).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { servePGlite } from "./pg-server.ts";

const FIXTURE_SCHEMA = join(import.meta.dirname, "..", "tests", "fixtures", "pg-schema.sql");

async function initFixtureSchema(url: string): Promise<void> {
  if (!url.includes("127.0.0.1") && !url.includes("localhost")) {
    throw new Error("Refusing to run fixture schema against non-local database URL");
  }
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const check = await pool.query(`SELECT to_regclass('public."user"') AS tbl`);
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

const [command, arg, dir] = process.argv.slice(2);
if (command === "init-local") {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  await initFixtureSchema(url);
} else if (command === "serve") {
  const db = await PGlite.create(dir);
  const server = await servePGlite(db, Number(arg ?? 54321));
  console.log(server.url);
  const stop = () => server.stop().then(() => db.close()).then(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} else {
  console.error("usage: node scripts/pg.ts init-local | serve <port> [dir]");
  process.exit(2);
}
