import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { Pool } from "pg";
import { servePGlite } from "../../scripts/pg-server.ts";
import { writeAudit, listAuditLogs } from "../../worker/audit.ts";
import { app } from "../../worker/index.ts";
import { attachTestPool, type PgEnv } from "../../worker/lib/pg.ts";
import { setFeatured } from "../../worker/lib/blog.ts";
import { recordTakedown, reverseTakedownById } from "../../worker/lib/dmca.ts";
import { claimLink } from "../../worker/lib/links.ts";
import { reportInfected, setGizletAwesome, setGizletHero, setVisibility } from "../../worker/lib/registry.ts";
import type { Env } from "../../worker/env.ts";

const SCHEMA_SQL = readFileSync(join(import.meta.dirname, "..", "fixtures", "pg-schema.sql"), "utf8");

async function makePgTestDb() {
  const db = await PGlite.create(undefined, { extensions: { pg_trgm } });
  const server = await servePGlite(db, 0);
  const pool = new Pool({ connectionString: server.url, max: 1 });
  await pool.query(SCHEMA_SQL);
  const env = attachTestPool(
    {
      HYPERDRIVE: { connectionString: server.url } as unknown as Hyperdrive,
      DEV_HOST_OVERRIDE: "1",
    } satisfies PgEnv,
    pool,
  );
  return {
    pool,
    env,
    async close() {
      await pool.end();
      await server.stop();
      await db.close();
    },
  };
}

describe("registry atomic security regressions (PGlite)", () => {
  it("reportInfected with stale revision does not insert infected hashes, fail newer revision, or delete R2 objects", async () => {
    const pg = await makePgTestDb();
    try {
      const now = new Date();
      await pg.pool.query(
        `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, latest_tag, stable_tag, version, visibility, created_at, updated_at, checked_at)
         VALUES ('github.com/acme/demo', 'acme', 'demo', 'demo', 'Demo', 'app', 'game', 'v1.0.0', 'v1.0.0', '1.0.0', 'listed', $1, $1, $1)`,
        [now],
      );
      // Release has already advanced to revision 2
      await pg.pool.query(
        `INSERT INTO releases (repo, tag, version, status, revision, spec_json, mirrored, published_at, updated_at, scan, source)
         VALUES ('github.com/acme/demo', 'v1.0.0', '1.0.0', 'ready', 2, '{}'::jsonb, true, $1, $1, NULL, 'github')`,
        [now],
      );
      await pg.pool.query(
        `INSERT INTO packages (repo, tag, file, target, tier, entry, size, sha256, object, revision)
         VALUES ('github.com/acme/demo', 'v1.0.0', 'demo.gzl', 'aarch64-unknown-linux-gnu', 'lite', 'demo', 100, 'hash_rev2', 'github.com/acme/demo/v1.0.0/packages/r2/demo.gzl', 2)`,
      );
      await pg.pool.query(
        `INSERT INTO package_lineage (repo, tag, source_sha256)
         VALUES ('github.com/acme/demo', 'v1.0.0', 'hash_rev2')`,
      );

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
      const testEnv = attachTestPool({ ...pg.env, BUCKET: bucket, MIRROR: mirror }, pg.pool);

      // Submit stale revision 1 report
      const outcome = await reportInfected(
        testEnv,
        { repo: "github.com/acme/demo", tag: "v1.0.0", revision: 1 },
        JSON.stringify({ engine: "ClamAV" }),
        "malware scan failed",
      );

      assert.equal(outcome.matched, false);
      assert.equal(outcome.quarantinedCount, 0);
      assert.equal(deletedR2Keys.length, 0);

      const infectedCount = (await pg.pool.query<{ n: number }>("SELECT count(*) AS n FROM infected")).rows[0]!;
      assert.equal(infectedCount.n, 0);

      const rel = (
        await pg.pool.query<{ status: string; scan: string | null; revision: number }>(
          "SELECT status, scan, revision FROM releases WHERE repo = 'github.com/acme/demo' AND tag = 'v1.0.0'",
        )
      ).rows[0]!;
      assert.equal(rel.status, "ready");
      assert.equal(rel.scan, null);
      assert.equal(rel.revision, 2);
    } finally {
      await pg.close();
    }
  });

  it("setVisibility with keepBlocked=true (curator) refuses to restore or clear active takedown on unpublished gizlet", async () => {
    const pg = await makePgTestDb();
    try {
      const now = new Date();
      await pg.pool.query(
        `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, latest_tag, version, visibility, visibility_locked, created_at, updated_at, checked_at)
         VALUES ('github.com/acme/takedown-app', 'acme', 'takedown-app', 'td', 'TD', 'app', 'game', 'v1.0.0', '1.0.0', 'unpublished', true, $1, $1, $1)`,
        [now],
      );
      await pg.pool.query(
        `INSERT INTO takedowns (repo, owner_key, kind, visibility, reason, created_at)
         VALUES ('github.com/acme/takedown-app', 'github:acme', 'dmca', 'unpublished', 'DMCA', $1)`,
        [now],
      );
      await pg.pool.query(
        `INSERT INTO infringer_strikes (owner_key, strike_count, last_takedown_at) VALUES ('github:acme', 1, $1)`,
        [now],
      );

      const bucket = {
        async list() {
          return { objects: [], truncated: false, delimitedPrefixes: [] };
        },
        async delete() {},
      } as unknown as R2Bucket;

      const testEnv = attachTestPool({ ...pg.env, BUCKET: bucket }, pg.pool);

      for (const targetVis of ["published", "listed", "auto"] as const) {
        const ok = await setVisibility(testEnv, "github.com/acme/takedown-app", targetVis, "curator attempt", {
          keepBlocked: true,
        });
        assert.equal(ok, false, `curator must not be allowed to set visibility=${targetVis} with active takedown`);
      }

      const td = (
        await pg.pool.query<{ reversed_at: Date | null }>("SELECT reversed_at FROM takedowns WHERE repo = 'github.com/acme/takedown-app'")
      ).rows[0]!;
      assert.equal(td.reversed_at, null);
      const strike = (
        await pg.pool.query<{ strike_count: number }>("SELECT strike_count FROM infringer_strikes WHERE owner_key = 'github:acme'")
      ).rows[0]!;
      assert.equal(strike.strike_count, 1);
    } finally {
      await pg.close();
    }
  });

  it("writes and queries dashboard.audit_logs cleanly in isolated dashboard schema", async () => {
    const pg = await makePgTestDb();
    try {
      const req = new Request("https://dashboard.gizlet.io/api/v1/notes", {
        method: "POST",
        headers: { "cf-connecting-ip": "203.0.113.5", "user-agent": "unit-test" },
      });
      const id = await writeAudit(
        pg.env,
        req,
        { userId: "usr_1", email: "op@gizlet.test", actorType: "session", roles: ["admin"] },
        {
          action: "note.create",
          targetType: "note",
          targetId: "gizlet:github.com/acme/demo",
          before: null,
          after: { id: 42, body: "Verified" },
          reason: "check",
        },
      );
      assert.ok(id > 0);
      const { logs, more } = await listAuditLogs(pg.env, { action: "note.create" });
      assert.equal(more, false);
      assert.equal(logs.length, 1);
      assert.equal(logs[0]!.id, id);
      assert.deepEqual(logs[0]!.actor_roles, ["admin"]);
      assert.equal(logs[0]!.before, null);
      assert.deepEqual(logs[0]!.after, { id: 42, body: "Verified" });
      assert.equal(logs[0]!.ip, "203.0.113.5");
    } finally {
      await pg.close();
    }
  });

  it("serializes takedown strike recount and reversal under concurrent owner mutations", async () => {
    const pg = await makePgTestDb();
    try {
      const now = new Date();
      for (const name of ["app-a", "app-b", "app-c"]) {
        await pg.pool.query(
          `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, latest_tag, version, visibility, created_at, updated_at, checked_at)
           VALUES ($1, 'acme', $2, $2, $2, 'app', 'game', 'v1.0.0', '1.0.0', 'listed', $3, $3, $3)`,
          [`github.com/acme/${name}`, name, now],
        );
      }
      const results = await Promise.all(
        ["app-a", "app-b", "app-c"].map((name) =>
          recordTakedown(
            pg.env,
            { repo: `github.com/acme/${name}`, owner: "acme" },
            { kind: "dmca", visibility: "unpublished", claimant: "Rights", reference: `ref-${name}`, reason: "DMCA", actor: "admin" },
          ),
        ),
      );
      const strikeRow = (
        await pg.pool.query<{ strike_count: number; blocked_at: Date | null }>(
          "SELECT strike_count, blocked_at FROM infringer_strikes WHERE owner_key = 'github:acme'",
        )
      ).rows[0]!;
      assert.equal(strikeRow.strike_count, 3);
      assert.ok(strikeRow.blocked_at !== null, "3 active DMCA strikes must mark owner as repeat infringer");

      const rev = await reverseTakedownById(pg.env, results[0]!.id, "counter-notice");
      assert.ok(rev);
      assert.equal(rev.strikeCount, 2);
      assert.equal(rev.repeatInfringer, false);
    } finally {
      await pg.close();
    }
  });

  it("serializes concurrent setFeatured replacements without leaving duplicate or merged rows", async () => {
    const pg = await makePgTestDb();
    try {
      const now = new Date();
      const postIds: number[] = [];
      for (const slug of ["p1", "p2", "p3", "p4"]) {
        const row = (
          await pg.pool.query<{ id: number }>(
            `INSERT INTO blog_posts (slug, title, summary, body, source_locale, translation_key, category, tags, format, revision, created_at, updated_at, created_by, updated_by)
             VALUES ($1, $1, '', '', 'en', 'k', 'news', ARRAY[]::text[], 'markdown', 1, $2, $2, 'admin', 'admin') RETURNING id`,
            [slug, now],
          )
        ).rows[0]!;
        postIds.push(Number(row.id));
      }
      const listA = [postIds[0]!, postIds[1]!];
      const listB = [postIds[2]!, postIds[3]!];
      await Promise.all([setFeatured(pg.env, listA), setFeatured(pg.env, listB)]);
      const rows = (
        await pg.pool.query<{ post_id: number; position: number }>(
          "SELECT post_id, position FROM blog_featured ORDER BY position, post_id",
        )
      ).rows;
      const finalIds = rows.map((r) => Number(r.post_id));
      const positions = rows.map((r) => Number(r.position));
      assert.deepEqual(positions, [0, 1]);
      assert.ok(
        JSON.stringify(finalIds) === JSON.stringify(listA) || JSON.stringify(finalIds) === JSON.stringify(listB),
        `expected exact atomic replacement (either ${listA} or ${listB}), got ${finalIds}`,
      );
    } finally {
      await pg.close();
    }
  });

  it("serializes concurrent short-link replacements for the same gizlet", async () => {
    const pg = await makePgTestDb();
    try {
      const now = new Date();
      await pg.pool.query(
        `INSERT INTO gizlets (repo, owner, name_repo, repository_id, app_id, name, kind, category, latest_tag, version, visibility, created_at, updated_at, checked_at)
         VALUES ('github.com/acme/link-app', 'acme', 'link-app', 777, 'link-app', 'LinkApp', 'app', 'game', 'v1.0.0', '1.0.0', 'listed', $1, $1, $1)`,
        [now],
      );
      const g = { repo: "github.com/acme/link-app", repository_id: 777 };
      const [r1, r2] = await Promise.all([
        claimLink(pg.env, g, "slug-one", null, true),
        claimLink(pg.env, g, "slug-two", null, true),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      const active = (
        await pg.pool.query<{ id: string }>("SELECT id FROM links WHERE repo = $1 AND expires_at IS NULL", [g.repo])
      ).rows;
      const held = (
        await pg.pool.query<{ id: string }>("SELECT id FROM links WHERE repo = $1 AND expires_at IS NOT NULL", [g.repo])
      ).rows;
      assert.equal(active.length, 1);
      assert.equal(held.length, 1);
    } finally {
      await pg.close();
    }
  });

  it("reportInfected deletes current revision release assets prefix and recorded asset objects", async () => {
    const pg = await makePgTestDb();
    try {
      const now = new Date();
      await pg.pool.query(
        `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, latest_tag, stable_tag, version, visibility, created_at, updated_at, checked_at)
         VALUES ('github.com/acme/asset-app', 'acme', 'asset-app', 'asset-app', 'AssetApp', 'app', 'game', 'v1.0.0', 'v1.0.0', '1.0.0', 'listed', $1, $1, $1)`,
        [now],
      );
      await pg.pool.query(
        `INSERT INTO releases (repo, tag, version, status, revision, spec_json, mirrored, published_at, updated_at, scan, source)
         VALUES ('github.com/acme/asset-app', 'v1.0.0', '1.0.0', 'ready', 2, '{}'::jsonb, true, $1, $1, NULL, 'github')`,
        [now],
      );
      await pg.pool.query(
        `INSERT INTO packages (repo, tag, file, target, tier, entry, size, sha256, object, revision)
         VALUES ('github.com/acme/asset-app', 'v1.0.0', 'app.gzl', 'aarch64-unknown-linux-gnu', 'lite', 'app', 100, 'pkg_hash', 'github.com/acme/asset-app/v1.0.0/packages/r2/app.gzl', 2)`,
      );
      await pg.pool.query(
        `INSERT INTO release_assets (repo, tag, name, mount, file, size, sha256, object, revision)
         VALUES ('github.com/acme/asset-app', 'v1.0.0', 'audio', 'assets/audio', 'audio.gzla', 200, 'asset_hash', 'github.com/acme/asset-app/v1.0.0/assets/r2/audio.gzla', 2)`,
      );

      const stored = new Set([
        "github.com/acme/asset-app/v1.0.0/packages/r2/app.gzl",
        "github.com/acme/asset-app/v1.0.0/assets/r2/audio.gzla",
        "github.com/acme/asset-app/v1.0.0/assets/r2/extra.gzla",
      ]);
      const deletedR2Keys: string[] = [];
      const bucket = {
        async list({ prefix }: { prefix?: string } = {}) {
          const objects = [...stored]
            .filter((k) => !prefix || k.startsWith(prefix))
            .map((key) => ({ key }));
          return { objects, truncated: false, delimitedPrefixes: [] };
        },
        async delete(keys: string | string[]) {
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            deletedR2Keys.push(k);
            stored.delete(k);
          }
        },
      } as unknown as R2Bucket;

      const mirror = { async send() {} } as unknown as Queue;
      const testEnv = attachTestPool({ ...pg.env, BUCKET: bucket, MIRROR: mirror }, pg.pool);

      const outcome = await reportInfected(
        testEnv,
        { repo: "github.com/acme/asset-app", tag: "v1.0.0", revision: 2 },
        JSON.stringify({ engine: "ClamAV" }),
        "malware detected",
      );
      assert.equal(outcome.matched, true);
      assert.equal(stored.size, 0, `expected all infected package and asset objects deleted, remaining: ${[...stored]}`);
      assert.ok(deletedR2Keys.includes("github.com/acme/asset-app/v1.0.0/assets/r2/audio.gzla"));
      assert.ok(deletedR2Keys.includes("github.com/acme/asset-app/v1.0.0/assets/r2/extra.gzla"));
    } finally {
      await pg.close();
    }
  });

  it("setGizletAwesome toggles awesome atomically, marks explore facets dirty, rejects runtimes, and leaves marks/score/fame untouched", async () => {
    const pg = await makePgTestDb();
    try {
      const now = new Date("2026-12-01T00:00:00.000Z");
      const epoch = new Date(0);
      await pg.pool.query(
        `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, latest_tag, version, visibility, marks, score, flame, created_at, updated_at, checked_at)
         VALUES
           ('github.com/acme/great-app', 'acme', 'great-app', 'great-app', 'Great App', 'app', 'game', 'v1.0.0', '1.0.0', 'listed', ARRAY['scanned']::text[], 88, 1234, $1, $1, $1),
           ('github.com/acme/rt', 'acme', 'rt', 'rt', 'Runtime', 'runtime', 'app', 'v1.0.0', '1.0.0', 'published', ARRAY[]::text[], 50, 0, $1, $1, $1)`,
        [now],
      );
      await pg.pool.query(`UPDATE system_state SET updated_at = $1 WHERE key = 'explore_facets_dirty'`, [epoch]);

      const readDirty = async () =>
        new Date(
          (await pg.pool.query<{ updated_at: Date | string }>(
            `SELECT updated_at FROM system_state WHERE key = 'explore_facets_dirty'`,
          )).rows[0]!.updated_at,
        ).getTime();

      // Missing and runtime repos are rejected without dirtying facets
      assert.deepEqual(await setGizletAwesome(pg.env, "github.com/acme/missing", true), { status: "not_found" });
      assert.deepEqual(await setGizletAwesome(pg.env, "github.com/acme/rt", true), { status: "runtime" });
      assert.deepEqual(await setGizletAwesome(pg.env, "github.com/acme/rt", false), { status: "runtime" });
      assert.equal(await readDirty(), 0);

      // false -> true
      const setRes = await setGizletAwesome(pg.env, "github.com/acme/great-app", true);
      assert.equal(setRes.status, "ok");
      assert.equal(setRes.before, false);
      assert.equal(setRes.changed, true);
      assert.equal(setRes.gizlet.awesome, true);
      assert.deepEqual(setRes.gizlet.marks, ["scanned"]);
      assert.equal(setRes.gizlet.score, 88);
      assert.equal(setRes.gizlet.flame, 1234);
      assert.equal(new Date(setRes.gizlet.updated_at).toISOString(), now.toISOString());
      assert.ok((await readDirty()) > 0);

      // Idempotent true -> true does not bump dirty watermark
      await pg.pool.query(`UPDATE system_state SET updated_at = $1 WHERE key = 'explore_facets_dirty'`, [epoch]);
      const noopRes = await setGizletAwesome(pg.env, "github.com/acme/great-app", true);
      assert.equal(noopRes.status, "ok");
      assert.equal(noopRes.before, true);
      assert.equal(noopRes.changed, false);
      assert.equal(await readDirty(), 0);

      // true -> false
      const clearRes = await setGizletAwesome(pg.env, "github.com/acme/great-app", false);
      assert.equal(clearRes.status, "ok");
      assert.equal(clearRes.before, true);
      assert.equal(clearRes.changed, true);
      assert.equal(clearRes.gizlet.awesome, false);
      assert.ok((await readDirty()) > 0);

      // No rows written to fame_records, fame_events, or marks
      assert.equal((await pg.pool.query<{ n: number }>("SELECT count(*) AS n FROM fame_records")).rows[0]!.n, 0);
      assert.equal((await pg.pool.query<{ n: number }>("SELECT count(*) AS n FROM fame_events")).rows[0]!.n, 0);
      assert.equal((await pg.pool.query<{ n: number }>("SELECT count(*) AS n FROM marks")).rows[0]!.n, 0);
    } finally {
      await pg.close();
    }
  });

  it("shows curators every Hero in Fame order, including those beyond 200", async () => {
    const pg = await makePgTestDb();
    try {
      await pg.pool.query(
        `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, latest_tag, version, visibility, hero, flame, created_at, updated_at, checked_at)
         SELECT 'github.com/acme/card-' || n, 'acme', 'card-' || n, 'dev.acme.card-' || n, 'Card ' || n,
                'app', 'game', 'v1.0.0', '1.0.0', 'listed', true, n, now(), now(), now()
           FROM generate_series(1, 201) AS n`,
      );
      const env = Object.assign(pg.env, { ADMIN_TOKEN: crypto.randomUUID() });
      const response = await app.fetch(new Request("https://dashboard.gizlet.io/api/v1/featured", {
        headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
      }), env as unknown as Env, { waitUntil() {}, passThroughOnException() {}, props: {} });
      assert.equal(response.status, 200);
      const { hero } = await response.json() as { hero: { repo: string }[] };
      assert.equal(hero.length, 201);
      assert.equal(hero[0]?.repo, "github.com/acme/card-201");
      assert.equal(hero.at(-1)?.repo, "github.com/acme/card-1");
    } finally {
      await pg.close();
    }
  });

  it("setGizletHero toggles hero atomically without touching awesome, marks, score, or fame", async () => {
    const pg = await makePgTestDb();
    try {
      const now = new Date("2026-12-01T00:00:00.000Z");
      const epoch = new Date(0);
      await pg.pool.query(
        `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, latest_tag, version, visibility, awesome, marks, score, flame, created_at, updated_at, checked_at)
         VALUES
           ('github.com/acme/hero-app', 'acme', 'hero-app', 'hero-app', 'Hero App', 'app', 'game', 'v1.0.0', '1.0.0', 'listed', false, ARRAY['scanned']::text[], 88, 1234, $1, $1, $1),
           ('github.com/acme/rt', 'acme', 'rt', 'rt', 'Runtime', 'runtime', 'app', 'v1.0.0', '1.0.0', 'published', false, ARRAY[]::text[], 50, 0, $1, $1, $1)`,
        [now],
      );
      await pg.pool.query(`UPDATE system_state SET updated_at = $1 WHERE key = 'explore_facets_dirty'`, [epoch]);

      const readDirty = async () =>
        new Date(
          (await pg.pool.query<{ updated_at: Date | string }>(
            `SELECT updated_at FROM system_state WHERE key = 'explore_facets_dirty'`,
          )).rows[0]!.updated_at,
        ).getTime();

      assert.deepEqual(await setGizletHero(pg.env, "github.com/acme/missing", true), { status: "not_found" });
      assert.deepEqual(await setGizletHero(pg.env, "github.com/acme/rt", true), { status: "runtime" });
      assert.deepEqual(await setGizletHero(pg.env, "github.com/acme/rt", false), { status: "runtime" });
      assert.equal(await readDirty(), 0);

      const setRes = await setGizletHero(pg.env, "github.com/acme/hero-app", true);
      assert.equal(setRes.status, "ok");
      assert.equal(setRes.before, false);
      assert.equal(setRes.changed, true);
      assert.equal(setRes.gizlet.hero, true);
      assert.equal(setRes.gizlet.awesome, false);
      assert.deepEqual(setRes.gizlet.marks, ["scanned"]);
      assert.equal(setRes.gizlet.score, 88);
      assert.equal(setRes.gizlet.flame, 1234);
      assert.equal(new Date(setRes.gizlet.updated_at).toISOString(), now.toISOString());
      assert.ok((await readDirty()) > 0);

      await pg.pool.query(`UPDATE system_state SET updated_at = $1 WHERE key = 'explore_facets_dirty'`, [epoch]);
      const noopRes = await setGizletHero(pg.env, "github.com/acme/hero-app", true);
      assert.equal(noopRes.status, "ok");
      assert.equal(noopRes.before, true);
      assert.equal(noopRes.changed, false);
      assert.equal(await readDirty(), 0);

      const clearRes = await setGizletHero(pg.env, "github.com/acme/hero-app", false);
      assert.equal(clearRes.status, "ok");
      assert.equal(clearRes.before, true);
      assert.equal(clearRes.changed, true);
      assert.equal(clearRes.gizlet.hero, false);
      assert.equal(clearRes.gizlet.awesome, false);
      assert.ok((await readDirty()) > 0);

      assert.equal((await pg.pool.query<{ n: number }>("SELECT count(*) AS n FROM fame_records")).rows[0]!.n, 0);
      assert.equal((await pg.pool.query<{ n: number }>("SELECT count(*) AS n FROM fame_events")).rows[0]!.n, 0);
      assert.equal((await pg.pool.query<{ n: number }>("SELECT count(*) AS n FROM marks")).rows[0]!.n, 0);
    } finally {
      await pg.close();
    }
  });

  it("filters exclusive installer/launcher shelves, supports awesome curation on installers and ROM shells, and returns permissions", async () => {
    const pg = await makePgTestDb();
    try {
      const now = new Date();
      await pg.pool.query(
        `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, platform, tags, permissions, latest_tag, stable_tag, version, visibility, publish, awesome, hero, flame, created_at, updated_at, checked_at)
         VALUES
           ('github.com/gizlet/installer-nes', 'gizlet', 'installer-nes', 'io.gizlet.installer-nes', 'NES Installer', 'app', 'app', 'native', ARRAY['installer']::text[], ARRAY['apps.read','apps.launch','assets.scan','store.install']::text[], 'v0.1.0', 'v0.1.0', '0.1.0', 'listed', true, false, false, 400, $1, $1, $1),
           ('github.com/gizlet/shelf-launcher', 'gizlet', 'shelf-launcher', 'io.gizlet.shelf-launcher', 'Shelf Launcher', 'app', 'app', 'native', ARRAY['launcher']::text[], ARRAY['apps.read','apps.launch']::text[], 'v0.4.0', 'v0.4.0', '0.4.0', 'listed', true, true, false, 350, $1, $1, $1),
           ('github.com/gizlet/plain-app', 'gizlet', 'plain-app', 'io.gizlet.plain-app', 'Plain App', 'app', 'app', 'native', ARRAY['utility']::text[], ARRAY[]::text[], 'v1.0.0', 'v1.0.0', '1.0.0', 'listed', true, false, false, 200, $1, $1, $1),
           ('github.com/gizlet/nes-mario', 'gizlet', 'nes-mario', 'io.gizlet.nes-mario', 'NES Shell', 'app', 'game', 'nes', ARRAY['platformer']::text[], ARRAY[]::text[], 'v1.0.0', 'v1.0.0', '1.0.0', 'listed', true, true, false, 150, $1, $1, $1),
           ('github.com/retro/pm-game', 'retro', 'pm-game', 'dev.retro.pm-game', 'PM Game', 'app', 'game', 'portmaster', ARRAY['action']::text[], ARRAY[]::text[], 'v1.0.0', 'v1.0.0', '1.0.0', 'listed', true, false, false, 120, $1, $1, $1)`,
        [now],
      );
      for (const [repo, tag] of [
        ["github.com/gizlet/installer-nes", "v0.1.0"],
        ["github.com/gizlet/shelf-launcher", "v0.4.0"],
        ["github.com/gizlet/plain-app", "v1.0.0"],
        ["github.com/gizlet/nes-mario", "v1.0.0"],
        ["github.com/retro/pm-game", "v1.0.0"],
      ]) {
        await pg.pool.query(
          `INSERT INTO releases (repo, tag, version, status, revision, spec_json, mirrored, published_at, updated_at, source)
           VALUES ($1, $2, '1.0.0', 'ready', 1, '{}'::jsonb, true, $3, $3, 'github')`,
          [repo, tag, now],
        );
      }

      const env = Object.assign(pg.env, {
        DASHBOARD_ORIGIN: "https://dashboard.gizlet.io",
        ADMIN_TOKEN: crypto.randomUUID(),
        DL_ORIGIN: "https://dl.gizlet.io",
      });
      const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} };
      const req = (path: string, method = "GET") =>
        app.fetch(
          new Request(`https://dashboard.gizlet.io${path}`, {
            method,
            headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
          }),
          env as unknown as Env,
          ctx,
        );

      // shelf=installer, category=installer, subcategory=installer all isolate the installer shelf
      for (const qs of ["shelf=installer", "category=installer", "subcategory=installer"]) {
        const res = await req(`/api/v1/gizlets?${qs}`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          gizlets: { repo: string; shelf: string; subcategories: string[]; permissions: string[] }[];
        };
        assert.deepEqual(body.gizlets.map((g) => g.repo), ["github.com/gizlet/installer-nes"]);
        assert.equal(body.gizlets[0]?.shelf, "installer");
        assert.deepEqual(body.gizlets[0]?.subcategories, ["installer"]);
        assert.deepEqual(body.gizlets[0]?.permissions, ["apps.read", "apps.launch", "assets.scan", "store.install"]);
      }

      // shelf=app excludes both installer and launcher; platform=native excludes exclusive shelves unless requested
      const appRes = await (await req("/api/v1/gizlets?shelf=app")).json() as { gizlets: { repo: string }[] };
      assert.deepEqual(appRes.gizlets.map((g) => g.repo), ["github.com/gizlet/plain-app"]);

      const nativeRes = await (await req("/api/v1/gizlets?platform=native")).json() as { gizlets: { repo: string }[] };
      assert.deepEqual(nativeRes.gizlets.map((g) => g.repo), ["github.com/gizlet/plain-app"]);

      const nativeInstRes = await (await req("/api/v1/gizlets?shelf=installer&platform=native")).json() as { gizlets: { repo: string }[] };
      assert.deepEqual(nativeInstRes.gizlets.map((g) => g.repo), ["github.com/gizlet/installer-nes"]);

      // Legacy portmaster packages remain readable and queryable by platform
      const pmRes = await (await req("/api/v1/gizlets?platform=portmaster")).json() as {
        gizlets: { repo: string; platform: string; shelf: string }[];
      };
      assert.deepEqual(pmRes.gizlets.map((g) => g.repo), ["github.com/retro/pm-game"]);
      assert.equal(pmRes.gizlets[0]?.platform, "portmaster");
      assert.equal(pmRes.gizlets[0]?.shelf, "game");

      // Operator workflow: set awesome=false on ROM shell and awesome=true on installer-* app
      const clearRom = await req("/api/v1/gizlets/github.com/gizlet/nes-mario/awesome", "DELETE");
      assert.equal(clearRom.status, 200);
      const setInst = await req("/api/v1/gizlets/github.com/gizlet/installer-nes/awesome", "PUT");
      assert.equal(setInst.status, 200);

      // /api/v1/featured?shelf=installer previews installer default ranking and curated awesome picks
      const featInstRes = await req("/api/v1/featured?shelf=installer");
      assert.equal(featInstRes.status, 200);
      const featInst = (await featInstRes.json()) as {
        shelf: string | null;
        gizlets: { repo: string; shelf: string; awesome: boolean }[];
        awesome: { repo: string; shelf: string }[];
        awesome_by_shelf: Record<string, number>;
        listed_by_shelf: Record<string, number>;
      };
      assert.equal(featInst.shelf, "installer");
      assert.deepEqual(featInst.gizlets.map((g) => g.repo), ["github.com/gizlet/installer-nes"]);
      assert.equal(featInst.gizlets[0]?.awesome, true);
      assert.deepEqual(featInst.awesome.map((g) => g.repo), ["github.com/gizlet/installer-nes"]);
      assert.equal(featInst.awesome_by_shelf.installer, 1);
      assert.equal(featInst.awesome_by_shelf.launcher, 1);
      assert.equal(featInst.awesome_by_shelf.game, 0);
      assert.equal(featInst.listed_by_shelf.installer, 1);
      assert.equal(featInst.listed_by_shelf.game, 2);

      // Invalid shelf/category/platform/subcategory filters return 400
      for (const bad of [
        "/api/v1/gizlets?shelf=bogus",
        "/api/v1/gizlets?category=bogus",
        "/api/v1/gizlets?platform=bad_plat!",
        "/api/v1/gizlets?subcategory=bad_sub!",
        "/api/v1/featured?shelf=runtime",
        "/api/v1/featured?shelf=bogus",
      ]) {
        const res = await req(bad);
        assert.equal(res.status, 400, `expected 400 for ${bad}`);
      }

      // Object.prototype key names in tags or ?subcategory= do not leak inherited properties
      await pg.pool.query(
        `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, platform, tags, permissions, latest_tag, stable_tag, version, visibility, publish, awesome, hero, flame, created_at, updated_at, checked_at)
         VALUES ('github.com/gizlet/proto-tags', 'gizlet', 'proto-tags', 'io.gizlet.proto-tags', 'Proto Tags', 'app', 'app', 'native', ARRAY['__proto__','constructor']::text[], ARRAY[]::text[], 'v1.0.0', 'v1.0.0', '1.0.0', 'listed', true, false, false, 10, $1, $1, $1)`,
        [now],
      );
      const ctorRes = await req("/api/v1/gizlets?subcategory=constructor");
      assert.equal(ctorRes.status, 200);
      const ctorBody = (await ctorRes.json()) as {
        gizlets: { repo: string; subcategories: unknown[] }[];
      };
      assert.deepEqual(ctorBody.gizlets.map((g) => g.repo), ["github.com/gizlet/proto-tags"]);
      assert.deepEqual(ctorBody.gizlets[0]?.subcategories, ["__proto__", "constructor"]);
    } finally {
      await pg.close();
    }
  });

  it("READ_ONLY_MAINTENANCE=1 rejects non-GET/HEAD requests to /api/* with 503 while allowing GET", async () => {
    const env = { READ_ONLY_MAINTENANCE: "1" } as unknown as Env;

    const getRes = await app.fetch(new Request("https://dashboard.gizlet.io/api/v1/healthz", { method: "GET" }), env);
    assert.equal(getRes.status, 200);

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await app.fetch(
        new Request("https://dashboard.gizlet.io/api/v1/notes", { method }),
        env,
      );
      assert.equal(res.status, 503, `expected 503 for ${method}`);
      const body = (await res.json()) as { error: { code: string; message: string } };
      assert.deepEqual(body, {
        error: { code: "maintenance", message: "Service is in brief read-only maintenance" },
      });
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("access-control-allow-origin"), null);
    }
  });
});

it("quality retry returns 409 for a replaced job and keeps dry runs independent", async () => {
  const pg = await makePgTestDb();
  try {
    await pg.pool.query(`INSERT INTO gizlets (repo,owner,name_repo,app_id,name,created_at,updated_at,checked_at)
      VALUES ('github.com/acme/demo','acme','demo','demo','Demo',now(),now(),now())`);
    await pg.pool.query(`INSERT INTO releases (repo,tag,version,status,revision,spec_json,mirrored,published_at,updated_at)
      VALUES ('github.com/acme/demo','v1','1.0.0','ready',1,'{}',true,now(),now())`);
    await pg.pool.query(`INSERT INTO packages (repo,tag,file,target,tier,entry,size,sha256,object,revision)
      VALUES ('github.com/acme/demo','v1','demo.gzl','aarch64-unknown-linux-gnu','lite','demo',100,'abc','demo',1)`);
    await pg.pool.query(`INSERT INTO gizlet_review_jobs(id,repo,tag,revision,file,target,tier,sha256,source,dry_run,status)
      SELECT sample.id,'github.com/acme/demo','v1',1,'demo.gzl','aarch64-unknown-linux-gnu','lite','abc','manual',sample.trial,sample.status
      FROM (VALUES ('failed',false,'failed'), ('current',false,'queued'), ('trial',true,'failed')) AS sample(id,trial,status)`);
    const sent: string[] = [];
    const env = Object.assign(pg.env, { DASHBOARD_ORIGIN: "https://dashboard.gizlet.io", ADMIN_TOKEN: crypto.randomUUID(), QUALITY: { async send(job: { id: string }) { sent.push(job.id); } } });
    const retry = (job: string) => app.fetch(new Request(`https://dashboard.gizlet.io/api/v1/quality/jobs/${job}/retry`, {
      method: 'POST', headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}`, 'Content-Type': 'application/json' }, body: '{}',
    }), env as unknown as Env, { waitUntil() {}, passThroughOnException() {}, props: {} });
    const stale = await retry('failed');
    assert.equal(stale.status, 409);
    assert.deepEqual(sent, []);
    assert.equal((await pg.pool.query("SELECT status FROM gizlet_review_jobs WHERE id='failed'")).rows[0].status, 'failed');
    assert.equal((await retry('trial')).status, 202);
    assert.deepEqual(sent, ['trial']);
    assert.equal((await retry('trial')).status, 409);
    assert.deepEqual(sent, ['trial']);
  } finally { await pg.close(); }
});

it("per-gizlet app package limit enforces admin RBAC, rejects runtimes, and writes audit logs", async () => {
  const pg = await makePgTestDb();
  try {
    const now = new Date();
    await pg.pool.query(
      `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, created_at, updated_at, checked_at)
       VALUES
        ('github.com/gizlet/supertux', 'gizlet', 'supertux', 'io.gizlet.supertux', 'SuperTux', 'app', $1, $1, $1),
        ('github.com/gizlet/runtime-pm', 'gizlet', 'runtime-pm', 'io.gizlet.runtime-pm', 'PM Runtime', 'runtime', $1, $1, $1)`,
      [now],
    );
    const adminToken = crypto.randomUUID();
    const env = Object.assign(pg.env, { DASHBOARD_ORIGIN: "https://dashboard.gizlet.io", ADMIN_TOKEN: adminToken }) as unknown as Env;
    const put = (repo: string, body: unknown) =>
      app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/gizlets/${repo}/app-package-limit`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        env,
        { waitUntil() {}, passThroughOnException() {}, props: {} },
      );

    assert.equal((await put("github.com/gizlet/supertux", { limit_mib: 0 })).status, 400);
    assert.equal((await put("github.com/gizlet/runtime-pm", { limit_mib: 512 })).status, 400);

    const setRes = await put("github.com/gizlet/supertux", { limit_mib: 512 });
    assert.equal(setRes.status, 200);
    assert.deepEqual(await setRes.json(), { repo: "github.com/gizlet/supertux", app_package_limit_mib: 512 });
    assert.equal(
      Number((await pg.pool.query("SELECT app_package_limit_bytes FROM gizlets WHERE repo = $1", ["github.com/gizlet/supertux"])).rows[0].app_package_limit_bytes),
      512 * 1024 * 1024,
    );

    const clearRes = await put("github.com/gizlet/supertux", { limit_mib: null });
    assert.equal(clearRes.status, 200);
    assert.deepEqual(await clearRes.json(), { repo: "github.com/gizlet/supertux", app_package_limit_mib: null });
    assert.equal(
      (await pg.pool.query("SELECT app_package_limit_bytes FROM gizlets WHERE repo = $1", ["github.com/gizlet/supertux"])).rows[0].app_package_limit_bytes,
      null,
    );

    const audits = await pg.pool.query(
      "SELECT action, target_id FROM dashboard.audit_logs WHERE action = 'gizlet.app_package_limit' ORDER BY id ASC",
    );
    assert.equal(audits.rows.length, 2);
  } finally {
    await pg.close();
  }
});

it("marking a quarantined GitHub stable release clean promotes stable_tag and latest_tag without promoting dev tags", async () => {
  const pg = await makePgTestDb();
  try {
    const oldDate = new Date(Date.now() - 86_400_000);
    const newDate = new Date();
    await pg.pool.query(
      `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, latest_tag, stable_tag, version, visibility, created_at, updated_at, checked_at)
       VALUES ('github.com/gizlet/runtime-pm', 'gizlet', 'runtime-pm', 'io.gizlet.runtime-pm', 'PM Runtime', 'runtime', 'v0.2.2', 'v0.2.2', '0.2.2', 'listed', $1, $1, $1)`,
      [oldDate],
    );
    await pg.pool.query(
      `INSERT INTO releases (repo, tag, version, status, source, revision, error, spec_json, mirrored, published_at, updated_at, scan)
       VALUES
        ('github.com/gizlet/runtime-pm', 'v0.2.2', '0.2.2', 'ready', 'github', 1, NULL, '{}'::jsonb, true, $1, $1, 'clean'),
        ('github.com/gizlet/runtime-pm', 'v0.2.3-dev.50', '0.2.3-dev.50', 'quarantined', 'github', 1, 'awaiting security review', '{}'::jsonb, true, $2, $2, 'review'),
        ('github.com/gizlet/runtime-pm', 'v0.2.3', '0.2.3', 'quarantined', 'github', 1, 'awaiting security review', '{}'::jsonb, true, $2, $2, 'review')`,
      [oldDate, newDate],
    );
    const adminToken = crypto.randomUUID();
    const env = Object.assign(pg.env, { DASHBOARD_ORIGIN: "https://dashboard.gizlet.io", ADMIN_TOKEN: adminToken }) as unknown as Env;
    const markClean = (tag: string) =>
      app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/gizlets/github.com/gizlet/runtime-pm/releases/${tag}/scan`, {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ result: "clean", revision: 1, engine: "manual", note: "bash false positive" }),
        }),
        env,
        { waitUntil() {}, passThroughOnException() {}, props: {} },
      );

    // Approving a prerelease dev tag marks it ready without moving stable_tag or latest_tag off ready stable v0.2.2.
    const devRes = await markClean("v0.2.3-dev.50");
    assert.equal(devRes.status, 200);
    let g = (await pg.pool.query("SELECT stable_tag, previous_stable_tag, latest_tag, version FROM gizlets WHERE repo = $1", ["github.com/gizlet/runtime-pm"])).rows[0];
    assert.deepEqual(g, { stable_tag: "v0.2.2", previous_stable_tag: null, latest_tag: "v0.2.2", version: "0.2.2" });

    // Approving the newer stable release promotes stable_tag, previous_stable_tag, latest_tag, version, and scanned mark.
    const stableRes = await markClean("v0.2.3");
    assert.equal(stableRes.status, 200);
    const stableJson = (await stableRes.json()) as { status: string; marks: string[] };
    assert.equal(stableJson.status, "ready");
    assert.deepEqual(stableJson.marks, ["scanned"]);
    g = (await pg.pool.query("SELECT stable_tag, previous_stable_tag, latest_tag, version FROM gizlets WHERE repo = $1", ["github.com/gizlet/runtime-pm"])).rows[0];
    assert.deepEqual(g, { stable_tag: "v0.2.3", previous_stable_tag: "v0.2.2", latest_tag: "v0.2.3", version: "0.2.3" });

    // Concurrent scan-clean, rescan, and requeue on the same repo serialize cleanly under release:ptr:<repo>.
    const rescanReq = app.fetch(
      new Request("https://dashboard.gizlet.io/api/v1/gizlets/github.com/gizlet/runtime-pm/releases/v0.2.3/rescan", {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: "{}",
      }),
      env,
      { waitUntil() {}, passThroughOnException() {}, props: {} },
    );
    const requeueEnv = Object.assign(env, { MIRROR: { async send() {} } }) as unknown as Env;
    const requeueReq = app.fetch(
      new Request("https://dashboard.gizlet.io/api/v1/gizlets/github.com/gizlet/runtime-pm/releases/v0.2.3/requeue", {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: "{}",
      }),
      requeueEnv,
      { waitUntil() {}, passThroughOnException() {}, props: {} },
    );
    const [r1, r2, r3] = await Promise.all([markClean("v0.2.3"), rescanReq, requeueReq]);
    assert.ok([200, 409].includes(r1.status));
    assert.ok([202, 409].includes(r2.status));
    assert.equal(r3.status, 200);
  } finally {
    await pg.close();
  }
});
