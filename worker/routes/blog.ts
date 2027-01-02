import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withStaff } from "../auth.ts";
import { writeAudit } from "../audit.ts";
import {
  createPost,
  FEATURED_MAX,
  featuredIds,
  getPost,
  isLocale,
  isPostProblem,
  listPosts,
  parsePostInput,
  POST_LIMITS,
  postJson,
  publishedBySlugs,
  publishPost,
  setFeatured,
  updatePost,
  withdrawPost,
  type Locale,
} from "../lib/blog.ts";
import {
  BLOG_ASSET_MAX_BYTES,
  blogAssetContentType,
  deletePostAndPurgeAssets,
  deletePostAsset,
  listPostAssets,
  uploadPostAsset,
} from "../lib/blog-assets.ts";
import { BLOG_IMAGE_MAX_BYTES, storeBlogImage } from "../lib/blog-images.ts";
import { PREVIEW_FRAME } from "../lib/frames.ts";
import { linkedPosts, renderMarkdown, type PostCard } from "../lib/markdown.ts";

export const blogRoutes = new Hono<{ Bindings: Env }>();

const SECTION_LABELS: Record<Locale, Record<string, string>> = {
  en: { news: "News & releases", users: "For users", developers: "For developers", agents: "For agents" },
  "zh-CN": { news: "新闻与发布", users: "写给用户", developers: "写给开发者", agents: "写给 Agent" },
  "zh-TW": { news: "新聞與發佈", users: "寫給用戶", developers: "寫給開發者", agents: "寫給 Agent" },
  ja: { news: "ニュースとリリース", users: "ユーザー向け", developers: "開発者向け", agents: "エージェント向け" },
};

blogRoutes.get("/api/v1/blog/posts", (c) =>
  withStaff(c, { role: "editor" }, async () => {
    const [posts, featured] = await Promise.all([listPosts(c.env), featuredIds(c.env)]);
    return c.json(
      {
        posts: posts.map((p) => postJson(c.env, p, false)),
        featured,
      },
      200,
      { "cache-control": "no-store" },
    );
  }),
);

blogRoutes.put("/api/v1/blog/featured", (c) =>
  withStaff(c, { role: "editor" }, async (actor) => {
    const body = (await c.req.json().catch(() => null)) as { featured?: unknown } | null;
    const raw = body?.featured;
    if (!Array.isArray(raw) || !raw.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n > 0)) {
      return apiError(c, 400, "bad_request", "featured must be an array of post ids", { field: "featured" });
    }
    const ids = raw as number[];
    if (new Set(ids).size !== ids.length) {
      return apiError(c, 400, "bad_request", "duplicate post ids in featured", { field: "featured" });
    }
    if (ids.length > FEATURED_MAX) {
      return apiError(c, 400, "too_long", `at most ${FEATURED_MAX} featured posts are allowed`, { field: "featured" });
    }
    const before = await featuredIds(c.env);
    const featured = await setFeatured(c.env, ids);
    await writeAudit(c.env, c.req.raw, actor, {
      action: "blog.featured",
      targetType: "blog_featured",
      targetId: "pinned",
      before,
      after: featured,
    });
    return c.json({ featured }, 200, { "cache-control": "no-store" });
  }),
);

blogRoutes.post("/api/v1/blog/posts", (c) =>
  withStaff(c, { role: "editor" }, async (actor) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") return apiError(c, 400, "bad_request", "JSON body required");
    const parsed = parsePostInput(body);
    if (isPostProblem(parsed)) return apiError(c, 400, parsed.code, `invalid ${parsed.field}`, { field: parsed.field });
    if (!parsed.category) return apiError(c, 400, "no_category", "category is required", { field: "category" });

    const written = await createPost(c.env, { ...parsed, category: parsed.category }, actor.userId ?? "admin_token");
    if ("problem" in written) {
      return apiError(c, 409, "slug_taken", "a post with this slug already exists", { field: "slug" });
    }
    const json = postJson(c.env, written.post, true);
    await writeAudit(c.env, c.req.raw, actor, {
      action: "blog.create",
      targetType: "blog_post",
      targetId: String(written.post.id),
      before: null,
      after: { id: written.post.id, slug: written.post.slug, category: written.post.category, format: written.post.format },
    });
    return c.json(json, 201, { "cache-control": "no-store" });
  }),
);

blogRoutes.get("/api/v1/blog/posts/:id{[0-9]{1,15}}", (c) =>
  withStaff(c, { role: "editor" }, async () => {
    const id = Number(c.req.param("id"));
    const post = await getPost(c.env, id);
    if (!post) return apiError(c, 404, "not_found", "no such post");
    return c.json(postJson(c.env, post, true), 200, { "cache-control": "no-store" });
  }),
);

blogRoutes.put("/api/v1/blog/posts/:id{[0-9]{1,15}}", (c) =>
  withStaff(c, { role: "editor" }, async (actor) => {
    const id = Number(c.req.param("id"));
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return apiError(c, 400, "bad_request", "JSON body required");
    const rev = body.revision;
    if (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 1) {
      return apiError(c, 400, "bad_request", "positive integer revision is required", { field: "revision" });
    }
    const parsed = parsePostInput(body);
    if (isPostProblem(parsed)) return apiError(c, 400, parsed.code, `invalid ${parsed.field}`, { field: parsed.field });

    const before = await getPost(c.env, id);
    const written = await updatePost(c.env, id, rev, parsed, actor.userId ?? "admin_token");
    if ("problem" in written) {
      if (written.problem === "not_found") return apiError(c, 404, "not_found", "no such post");
      if (written.problem === "stale") return apiError(c, 409, "stale", "post was modified by another editor; reload first");
      return apiError(c, 409, "slug_taken", "a post with this slug already exists", { field: "slug" });
    }
    await writeAudit(c.env, c.req.raw, actor, {
      action: "blog.update",
      targetType: "blog_post",
      targetId: String(id),
      before: before ? { slug: before.slug, title: before.title, revision: before.revision, format: before.format } : null,
      after: { slug: written.post.slug, title: written.post.title, revision: written.post.revision, format: written.post.format },
    });
    return c.json(postJson(c.env, written.post, true), 200, { "cache-control": "no-store" });
  }),
);

blogRoutes.post("/api/v1/blog/posts/:id{[0-9]{1,15}}/publish", (c) =>
  withStaff(c, { role: "editor" }, async (actor) => {
    const id = Number(c.req.param("id"));
    const body = (await c.req.json().catch(() => null)) as { revision?: unknown } | null;
    const rev = body?.revision;
    if (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 1) {
      return apiError(c, 400, "bad_request", "positive integer revision is required", { field: "revision" });
    }
    const before = await getPost(c.env, id);
    const written = await publishPost(c.env, id, rev, actor.userId ?? "admin_token");
    if ("problem" in written) {
      if (written.problem === "not_found") return apiError(c, 404, "not_found", "no such post");
      if (written.problem === "stale") return apiError(c, 409, "stale", "post was modified before publishing; reload first");
      return apiError(c, 409, "slug_taken", "slug conflicts with another post", { field: "slug" });
    }
    await writeAudit(c.env, c.req.raw, actor, {
      action: "blog.publish",
      targetType: "blog_post",
      targetId: String(id),
      before: before ? { published_slug: before.published_slug, revision: before.revision } : null,
      after: { published_slug: written.post.published_slug, revision: written.post.revision },
    });
    return c.json(postJson(c.env, written.post, true), 200, { "cache-control": "no-store" });
  }),
);

blogRoutes.post("/api/v1/blog/posts/:id{[0-9]{1,15}}/withdraw", (c) =>
  withStaff(c, { role: "editor", allowEmptyBody: true }, async (actor) => {
    const id = Number(c.req.param("id"));
    const before = await getPost(c.env, id);
    const post = await withdrawPost(c.env, id);
    if (!post) return apiError(c, 404, "not_found", "no such post");
    await writeAudit(c.env, c.req.raw, actor, {
      action: "blog.withdraw",
      targetType: "blog_post",
      targetId: String(id),
      before: before ? { published_slug: before.published_slug } : null,
      after: { published_slug: null },
    });
    return c.json(postJson(c.env, post, true), 200, { "cache-control": "no-store" });
  }),
);

blogRoutes.delete("/api/v1/blog/posts/:id{[0-9]{1,15}}", (c) =>
  withStaff(c, { role: "editor", allowEmptyBody: true }, async (actor) => {
    const id = Number(c.req.param("id"));
    const before = await getPost(c.env, id);
    const { deleted, purgedAssets } = await deletePostAndPurgeAssets(c.env, id);
    if (!deleted) return apiError(c, 404, "not_found", "no such post");
    await writeAudit(c.env, c.req.raw, actor, {
      action: "blog.delete",
      targetType: "blog_post",
      targetId: String(id),
      before: before ? { slug: before.slug, title: before.title, published_slug: before.published_slug } : null,
      after: { deleted: true, purged_assets: purgedAssets },
    });
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  }),
);

blogRoutes.get("/api/v1/blog/posts/:id{[0-9]{1,15}}/assets", (c) =>
  withStaff(c, { role: "editor" }, async () => {
    const id = Number(c.req.param("id"));
    const listed = await listPostAssets(c.env, id);
    if (!listed) return apiError(c, 404, "not_found", "no such post");
    return c.json(listed, 200, { "cache-control": "no-store" });
  }),
);

blogRoutes.put("/api/v1/blog/posts/:id{[0-9]{1,15}}/assets/:name", (c) =>
  withStaff(c, { role: "editor", allowBinary: true }, async (actor) => {
    const id = Number(c.req.param("id"));
    const name = c.req.param("name");
    if (!blogAssetContentType(name)) {
      return apiError(c, 400, "bad_asset_name", "invalid or unsupported asset filename", { field: "name" });
    }
    const declared = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > BLOG_ASSET_MAX_BYTES) {
      return apiError(c, 413, "too_large", "asset exceeds 5 MiB limit", { max_bytes: BLOG_ASSET_MAX_BYTES });
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!bytes.length) return apiError(c, 400, "empty_asset", "empty asset body");
    if (bytes.length > BLOG_ASSET_MAX_BYTES) {
      return apiError(c, 413, "too_large", "asset exceeds 5 MiB limit", { max_bytes: BLOG_ASSET_MAX_BYTES });
    }

    const res = await uploadPostAsset(c.env, id, name, bytes, actor.userId ?? "admin_token");
    if ("problem" in res) {
      if (res.problem === "not_found") return apiError(c, 404, "not_found", "no such post");
      if (res.problem === "bad_name") {
        return apiError(c, 400, "bad_asset_name", "invalid or unsupported asset filename", { field: "name" });
      }
      if (res.problem === "empty") return apiError(c, 400, "empty_asset", "empty asset body");
      if (res.problem === "file_too_large") {
        return apiError(c, 413, "too_large", "asset exceeds 5 MiB limit", { max_bytes: res.max_bytes });
      }
      if (res.problem === "asset_name_taken") {
        return apiError(
          c,
          409,
          "asset_name_taken",
          "asset filename was already used for this post; upload under a new filename",
          { name: res.name, deleted: res.deleted },
        );
      }
      if (res.problem === "asset_count_limit") {
        return apiError(c, 400, "asset_count_limit", "post asset file count limit reached", {
          active_count: res.active_count,
          max_active_count: res.max_active_count,
          total_count: res.total_count,
          max_total_count: res.max_total_count,
        });
      }
      return apiError(c, 413, "asset_quota_exceeded", "post asset quota exceeded; delete obsolete assets and retry", {
        incoming_bytes: res.incoming_bytes,
        used_bytes: res.used_bytes,
        limit_bytes: res.limit_bytes,
        remaining_bytes: res.remaining_bytes,
      });
    }

    await writeAudit(c.env, c.req.raw, actor, {
      action: "blog.asset.upload",
      targetType: "blog_post",
      targetId: `${id}/${name}`,
      after: res.asset,
    });
    return c.json(res, 201, { "cache-control": "no-store" });
  }),
);

blogRoutes.delete("/api/v1/blog/posts/:id{[0-9]{1,15}}/assets/:name", (c) =>
  withStaff(c, { role: "editor", allowEmptyBody: true }, async (actor) => {
    const id = Number(c.req.param("id"));
    const name = c.req.param("name");
    const res = await deletePostAsset(c.env, id, name);
    if ("problem" in res) return apiError(c, 404, "not_found", "no such asset");
    await writeAudit(c.env, c.req.raw, actor, {
      action: "blog.asset.delete",
      targetType: "blog_post",
      targetId: `${id}/${name}`,
      after: res,
    });
    return c.json(res, 200, { "cache-control": "no-store" });
  }),
);

blogRoutes.post("/api/v1/blog/preview", (c) =>
  withStaff(c, { role: "editor" }, async () => {
    const body = (await c.req.json().catch(() => null)) as { body?: unknown; locale?: unknown } | null;
    if (!body || typeof body.body !== "string") return apiError(c, 400, "bad_request", "body string required");
    if (body.body.length > POST_LIMITS.body) {
      return apiError(c, 400, "too_long", "body exceeds limit", { field: "body" });
    }
    const locale: Locale = isLocale(body.locale) ? body.locale : "en";
    const slugs = linkedPosts(body.body);
    const linked = await publishedBySlugs(c.env, locale, slugs);
    const labels = SECTION_LABELS[locale];
    const cards = new Map<string, PostCard>(
      linked.map((p) => [p.slug, { title: p.title, locale: p.locale, category: p.category, section: labels[p.category] ?? p.category }]),
    );
    const html = renderMarkdown(body.body, {
      blog: true,
      cards,
      frames: { src: () => PREVIEW_FRAME, title: "Preview", preview: true },
    });
    return c.json({ html }, 200, { "cache-control": "no-store" });
  }),
);

blogRoutes.post("/api/v1/blog/images", (c) =>
  withStaff(c, { role: "editor", allowImage: true }, async (actor) => {
    const ct = (c.req.header("content-type") ?? "").toLowerCase();
    if (!ct.startsWith("image/")) return apiError(c, 400, "bad_request", "Content-Type must be image/*");
    const declared = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > BLOG_IMAGE_MAX_BYTES) {
      return apiError(c, 413, "too_large", "image exceeds 20 MiB limit");
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!bytes.length) return apiError(c, 400, "bad_image", "empty image body");
    if (bytes.length > BLOG_IMAGE_MAX_BYTES) return apiError(c, 413, "too_large", "image exceeds 20 MiB limit");

    const stored = await storeBlogImage(c.env, bytes);
    if (!stored) return apiError(c, 400, "bad_image", "unsupported or unreadable image");

    await writeAudit(c.env, c.req.raw, actor, {
      action: "blog.image.upload",
      targetType: "blog_post",
      targetId: stored.name,
      after: stored,
    });
    return c.json(stored, 201, { "cache-control": "no-store" });
  }),
);
