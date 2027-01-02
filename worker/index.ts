import { Hono } from "hono";
import type { Env } from "./env.ts";
import { apiError, normalizeOrigin } from "./auth.ts";
import { withPgScope } from "./lib/pg.ts";
import { BLOG_IMAGE_NAME, blogImageKey } from "./lib/blog-images.ts";
import { frameCsp, previewPageHtml } from "./lib/frames.ts";
import { sessionRoutes } from "./routes/session.ts";
import { overviewRoutes } from "./routes/overview.ts";
import { gizletRoutes } from "./routes/gizlets.ts";
import { releaseRoutes } from "./routes/releases.ts";
import { qualityRoutes } from "./routes/quality.ts";
import { blogRoutes } from "./routes/blog.ts";
import { moderationRoutes } from "./routes/moderation.ts";
import { handheldRoutes } from "./routes/handhelds.ts";
import { platformRoutes } from "./routes/platforms.ts";
import { userRoutes } from "./routes/users.ts";
import { fameRoutes } from "./routes/fame.ts";
import { opsRoutes } from "./routes/ops.ts";
import { analyticsRoutes } from "./routes/analytics.ts";
import { devRoutes } from "./routes/dev.ts";

const app = new Hono<{ Bindings: Env }>();

// Strict security headers on every response; never emit Access-Control-Allow-Origin: *.
app.use("*", async (c, next) => {
  await next();
  const path = new URL(c.req.url).pathname;
  c.res.headers.delete("access-control-allow-origin");
  c.res.headers.set("x-robots-tag", "noindex, nofollow");
  c.res.headers.set("x-content-type-options", "nosniff");
  c.res.headers.set("referrer-policy", "strict-origin-when-cross-origin");
  if (path !== "/blog-frame/preview") {
    c.res.headers.set("x-frame-options", "DENY");
  }
});

// Reject mutating API requests during brief read-only maintenance.
app.use("/api/*", async (c, next) => {
  if (c.env.READ_ONLY_MAINTENANCE === "1" && c.req.method !== "GET" && c.req.method !== "HEAD") {
    return apiError(c, 503, "maintenance", "Service is in brief read-only maintenance");
  }
  return next();
});

// Sandboxed preview frame for Blog CMS (opaque origin: no allow-same-origin, framed only by DASHBOARD_ORIGIN).
app.all("/blog-frame/preview", (c) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    return new Response("Method not allowed\n", {
      status: 405,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" },
    });
  }
  const origin = normalizeOrigin(c.env.DASHBOARD_ORIGIN);
  const siteOrigin = normalizeOrigin(c.env.SITE_ORIGIN);
  const html = previewPageHtml(origin, siteOrigin);
  return new Response(c.req.method === "HEAD" ? null : html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": frameCsp(origin, siteOrigin),
      "x-robots-tag": "noindex, nofollow",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    },
  });
});

// Read-only blog image serve so uploaded /assets/blog/images/... render cleanly in Blog CMS previews.
app.on(["GET", "HEAD"], "/assets/blog/images/:file", async (c) => {
  const file = c.req.param("file");
  if (!BLOG_IMAGE_NAME.test(file)) return apiError(c, 404, "not_found", "Not found");
  const key = blogImageKey(file);
  if (c.req.method === "HEAD") {
    const head = await c.env.BUCKET.head(key);
    if (!head) return apiError(c, 404, "not_found", "Not found");
    return new Response(null, {
      status: 200,
      headers: {
        "content-type": head.httpMetadata?.contentType ?? "image/webp",
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  }
  const obj = await c.env.BUCKET.get(key);
  if (!obj) return apiError(c, 404, "not_found", "Not found");
  return new Response(obj.body, {
    status: 200,
    headers: {
      "content-type": obj.httpMetadata?.contentType ?? "image/webp",
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
});

// Mount all API routes
app.route("/", sessionRoutes);
app.route("/", overviewRoutes);
app.route("/", gizletRoutes);
app.route("/", releaseRoutes);
app.route("/", qualityRoutes);
app.route("/", blogRoutes);
app.route("/", moderationRoutes);
app.route("/", handheldRoutes);
app.route("/", platformRoutes);
app.route("/", userRoutes);
app.route("/", fameRoutes);
app.route("/", opsRoutes);
app.route("/", analyticsRoutes);
app.route("/", devRoutes);

app.all("/api/*", (c) => apiError(c, 404, "not_found", "API route not found"));

// Serve static SPA assets with strict headers
app.all("*", async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  const headers = new Headers(res.headers);
  const path = new URL(c.req.url).pathname;
  const isHashedAsset = path.startsWith("/assets/") && !path.startsWith("/assets/blog/");
  const isFrameScript = path === "/static/blog-frame.js";

  headers.delete("access-control-allow-origin");
  headers.set("x-robots-tag", "noindex, nofollow");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("x-frame-options", "DENY");

  if (isHashedAsset) {
    headers.set("cache-control", "public, max-age=31536000, immutable");
  } else if (isFrameScript) {
    headers.set("cache-control", "public, max-age=3600");
  } else {
    headers.set("cache-control", "no-store");
    const siteOrigin = normalizeOrigin(c.env.SITE_ORIGIN);
    headers.set(
      "content-security-policy",
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' ${siteOrigin} https://avatars.githubusercontent.com https://cdn.discordapp.com https://pbs.twimg.com data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    );
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
});

app.onError((err, c) => {
  console.error("Unhandled worker error", err);
  return apiError(c, 500, "internal", "Internal server error");
});

export { app };

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return withPgScope(env, ctx, (trackedCtx) => Promise.resolve(app.fetch(request, env, trackedCtx)));
  },
};
