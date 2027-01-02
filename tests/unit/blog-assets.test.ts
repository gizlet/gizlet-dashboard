import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { Pool } from "pg";
import { servePGlite } from "../../scripts/pg-server.ts";
import { app } from "../../worker/index.ts";
import { attachTestPool, type PgEnv } from "../../worker/lib/pg.ts";
import {
  BLOG_ASSET_MAX_BYTES,
  BLOG_POST_ASSET_QUOTA_BYTES,
  blogAssetContentType,
  blogAssetKey,
  blogAssetPath,
  isValidBlogAssetName,
} from "../../worker/lib/blog-assets.ts";
import type { Env } from "../../worker/env.ts";

const SCHEMA_SQL = readFileSync(join(import.meta.dirname, "..", "fixtures", "pg-schema.sql"), "utf8");

function makeMemoryBucket(opts: { failPut?: boolean } = {}) {
  const objects = new Map<string, { body: Uint8Array; contentType?: string }>();
  const deletedKeys: string[] = [];
  const bucket = {
    async put(key: string, value: ArrayBuffer | Uint8Array | string, putOpts?: { httpMetadata?: { contentType?: string } }) {
      if (opts.failPut) throw new Error("simulated R2 put failure");
      const bytes =
        value instanceof Uint8Array
          ? new Uint8Array(value)
          : typeof value === "string"
            ? new TextEncoder().encode(value)
            : new Uint8Array(value);
      objects.set(key, { body: bytes, contentType: putOpts?.httpMetadata?.contentType });
    },
    async get(key: string) {
      const hit = objects.get(key);
      if (!hit) return null;
      return {
        body: hit.body,
        size: hit.body.byteLength,
        httpMetadata: { contentType: hit.contentType },
      };
    },
    async head(key: string) {
      const hit = objects.get(key);
      return hit ? { size: hit.body.byteLength, httpMetadata: { contentType: hit.contentType } } : null;
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        deletedKeys.push(k);
        objects.delete(k);
      }
    },
  } as unknown as R2Bucket;
  return { bucket, objects, deletedKeys };
}

async function makeTestContext(bucketOpts: { failPut?: boolean } = {}) {
  const db = await PGlite.create(undefined, { extensions: { pg_trgm } });
  const server = await servePGlite(db, 0);
  const pool = new Pool({ connectionString: server.url, max: 1 });
  await pool.query(SCHEMA_SQL);

  const adminToken = crypto.randomUUID();
  const { bucket, objects, deletedKeys } = makeMemoryBucket(bucketOpts);
  const env = attachTestPool(
    {
      HYPERDRIVE: { connectionString: server.url } as unknown as Hyperdrive,
      BUCKET: bucket,
      DASHBOARD_ORIGIN: "https://dashboard.gizlet.io",
      SITE_ORIGIN: "https://gizlet.io",
      ADMIN_TOKEN: adminToken,
      BETTER_AUTH_SECRET: "unit-test-secret-0123456789abcdef",
      DEV_HOST_OVERRIDE: "1",
    } satisfies Partial<Env> & PgEnv,
    pool,
  ) as unknown as Env;

  const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const postRow = (
    await pool.query<{ id: number }>(
      `INSERT INTO blog_posts (slug, title, summary, body, source_locale, translation_key, category, tags, format, revision, created_at, updated_at, created_by, updated_by)
       VALUES ('changelog', 'Changelog', 'Summary', '<p>Hi</p>', 'en', '', 'news', ARRAY[]::text[], 'html', 1, now(), now(), 'admin', 'admin')
       RETURNING id`,
    )
  ).rows[0]!;

  return {
    pool,
    env,
    ctx,
    adminToken,
    postId: Number(postRow.id),
    objects,
    deletedKeys,
    async close() {
      await pool.end();
      await server.stop();
      await db.close();
    },
  };
}

describe("blog per-post write-once static assets", () => {
  it("validates asset filenames and assigns authoritative Content-Types while excluding HTML/XML", () => {
    assert.equal(blogAssetContentType("archive-v0-42.zh-CN.v1.json"), "application/json; charset=utf-8");
    assert.equal(blogAssetContentType("notes.txt"), "text/plain; charset=utf-8");
    assert.equal(blogAssetContentType("module.mjs"), "text/javascript; charset=utf-8");
    assert.equal(blogAssetContentType("shader.wasm"), "application/wasm");
    assert.equal(blogAssetKey(37, "v1.json"), "blog/posts/37/v1.json");
    assert.equal(blogAssetPath(37, "v1.json"), "/assets/blog/posts/37/v1.json");

    for (const bad of [
      "",
      ".dot.json",
      "foo..bar.json",
      "../escape.json",
      "sub/file.json",
      "index.html",
      "page.htm",
      "doc.xhtml",
      "feed.xml",
      "UPPER.JSON",
      "noext",
      "x".repeat(120) + ".json",
    ]) {
      assert.equal(isValidBlogAssetName(bad), false, `expected rejected: ${bad}`);
    }
  });

  it("enforces write-once 409 (including deleted tombstones), writes audit logs, and purges R2 on post delete", async () => {
    const t = await makeTestContext();
    try {
      const auth = { Authorization: `Bearer ${t.adminToken}` };

      // Empty list initially
      const list0 = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets`, { headers: auth }),
        t.env,
        t.ctx,
      );
      assert.equal(list0.status, 200);
      assert.equal(list0.headers.get("access-control-allow-origin"), null);
      const list0Json = (await list0.json()) as { used_bytes: number; limit_bytes: number; assets: unknown[] };
      assert.equal(list0Json.used_bytes, 0);
      assert.equal(list0Json.limit_bytes, BLOG_POST_ASSET_QUOTA_BYTES);
      assert.equal(list0Json.assets.length, 0);

      // Upload chunk-v1.json (client sends application/octet-stream -> server sets authoritative JSON CT)
      const payload = new TextEncoder().encode(JSON.stringify({ era: "v0.42", items: [1, 2, 3] }));
      const put1 = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/chunk-v1.json`, {
          method: "PUT",
          headers: { ...auth, "Content-Type": "application/octet-stream" },
          body: payload,
        }),
        t.env,
        t.ctx,
      );
      assert.equal(put1.status, 201);
      const put1Json = (await put1.json()) as {
        asset: { name: string; path: string; size_bytes: number; content_type: string; sha256: string };
        used_bytes: number;
        remaining_bytes: number;
      };
      assert.equal(put1Json.asset.name, "chunk-v1.json");
      assert.equal(put1Json.asset.path, `/assets/blog/posts/${t.postId}/chunk-v1.json`);
      assert.equal(put1Json.asset.size_bytes, payload.byteLength);
      assert.equal(put1Json.asset.content_type, "application/json; charset=utf-8");
      assert.equal(put1Json.used_bytes, payload.byteLength);
      assert.equal(t.objects.get(`blog/posts/${t.postId}/chunk-v1.json`)?.contentType, "application/json; charset=utf-8");

      // Second upload with same filename returns 409 asset_name_taken (deleted: false)
      const putDup = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/chunk-v1.json`, {
          method: "PUT",
          headers: { ...auth, "Content-Type": "application/octet-stream" },
          body: payload,
        }),
        t.env,
        t.ctx,
      );
      assert.equal(putDup.status, 409);
      const putDupJson = (await putDup.json()) as { error: { code: string; name: string; deleted: boolean } };
      assert.equal(putDupJson.error.code, "asset_name_taken");
      assert.equal(putDupJson.error.name, "chunk-v1.json");
      assert.equal(putDupJson.error.deleted, false);

      // Delete chunk-v1.json frees quota and deletes R2 object while keeping tombstone
      const del1 = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/chunk-v1.json`, {
          method: "DELETE",
          headers: auth,
        }),
        t.env,
        t.ctx,
      );
      assert.equal(del1.status, 200);
      const del1Json = (await del1.json()) as { deleted: string; freed_bytes: number; used_bytes: number };
      assert.equal(del1Json.deleted, "chunk-v1.json");
      assert.equal(del1Json.freed_bytes, payload.byteLength);
      assert.equal(del1Json.used_bytes, 0);
      assert.equal(t.objects.has(`blog/posts/${t.postId}/chunk-v1.json`), false);

      // Re-uploading the deleted filename still fails with 409 (deleted: true)
      const putAfterDel = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/chunk-v1.json`, {
          method: "PUT",
          headers: { ...auth, "Content-Type": "application/octet-stream" },
          body: payload,
        }),
        t.env,
        t.ctx,
      );
      assert.equal(putAfterDel.status, 409);
      const putAfterDelJson = (await putAfterDel.json()) as { error: { code: string; deleted: boolean } };
      assert.equal(putAfterDelJson.error.code, "asset_name_taken");
      assert.equal(putAfterDelJson.error.deleted, true);

      // Upload under a new filename succeeds, then deleting the post purges its R2 objects + DB rows
      const putV2 = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/chunk-v2.json`, {
          method: "PUT",
          headers: { ...auth, "Content-Type": "application/octet-stream" },
          body: payload,
        }),
        t.env,
        t.ctx,
      );
      assert.equal(putV2.status, 201);
      assert.equal(t.objects.has(`blog/posts/${t.postId}/chunk-v2.json`), true);

      const audits = await t.pool.query<{ action: string; target_id: string }>(
        "SELECT action, target_id FROM dashboard.audit_logs WHERE action LIKE 'blog.asset.%' ORDER BY id ASC",
      );
      assert.deepEqual(
        audits.rows.map((r) => `${r.action}:${r.target_id}`),
        [
          `blog.asset.upload:${t.postId}/chunk-v1.json`,
          `blog.asset.delete:${t.postId}/chunk-v1.json`,
          `blog.asset.upload:${t.postId}/chunk-v2.json`,
        ],
      );

      const delPost = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}`, {
          method: "DELETE",
          headers: auth,
        }),
        t.env,
        t.ctx,
      );
      assert.equal(delPost.status, 204);
      assert.equal(t.objects.has(`blog/posts/${t.postId}/chunk-v2.json`), false);
      const remainingRows = await t.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM blog_assets WHERE post_id = $1",
        [t.postId],
      );
      assert.equal(remainingRows.rows[0]!.n, 0);
    } finally {
      await t.close();
    }
  });

  it("enforces 5 MiB per-file limit, 20 MiB per-post quota, and quota release on delete", async () => {
    const t = await makeTestContext();
    try {
      const auth = { Authorization: `Bearer ${t.adminToken}` };

      // Empty file -> 400
      const emptyRes = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/empty.txt`, {
          method: "PUT",
          headers: auth,
          body: new Uint8Array(0),
        }),
        t.env,
        t.ctx,
      );
      assert.equal(emptyRes.status, 400);

      // HTML extension -> 400
      const htmlRes = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/evil.html`, {
          method: "PUT",
          headers: auth,
          body: "<h1>no</h1>",
        }),
        t.env,
        t.ctx,
      );
      assert.equal(htmlRes.status, 400);

      // Single file > 5 MiB -> 413
      const overSingle = new Uint8Array(BLOG_ASSET_MAX_BYTES + 1);
      const bigRes = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/too-big.bin`, {
          method: "PUT",
          headers: auth,
          body: overSingle,
        }),
        t.env,
        t.ctx,
      );
      assert.equal(bigRes.status, 413);

      // Fill exact 20 MiB quota with 4 x 5 MiB files
      const fiveMib = new Uint8Array(BLOG_ASSET_MAX_BYTES);
      for (let i = 1; i <= 4; i++) {
        const r = await app.fetch(
          new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/part-${i}.bin`, {
            method: "PUT",
            headers: auth,
            body: fiveMib,
          }),
          t.env,
          t.ctx,
        );
        assert.equal(r.status, 201);
      }

      // 5th file exceeds 20 MiB quota -> 413 asset_quota_exceeded with usage details
      const overQuota = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/part-5.bin`, {
          method: "PUT",
          headers: auth,
          body: new Uint8Array(1024),
        }),
        t.env,
        t.ctx,
      );
      assert.equal(overQuota.status, 413);
      const qErr = (await overQuota.json()) as {
        error: { code: string; incoming_bytes: number; used_bytes: number; limit_bytes: number; remaining_bytes: number };
      };
      assert.equal(qErr.error.code, "asset_quota_exceeded");
      assert.equal(qErr.error.incoming_bytes, 1024);
      assert.equal(qErr.error.used_bytes, BLOG_POST_ASSET_QUOTA_BYTES);
      assert.equal(qErr.error.limit_bytes, BLOG_POST_ASSET_QUOTA_BYTES);
      assert.equal(qErr.error.remaining_bytes, 0);

      // Deleting part-1.bin frees 5 MiB and allows uploading part-5.bin
      const del = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/part-1.bin`, {
          method: "DELETE",
          headers: auth,
        }),
        t.env,
        t.ctx,
      );
      assert.equal(del.status, 200);

      const okAfterFree = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/part-5.bin`, {
          method: "PUT",
          headers: auth,
          body: fiveMib,
        }),
        t.env,
        t.ctx,
      );
      assert.equal(okAfterFree.status, 201);
    } finally {
      await t.close();
    }
  });

  it("rolls back DB insert cleanly if R2 put fails", async () => {
    const t = await makeTestContext({ failPut: true });
    try {
      const res = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/fail-r2.json`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${t.adminToken}` },
          body: '{"ok":false}',
        }),
        t.env,
        t.ctx,
      );
      assert.equal(res.status, 500);
      const rows = await t.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM blog_assets WHERE post_id = $1",
        [t.postId],
      );
      assert.equal(rows.rows[0]!.n, 0, "failed R2 put must roll back DB insert so no orphan row or tombstone remains");
    } finally {
      await t.close();
    }
  });

  it("exposes data-site on /blog-frame/preview without emitting ACAO and blocks Origin: null on asset uploads", async () => {
    const t = await makeTestContext();
    try {
      const preview = await app.fetch(new Request("https://dashboard.gizlet.io/blog-frame/preview"), t.env, t.ctx);
      assert.equal(preview.status, 200);
      assert.equal(preview.headers.get("access-control-allow-origin"), null);
      const html = await preview.text();
      assert.ok(html.includes('data-preview="https://dashboard.gizlet.io"'));
      assert.ok(html.includes('data-site="https://gizlet.io"'));

      const nullOriginPut = await app.fetch(
        new Request(`https://dashboard.gizlet.io/api/v1/blog/posts/${t.postId}/assets/csrf.json`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${t.adminToken}`, Origin: "null" },
          body: "{}",
        }),
        t.env,
        t.ctx,
      );
      assert.equal(nullOriginPut.status, 403);
      assert.equal(((await nullOriginPut.json()) as { error: { code: string } }).error.code, "invalid_origin");
    } finally {
      await t.close();
    }
  });
});
