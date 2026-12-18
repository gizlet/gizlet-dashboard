import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { Pool } from "pg";
import { backfillRows, freezeLegacyD1, getCutoverStatus, verifyCutoverReady } from "../../scripts/pg.ts";
import { servePGlite } from "../../scripts/pg-server.ts";
import { writeAudit, listAuditLogs } from "../../worker/audit.ts";
import { app } from "../../worker/index.ts";
import { attachTestPool, type PgEnv } from "../../worker/lib/pg.ts";
import { setFeatured } from "../../worker/lib/blog.ts";
import { recordTakedown, reverseTakedownById } from "../../worker/lib/dmca.ts";
import { claimLink } from "../../worker/lib/links.ts";
import { reportInfected, setVisibility } from "../../worker/lib/registry.ts";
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

  it("backfills legacy D1 audit_logs and operator_notes preserving IDs, detects late-write ID collisions, and gates cutover", async () => {
    const pg = await makePgTestDb();
    try {
      await pg.pool.query(
        "CREATE TABLE IF NOT EXISTS dashboard._migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
      );
      const now = Date.now();
      const legacyAudit = {
        id: 42,
        created_at: now,
        actor_user_id: "u1",
        actor_email: "admin@gizlet.io",
        actor_type: "session",
        actor_roles: '["admin","curator"]',
        action: "gizlet.visibility",
        target_type: "gizlet",
        target_id: "github.com/acme/demo",
        before_json: '{"visibility":"published"}',
        after_json: '{"visibility":"listed"}',
        reason: "approved",
        ip: "203.0.113.10",
        user_agent: "Mozilla/5.0",
      };
      const legacyNote = {
        id: 17,
        target_type: "gizlet",
        target_id: "github.com/acme/demo",
        author_user_id: "u1",
        author_name: "Admin",
        body: "Checked license",
        created_at: now,
      };
      const d1RowsByTable: Record<string, Record<string, unknown>[]> = {
        audit_logs: [legacyAudit],
        operator_notes: [legacyNote],
      };
      const installedTriggers = new Set<string>();
      const fakeD1 = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
        if (sql.includes("SELECT 1 AS ok")) return [{ ok: 1 } as unknown as T];
        const createMatch = /CREATE TRIGGER IF NOT EXISTS (\w+)/.exec(sql);
        if (createMatch) {
          installedTriggers.add(createMatch[1]!);
          return [];
        }
        if (sql.includes("FROM sqlite_master")) {
          return [...installedTriggers].map((name) => ({ name }) as unknown as T);
        }
        const tbl = sql.includes("operator_notes") ? "operator_notes" : "audit_logs";
        const afterId = Number(params[0] ?? 0);
        const limit = Number(params[1] ?? 500);
        return d1RowsByTable[tbl]!
          .filter((r) => Number(r.id) > afterId)
          .sort((a, b) => Number(a.id) - Number(b.id))
          .slice(0, limit) as unknown as T[];
      };

      assert.equal(await getCutoverStatus(pg.pool, fakeD1), "pending");

      // Before backfill: verifyCutoverReady must block deployment
      await assert.rejects(
        () => verifyCutoverReady(pg.pool, fakeD1),
        /backfill incomplete/,
      );

      // Backfill legacy rows with explicit IDs, JSON roles, and actual operator_notes columns
      await backfillRows(pg.pool, [legacyAudit], [legacyNote]);

      // After backfill: pre-deploy verifyCutoverReady passes without setting permanent marker
      await verifyCutoverReady(pg.pool, fakeD1, { recordMarker: false });

      // Subsequent Postgres inserts allocate ID > backfilled MAX(id) without colliding
      const nextAudit = (
        await pg.pool.query<{ id: number }>(
          `INSERT INTO dashboard.audit_logs (actor_type, actor_roles, action, target_type, target_id)
           VALUES ('admin_token', '["admin"]'::jsonb, 'note.create', 'gizlet', 'github.com/acme/demo') RETURNING id`,
        )
      ).rows[0]!;
      assert.ok(Number(nextAudit.id) > 42, `expected next audit id > 42, got ${nextAudit.id}`);

      const nextNote = (
        await pg.pool.query<{ id: number }>(
          `INSERT INTO dashboard.operator_notes (target_type, target_id, author_user_id, author_name, body)
           VALUES ('gizlet', 'github.com/acme/demo', 'u1', 'Admin', 'Follow-up') RETURNING id`,
        )
      ).rows[0]!;
      assert.ok(Number(nextNote.id) > 17, `expected next note id > 17, got ${nextNote.id}`);

      // Simulate an un-frozen late D1 write colliding with Postgres's newly allocated ID:
      // even though count and MAX(id) match, row-content parity MUST reject it!
      d1RowsByTable.audit_logs = [
        legacyAudit,
        {
          ...legacyAudit,
          id: Number(nextAudit.id),
          action: "gizlet.block",
          created_at: now + 5000,
        },
      ];
      await assert.rejects(
        () => verifyCutoverReady(pg.pool, fakeD1, { recordMarker: true }),
        /parity mismatch/,
      );

      // Even with matching rows, mark-cutover-complete MUST refuse if legacy D1 is not engine-frozen
      d1RowsByTable.audit_logs = [legacyAudit];
      await assert.rejects(
        () => verifyCutoverReady(pg.pool, fakeD1, { recordMarker: true }),
        /NOT frozen/,
      );

      // Once engine-level freeze triggers are installed, mark-cutover-complete succeeds and records marker
      assert.equal(await freezeLegacyD1(fakeD1), true);
      await verifyCutoverReady(pg.pool, fakeD1, { recordMarker: true });
      assert.equal(await getCutoverStatus(pg.pool, fakeD1), "done");

      // Deleting a note post-cutover does not falsely fail verifyCutoverReady
      await pg.pool.query("DELETE FROM dashboard.operator_notes WHERE id = 17");
      await verifyCutoverReady(pg.pool, fakeD1);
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
