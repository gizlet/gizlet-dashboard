import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { Pool, type PoolClient } from "pg";
import { servePGlite } from "../../scripts/pg-server.ts";
import { maintainFame, noteListing, recordEvent } from "../../worker/lib/fame.ts";
import { attachTestPool, type PgEnv } from "../../worker/lib/pg.ts";

const SCHEMA_SQL = readFileSync(join(import.meta.dirname, "..", "fixtures", "pg-schema.sql"), "utf8");

interface LoggedQuery {
  tx: number;
  sql: string;
  params: unknown[] | undefined;
}

async function makeTracingPgDb() {
  const db = await PGlite.create(undefined, { extensions: { pg_trgm } });
  const server = await servePGlite(db, 0);
  const rawPool = new Pool({ connectionString: server.url, max: 1 });
  await rawPool.query(SCHEMA_SQL);

  let txSeq = 0;
  const log: LoggedQuery[] = [];
  const pool = {
    query: rawPool.query.bind(rawPool),
    end: rawPool.end.bind(rawPool),
    connect: async () => {
      const tx = ++txSeq;
      const client = await rawPool.connect();
      return {
        release: () => client.release(),
        query: (text: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
          const sql = (typeof text === "string" ? text : text.text).replace(/\s+/g, " ").trim();
          const params = typeof text === "string" ? values : text.values;
          log.push({ tx, sql, params });
          return client.query(text as string, values as unknown[]);
        },
      } as unknown as PoolClient;
    },
  } as unknown as Pool;

  const env = attachTestPool(
    {
      HYPERDRIVE: { connectionString: server.url } as unknown as Hyperdrive,
      DEV_HOST_OVERRIDE: "1",
    } satisfies PgEnv,
    pool,
  );
  return {
    rawPool,
    pool,
    env,
    log,
    async close() {
      await rawPool.end();
      await server.stop();
      await db.close();
    },
  };
}

describe("fame per-repository advisory locking (PGlite)", () => {
  it("acquires fame:<repo> transaction lock before writing records and recounting flame in recordEvent, rejudge, and settlement", async () => {
    const pg = await makeTracingPgDb();
    try {
      const now = Date.now();
      const repoA = "github.com/acme/alpha";
      const repoZ = "github.com/acme/zeta";
      await pg.rawPool.query(
        `INSERT INTO "user" (id, name, email, "emailVerified") VALUES
           ('u1', 'One', 'u1@example.test', true),
           ('u2', 'Two', 'u2@example.test', true)`,
      );
      await pg.rawPool.query(
        `INSERT INTO seasons (number, started_at, ends_at, tiers, backfilled_at)
         VALUES (1, to_timestamp($1 / 1000.0), NULL, '[0,100,300,800,2000,5000,10000]'::jsonb, now())
         ON CONFLICT (number) DO NOTHING`,
        [now - 86_400_000],
      );
      for (const [repo, name, vis] of [
        [repoA, "alpha", "listed"],
        [repoZ, "zeta", "published"],
      ] as const) {
        await pg.rawPool.query(
          `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, latest_tag, version, visibility, publish, created_at, updated_at, checked_at)
           VALUES ($1, 'acme', $2, $2, $2, 'app', 'game', 'v1.0.0', '1.0.0', $3, true, now(), now(), now())`,
          [repo, name, vis],
        );
      }

      // 1. recordEvent on listed repo locks `fame:<repo>` before inserting event/record and recounting.
      pg.log.length = 0;
      const o1 = await recordEvent(pg.env, {
        action: "like",
        repo: repoA,
        actor: { id: "u1", name: "One", image: null, github: null, handle: null },
        author: false,
        at: now,
      });
      const o2 = await recordEvent(pg.env, {
        action: "like",
        repo: repoA,
        actor: { id: "u2", name: "Two", image: null, github: null, handle: null },
        author: false,
        at: now,
      });
      const o3 = await recordEvent(pg.env, {
        action: "like",
        repo: repoA,
        actor: { id: "u1", name: "One", image: null, github: null, handle: null },
        author: false,
        at: now,
      });
      assert.deepEqual([o1, o2, o3], ["scored", "scored", "repeat"]);
      const flameA = (await pg.rawPool.query<{ flame: number }>("SELECT flame FROM gizlets WHERE repo = $1", [repoA])).rows[0]!.flame;
      assert.equal(flameA, 10);

      const lockIdx = pg.log.findIndex((e) => e.sql === "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))" && e.params?.[0] === `fame:${repoA}`);
      const insertEventIdx = pg.log.findIndex((e) => e.sql.startsWith("INSERT INTO fame_events"));
      const insertRecIdx = pg.log.findIndex((e) => e.sql.startsWith("INSERT INTO fame_records"));
      const recountIdx = pg.log.findIndex((e) => e.sql.startsWith("UPDATE gizlets SET flame ="));
      assert.ok(lockIdx >= 0 && lockIdx < insertEventIdx && insertEventIdx < insertRecIdx && insertRecIdx < recountIdx);

      // 2. rejudge via noteListing locks `fame:<repo>` before inserting verdict/record and recounting.
      await pg.rawPool.query("INSERT INTO likes (repo, user_id, created_at) VALUES ($1, 'u1', now())", [repoZ]);
      assert.equal(
        await recordEvent(pg.env, {
          action: "like",
          repo: repoZ,
          actor: { id: "u1", name: "One", image: null, github: null, handle: null },
          author: false,
          at: now,
        }),
        "not_listed",
      );
      await pg.rawPool.query("UPDATE gizlets SET visibility = 'listed' WHERE repo = $1", [repoZ]);
      pg.log.length = 0;
      await noteListing(
        pg.env,
        repoZ,
        { repo: repoZ, owner: "acme", visibility: "published", publish: true, kind: "app" },
        null,
        async () => false,
      );
      const flameZ = (await pg.rawPool.query<{ flame: number }>("SELECT flame FROM gizlets WHERE repo = $1", [repoZ])).rows[0]!.flame;
      assert.equal(flameZ, 55); // list (50) + rejudged like (5)
      const verdictTx = pg.log.find((e) => e.sql.startsWith("INSERT INTO fame_verdicts"))?.tx;
      assert.ok(verdictTx !== undefined, "expected rejudge verdict transaction");
      const vEntries = pg.log.filter((e) => e.tx === verdictTx);
      const vLock = vEntries.findIndex((e) => e.sql === "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))" && e.params?.[0] === `fame:${repoZ}`);
      const vVerdict = vEntries.findIndex((e) => e.sql.startsWith("INSERT INTO fame_verdicts"));
      const vRec = vEntries.findIndex((e) => e.sql.startsWith("INSERT INTO fame_records"));
      const vRecount = vEntries.findIndex((e) => e.sql.startsWith("UPDATE gizlets SET flame ="));
      assert.ok(vLock >= 0 && vLock < vVerdict && vVerdict < vRec && vRec < vRecount);

      // 3. maintainFame season settlement acquires sorted `fame:<repo>` advisory locks before bulk recount.
      await pg.rawPool.query("UPDATE seasons SET ends_at = now() - interval '2 hours' WHERE number = 1");
      pg.log.length = 0;
      const result = await maintainFame(pg.env, pg.rawPool);
      assert.ok(result.settled.includes(1));
      const settleLock = pg.log.findIndex((e) => /pg_advisory_xact_lock\(hashtextextended\('fame:' \|\| repo, 0\)\).*ORDER BY repo/.test(e.sql));
      const settleUpdate = pg.log.findIndex((e) => e.sql.startsWith("UPDATE gizlets SET flame =") && e.sql.includes("WHERE repo IN"));
      assert.ok(settleLock >= 0 && settleLock < settleUpdate);
    } finally {
      await pg.close();
    }
  });
});
