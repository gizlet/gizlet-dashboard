import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { reportInfected, setVisibility } from "../../worker/lib/registry.ts";

/** Minimal D1Database shim backed by real in-memory SQLite (`node:sqlite`) for atomic batch & SQL regression tests. */
function makeSqliteD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(import.meta.dirname, "..", "fixtures", "gizlet-d1-schema.sql"), "utf8"));

  function runStmt(sql: string, params: unknown[]) {
    const stmt = db.prepare(sql);
    const hasReturning = /\bRETURNING\b/i.test(sql) || /^\s*(?:SELECT|WITH)\b/i.test(sql);
    if (hasReturning && !/^\s*WITH\b[\s\S]*\bINSERT\b/i.test(sql)) {
      const rows = stmt.all(...(params as never[]));
      return { results: rows, success: true, meta: { changes: rows.length } };
    }
    const info = stmt.run(...(params as never[]));
    return { results: [], success: true, meta: { changes: Number(info.changes ?? 0) } };
  }

  const prepare = (sql: string) => {
    let bound: unknown[] = [];
    const prepared = {
      sql,
      bound,
      bind(...args: unknown[]) {
        bound = args;
        prepared.bound = args;
        return prepared;
      },
      async first<T>() {
        return (runStmt(sql, bound).results[0] as T | undefined) ?? null;
      },
      async all<T>() {
        return runStmt(sql, bound) as { results: T[]; success: boolean; meta: { changes: number } };
      },
      async run() {
        return runStmt(sql, bound);
      },
    };
    return prepared;
  };

  const d1 = {
    prepare,
    async batch(stmts: ReturnType<typeof prepare>[]) {
      db.exec("BEGIN");
      try {
        const out = stmts.map((s) => runStmt(s.sql, s.bound));
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
  return { db, d1: d1 as unknown as D1Database };
}

describe("registry atomic security regressions", () => {
  it("reportInfected with stale revision does not insert infected hashes, fail newer revision, or delete R2 objects", async () => {
    const { db, d1 } = makeSqliteD1();
    const now = Date.now();
    db.prepare(
      `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, latest_tag, stable_tag, version, visibility, created_at, updated_at, checked_at)
       VALUES ('github.com/acme/demo', 'acme', 'demo', 'demo', 'Demo', 'app', 'game', 'v1.0.0', 'v1.0.0', '1.0.0', 'listed', ?, ?, ?)`,
    ).run(now, now, now);
    // Release has already advanced to revision 2
    db.prepare(
      `INSERT INTO releases (repo, tag, version, status, revision, spec_json, mirrored, published_at, updated_at, scan, source)
       VALUES ('github.com/acme/demo', 'v1.0.0', '1.0.0', 'ready', 2, '{}', 1, ?, ?, NULL, 'github')`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO packages (repo, tag, file, target, tier, entry, size, sha256, object, revision)
       VALUES ('github.com/acme/demo', 'v1.0.0', 'demo.gzl', 'aarch64-unknown-linux-gnu', 'lite', 'demo', 100, 'hash_rev2', 'github.com/acme/demo/v1.0.0/packages/r2/demo.gzl', 2)`,
    ).run();
    db.prepare(
      `INSERT INTO package_lineage (repo, tag, source_sha256)
       VALUES ('github.com/acme/demo', 'v1.0.0', 'hash_rev2')`,
    ).run();

    const deletedR2Keys: string[] = [];
    const bucket = {
      async list() {
        return { objects: [], truncated: false, delimitedPrefixes: [] };
      },
      async delete(keys: string | string[]) {
        deletedR2Keys.push(...(Array.isArray(keys) ? keys : [keys]));
      },
    } as unknown as R2Bucket;

    const mirror = { async send() {} } as unknown as Queue;

    // Submit stale revision 1 report
    const outcome = await reportInfected(
      { DB: d1, BUCKET: bucket, MIRROR: mirror },
      { repo: "github.com/acme/demo", tag: "v1.0.0", revision: 1 },
      JSON.stringify({ engine: "ClamAV" }),
      "malware scan failed",
    );

    assert.equal(outcome.matched, false);
    assert.equal(outcome.quarantinedCount, 0);
    assert.equal(deletedR2Keys.length, 0);

    const infectedCount = db.prepare("SELECT count(*) AS n FROM infected").get() as { n: number };
    assert.equal(infectedCount.n, 0);

    const rel = db.prepare("SELECT status, scan, revision FROM releases WHERE repo = 'github.com/acme/demo' AND tag = 'v1.0.0'").get() as {
      status: string;
      scan: string | null;
      revision: number;
    };
    assert.equal(rel.status, "ready");
    assert.equal(rel.scan, null);
    assert.equal(rel.revision, 2);
  });

  it("setVisibility with keepBlocked=true (curator) refuses to restore or clear active takedown on unpublished gizlet", async () => {
    const { db, d1 } = makeSqliteD1();
    const now = Date.now();
    db.prepare(
      `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, latest_tag, version, visibility, visibility_locked, created_at, updated_at, checked_at)
       VALUES ('github.com/acme/takedown-app', 'acme', 'takedown-app', 'td', 'TD', 'app', 'game', 'v1.0.0', '1.0.0', 'unpublished', 1, ?, ?, ?)`,
    ).run(now, now, now);
    db.prepare(
      `INSERT INTO takedowns (repo, owner_key, kind, visibility, reason, created_at)
       VALUES ('github.com/acme/takedown-app', 'github:acme', 'dmca', 'unpublished', 'DMCA', ?)`,
    ).run(now);
    db.prepare(
      `INSERT INTO infringer_strikes (owner_key, strike_count, last_takedown_at) VALUES ('github:acme', 1, ?)`,
    ).run(now);

    const bucket = {
      async list() {
        return { objects: [], truncated: false, delimitedPrefixes: [] };
      },
      async delete() {},
    } as unknown as R2Bucket;

    for (const targetVis of ["published", "listed", "auto"] as const) {
      const ok = await setVisibility({ DB: d1, BUCKET: bucket }, "github.com/acme/takedown-app", targetVis, "curator attempt", {
        keepBlocked: true,
      });
      assert.equal(ok, false, `curator must not be allowed to set visibility=${targetVis} with active takedown`);
    }

    const td = db.prepare("SELECT reversed_at FROM takedowns WHERE repo = 'github.com/acme/takedown-app'").get() as {
      reversed_at: number | null;
    };
    assert.equal(td.reversed_at, null);
    const strike = db.prepare("SELECT strike_count FROM infringer_strikes WHERE owner_key = 'github:acme'").get() as {
      strike_count: number;
    };
    assert.equal(strike.strike_count, 1);
  });
});
