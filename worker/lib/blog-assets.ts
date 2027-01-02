/**
 * Per-post write-once static assets for Blog CMS (`public.blog_assets` + shared R2 `BUCKET`).
 *
 * Rules:
 * - Each `(post_id, name)` is write-once (tombstones in `deleted_at` permanently reserve the name -> 409).
 * - Single file: 1 B .. 5 MiB; per-post active total: <= 20 MiB, <= 200 active files, <= 1000 total rows.
 * - Extensions are restricted to a lowercase allowlist (HTML/XML excluded); Content-Type is authoritative.
 * - Mutations lock the parent `blog_posts` row (`FOR UPDATE`) so concurrent uploads/deletes stay atomic.
 */
import type { Env } from "../env.ts";
import { isPgCode, pgWrite, queryAll, queryOne, withTransaction, type PgEnv } from "./pg.ts";

export const BLOG_ASSET_MAX_BYTES = 5 * 1024 * 1024;
export const BLOG_POST_ASSET_QUOTA_BYTES = 20 * 1024 * 1024;
export const BLOG_POST_ASSET_MAX_ACTIVE = 200;
export const BLOG_POST_ASSET_MAX_TOTAL = 1000;

export const BLOG_ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

/** Allowed lowercase extensions and their authoritative Content-Type values (HTML/XML excluded). */
export const BLOG_ASSET_CONTENT_TYPES: Readonly<Record<string, string>> = {
  json: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  svg: "image/svg+xml",
  webp: "image/webp",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  wasm: "application/wasm",
  glb: "model/gltf-binary",
  bin: "application/octet-stream",
  gz: "application/gzip",
  br: "application/brotli",
};

export function blogAssetContentType(name: string): string | null {
  if (!BLOG_ASSET_NAME.test(name) || name.includes("..")) return null;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  const ext = name.slice(dot + 1);
  return Object.prototype.hasOwnProperty.call(BLOG_ASSET_CONTENT_TYPES, ext)
    ? BLOG_ASSET_CONTENT_TYPES[ext]!
    : null;
}

export const isValidBlogAssetName = (name: string): boolean => blogAssetContentType(name) !== null;
export const blogAssetKey = (postId: number | string, name: string): string => `blog/posts/${postId}/${name}`;
export const blogAssetPath = (postId: number | string, name: string): string => `/assets/blog/posts/${postId}/${name}`;

export interface BlogAssetItem {
  name: string;
  path: string;
  size_bytes: number;
  content_type: string;
  sha256: string;
  created_at: string;
}

export interface BlogAssetList {
  post_id: number;
  used_bytes: number;
  limit_bytes: number;
  remaining_bytes: number;
  active_count: number;
  max_active_count: number;
  assets: BlogAssetItem[];
}

export type UploadPostAssetResult =
  | {
      asset: BlogAssetItem;
      used_bytes: number;
      limit_bytes: number;
      remaining_bytes: number;
    }
  | { problem: "bad_name" }
  | { problem: "empty" }
  | { problem: "file_too_large"; max_bytes: number }
  | { problem: "not_found" }
  | { problem: "asset_name_taken"; name: string; deleted: boolean }
  | {
      problem: "asset_count_limit";
      active_count: number;
      max_active_count: number;
      total_count: number;
      max_total_count: number;
    }
  | {
      problem: "asset_quota_exceeded";
      incoming_bytes: number;
      used_bytes: number;
      limit_bytes: number;
      remaining_bytes: number;
    };

export type DeletePostAssetResult =
  | {
      deleted: string;
      freed_bytes: number;
      used_bytes: number;
      limit_bytes: number;
      remaining_bytes: number;
    }
  | { problem: "not_found" };

const hex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function listPostAssets(env: PgEnv, postId: number): Promise<BlogAssetList | null> {
  const pool = pgWrite(env);
  const exists = await queryOne<{ id: number }>(pool, "SELECT id FROM blog_posts WHERE id = $1", [postId]);
  if (!exists) return null;

  const rows = await queryAll<{
    name: string;
    size_bytes: number;
    content_type: string;
    sha256: string;
    created_at: Date | string;
  }>(
    pool,
    `SELECT name, size_bytes, content_type, sha256, created_at
       FROM blog_assets
      WHERE post_id = $1 AND deleted_at IS NULL
      ORDER BY created_at DESC, name ASC`,
    [postId],
  );

  let usedBytes = 0;
  const assets: BlogAssetItem[] = rows.map((r) => {
    const size = Number(r.size_bytes);
    usedBytes += size;
    return {
      name: r.name,
      path: blogAssetPath(postId, r.name),
      size_bytes: size,
      content_type: r.content_type,
      sha256: r.sha256,
      created_at: new Date(r.created_at).toISOString(),
    };
  });

  return {
    post_id: postId,
    used_bytes: usedBytes,
    limit_bytes: BLOG_POST_ASSET_QUOTA_BYTES,
    remaining_bytes: Math.max(0, BLOG_POST_ASSET_QUOTA_BYTES - usedBytes),
    active_count: assets.length,
    max_active_count: BLOG_POST_ASSET_MAX_ACTIVE,
    assets,
  };
}

export async function uploadPostAsset(
  env: Pick<Env, "HYPERDRIVE" | "DEV_HOST_OVERRIDE" | "BUCKET">,
  postId: number,
  name: string,
  bytes: Uint8Array,
  actorId: string,
): Promise<UploadPostAssetResult> {
  const contentType = blogAssetContentType(name);
  if (!contentType) return { problem: "bad_name" };
  if (bytes.length === 0) return { problem: "empty" };
  if (bytes.length > BLOG_ASSET_MAX_BYTES) {
    return { problem: "file_too_large", max_bytes: BLOG_ASSET_MAX_BYTES };
  }

  const sha256 = hex(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  const key = blogAssetKey(postId, name);
  let r2Written = false;

  try {
    return await withTransaction<UploadPostAssetResult>(env, async (client) => {
      const post = await queryOne<{ id: number }>(
        client,
        "SELECT id FROM blog_posts WHERE id = $1 FOR UPDATE",
        [postId],
      );
      if (!post) return { problem: "not_found" };

      const existing = await queryOne<{ deleted_at: Date | string | null }>(
        client,
        "SELECT deleted_at FROM blog_assets WHERE post_id = $1 AND name = $2",
        [postId, name],
      );
      if (existing) {
        return { problem: "asset_name_taken", name, deleted: existing.deleted_at !== null };
      }

      const usage = await queryOne<{ total_count: number; active_count: number; used_bytes: number }>(
        client,
        `SELECT
           COUNT(*)::integer AS total_count,
           COUNT(*) FILTER (WHERE deleted_at IS NULL)::integer AS active_count,
           COALESCE(SUM(size_bytes) FILTER (WHERE deleted_at IS NULL), 0)::bigint AS used_bytes
         FROM blog_assets
         WHERE post_id = $1`,
        [postId],
      );

      const totalCount = Number(usage?.total_count ?? 0);
      const activeCount = Number(usage?.active_count ?? 0);
      const usedBytes = Number(usage?.used_bytes ?? 0);

      if (activeCount >= BLOG_POST_ASSET_MAX_ACTIVE || totalCount >= BLOG_POST_ASSET_MAX_TOTAL) {
        return {
          problem: "asset_count_limit",
          active_count: activeCount,
          max_active_count: BLOG_POST_ASSET_MAX_ACTIVE,
          total_count: totalCount,
          max_total_count: BLOG_POST_ASSET_MAX_TOTAL,
        };
      }

      if (usedBytes + bytes.length > BLOG_POST_ASSET_QUOTA_BYTES) {
        return {
          problem: "asset_quota_exceeded",
          incoming_bytes: bytes.length,
          used_bytes: usedBytes,
          limit_bytes: BLOG_POST_ASSET_QUOTA_BYTES,
          remaining_bytes: Math.max(0, BLOG_POST_ASSET_QUOTA_BYTES - usedBytes),
        };
      }

      const inserted = await queryOne<{ created_at: Date | string }>(
        client,
        `INSERT INTO blog_assets (post_id, name, size_bytes, content_type, sha256, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING created_at`,
        [postId, name, bytes.length, contentType, sha256, actorId],
      );
      if (!inserted) throw new Error("failed to insert blog_assets row");

      // Write to R2 inside the locked transaction so failures roll back cleanly without orphan rows.
      await env.BUCKET.put(key, bytes as Uint8Array<ArrayBuffer>, { httpMetadata: { contentType } });
      r2Written = true;

      const newUsed = usedBytes + bytes.length;
      return {
        asset: {
          name,
          path: blogAssetPath(postId, name),
          size_bytes: bytes.length,
          content_type: contentType,
          sha256,
          created_at: new Date(inserted.created_at).toISOString(),
        },
        used_bytes: newUsed,
        limit_bytes: BLOG_POST_ASSET_QUOTA_BYTES,
        remaining_bytes: Math.max(0, BLOG_POST_ASSET_QUOTA_BYTES - newUsed),
      };
    });
  } catch (err) {
    // If COMMIT failed after R2 put succeeded, compensate by removing the unreferenced R2 object.
    if (r2Written) {
      await env.BUCKET.delete(key).catch((delErr) => console.warn("blog asset R2 rollback delete failed", key, delErr));
    }
    if (isPgCode(err, "23505")) {
      return { problem: "asset_name_taken", name, deleted: false };
    }
    throw err;
  }
}

export async function deletePostAsset(
  env: Pick<Env, "HYPERDRIVE" | "DEV_HOST_OVERRIDE" | "BUCKET">,
  postId: number,
  name: string,
): Promise<DeletePostAssetResult> {
  if (!isValidBlogAssetName(name)) return { problem: "not_found" };

  const txResult = await withTransaction<{ freedBytes: number; usedBytes: number } | null>(env, async (client) => {
    const post = await queryOne<{ id: number }>(
      client,
      "SELECT id FROM blog_posts WHERE id = $1 FOR UPDATE",
      [postId],
    );
    if (!post) return null;

    const deleted = await queryOne<{ size_bytes: number }>(
      client,
      `UPDATE blog_assets
          SET deleted_at = now()
        WHERE post_id = $1 AND name = $2 AND deleted_at IS NULL
      RETURNING size_bytes`,
      [postId, name],
    );
    if (!deleted) return null;

    // Delete from R2 inside the locked transaction before COMMIT so transient R2 failures
    // roll back the tombstone and remain cleanly retryable (R2 delete is idempotent).
    await env.BUCKET.delete(blogAssetKey(postId, name));

    const sum = await queryOne<{ used_bytes: number }>(
      client,
      `SELECT COALESCE(SUM(size_bytes), 0)::bigint AS used_bytes
         FROM blog_assets
        WHERE post_id = $1 AND deleted_at IS NULL`,
      [postId],
    );
    return { freedBytes: Number(deleted.size_bytes), usedBytes: Number(sum?.used_bytes ?? 0) };
  });

  if (!txResult) return { problem: "not_found" };

  return {
    deleted: name,
    freed_bytes: txResult.freedBytes,
    used_bytes: txResult.usedBytes,
    limit_bytes: BLOG_POST_ASSET_QUOTA_BYTES,
    remaining_bytes: Math.max(0, BLOG_POST_ASSET_QUOTA_BYTES - txResult.usedBytes),
  };
}

/**
 * Atomically delete a blog post (cascading `blog_assets`) and purge its active R2 objects.
 * Acquiring `FOR UPDATE` on `blog_posts` serializes against concurrent `uploadPostAsset()` calls,
 * and deleting R2 keys before COMMIT keeps transient R2 failures cleanly retryable.
 */
export async function deletePostAndPurgeAssets(
  env: Pick<Env, "HYPERDRIVE" | "DEV_HOST_OVERRIDE" | "BUCKET">,
  postId: number,
): Promise<{ deleted: boolean; purgedAssets: number }> {
  const purged = await withTransaction<number | null>(env, async (client) => {
    const post = await queryOne<{ id: number }>(
      client,
      "SELECT id FROM blog_posts WHERE id = $1 FOR UPDATE",
      [postId],
    );
    if (!post) return null;

    const rows = await queryAll<{ name: string }>(
      client,
      "SELECT name FROM blog_assets WHERE post_id = $1 AND deleted_at IS NULL",
      [postId],
    );
    const keys = rows.map((r) => blogAssetKey(postId, r.name));
    for (let i = 0; i < keys.length; i += 1000) {
      await env.BUCKET.delete(keys.slice(i, i + 1000));
    }
    await client.query("DELETE FROM blog_posts WHERE id = $1", [postId]);
    return keys.length;
  });

  if (purged === null) return { deleted: false, purgedAssets: 0 };
  return { deleted: true, purgedAssets: purged };
}
