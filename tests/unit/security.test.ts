import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkCsrf, extractBearer, normalizeOrigin, resolveSessionToken, timingSafeEqual } from "../../worker/auth.ts";
import {
  effectiveRoles,
  hasRole,
  isBootstrapAdmin,
  isRole,
  orderRoles,
  parseBootstrapAdmins,
} from "../../worker/lib/roles.ts";
import { frameCsp, liveBlocks, previewPageHtml } from "../../worker/lib/frames.ts";

describe("auth helpers & CSRF defense", () => {
  it("normalizes origins cleanly", () => {
    assert.equal(normalizeOrigin("https://dashboard.gizlet.io/overview?x=1"), "https://dashboard.gizlet.io");
    assert.equal(normalizeOrigin("http://127.0.0.1:8788/"), "http://127.0.0.1:8788");
  });

  it("extracts bearer token case-insensitively", () => {
    const h1 = new Headers({ authorization: "Bearer tok_123" });
    const h2 = new Headers({ authorization: "bearer tok_456" });
    const h3 = new Headers({ authorization: "Basic abc" });
    assert.equal(extractBearer(h1), "tok_123");
    assert.equal(extractBearer(h2), "tok_456");
    assert.equal(extractBearer(h3), null);
  });

  it("compares tokens in constant time", async () => {
    assert.equal(await timingSafeEqual("secret-token-1", "secret-token-1"), true);
    assert.equal(await timingSafeEqual("secret-token-1", "secret-token-2"), false);
    assert.equal(await timingSafeEqual("short", "much-longer-token"), false);
  });

  it("unconditionally rejects Origin: null on mutating requests (sandboxed frame defense)", () => {
    const env = { DASHBOARD_ORIGIN: "https://dashboard.gizlet.io" };
    const req = new Request("https://dashboard.gizlet.io/api/v1/blog/posts", {
      method: "POST",
      headers: { origin: "null", "content-type": "application/json" },
      body: "{}",
    });
    assert.deepEqual(checkCsrf(req, env, { usedCookie: true })?.code, "invalid_origin");
    assert.deepEqual(checkCsrf(req, env, { usedCookie: false })?.code, "invalid_origin");
  });

  it("requires exact DASHBOARD_ORIGIN and JSON content-type for cookie-auth mutations", () => {
    const env = { DASHBOARD_ORIGIN: "https://dashboard.gizlet.io" };
    const badOrigin = new Request("https://dashboard.gizlet.io/api/v1/featured", {
      method: "PUT",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
    });
    assert.equal(checkCsrf(badOrigin, env, { usedCookie: true })?.status, 403);

    const missingOrigin = new Request("https://dashboard.gizlet.io/api/v1/featured", {
      method: "PUT",
      headers: { "content-type": "application/json" },
    });
    assert.equal(checkCsrf(missingOrigin, env, { usedCookie: true })?.status, 403);

    const wrongCt = new Request("https://dashboard.gizlet.io/api/v1/featured", {
      method: "PUT",
      headers: { origin: "https://dashboard.gizlet.io", "content-type": "text/plain" },
    });
    assert.equal(checkCsrf(wrongCt, env, { usedCookie: true })?.status, 400);

    const valid = new Request("https://dashboard.gizlet.io/api/v1/featured", {
      method: "PUT",
      headers: { origin: "https://dashboard.gizlet.io", "content-type": "application/json; charset=utf-8" },
    });
    assert.equal(checkCsrf(valid, env, { usedCookie: true }), null);

    const validImg = new Request("https://dashboard.gizlet.io/api/v1/blog/images", {
      method: "POST",
      headers: { origin: "https://dashboard.gizlet.io", "content-type": "image/png" },
    });
    assert.equal(checkCsrf(validImg, env, { usedCookie: true }, { allowImage: true }), null);
  });

  it("allows bearer API requests without Origin, but still rejects mismatched Origin", () => {
    const env = { DASHBOARD_ORIGIN: "https://dashboard.gizlet.io" };
    const cli = new Request("https://dashboard.gizlet.io/api/v1/blog/posts", {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    assert.equal(checkCsrf(cli, env, { usedCookie: false }), null);

    const cross = new Request("https://dashboard.gizlet.io/api/v1/blog/posts", {
      method: "POST",
      headers: { origin: "https://gizlet.io", "content-type": "application/json" },
    });
    assert.equal(checkCsrf(cross, env, { usedCookie: false })?.status, 403);
  });

  it("verifies signed Better Auth cookies and bearer tokens without mutating DB", async () => {
    const secret = "test-secret-0123456789abcdef0123456789abcdef";
    const token = "raw_session_token_abc123";
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", key, enc.encode(token));
    const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)));
    const signed = encodeURIComponent(`${token}.${b64}`);

    // HTTPS expects __Secure- cookie name
    const httpsEnv = { SITE_ORIGIN: "https://gizlet.io", BETTER_AUTH_SECRET: secret };
    const okHttps = await resolveSessionToken(
      new Headers({ cookie: `__Secure-better-auth.session_token=${signed}` }),
      httpsEnv,
    );
    assert.deepEqual(okHttps, { token, usedCookie: true });

    // Non-secure cookie name rejected on HTTPS
    const wrongName = await resolveSessionToken(
      new Headers({ cookie: `better-auth.session_token=${signed}` }),
      httpsEnv,
    );
    assert.equal(wrongName, null);

    // Tampered signature rejected
    const tampered = await resolveSessionToken(
      new Headers({ cookie: `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.AAAA${b64.slice(4)}`)}` }),
      httpsEnv,
    );
    assert.equal(tampered, null);

    // Raw bearer session token accepted
    const rawBearer = await resolveSessionToken(
      new Headers({ authorization: `Bearer ${token}` }),
      httpsEnv,
    );
    assert.deepEqual(rawBearer, { token, usedCookie: false });

    // Signed bearer session token accepted & invalid signed bearer rejected
    const signedBearer = await resolveSessionToken(
      new Headers({ authorization: `Bearer ${signed}` }),
      httpsEnv,
    );
    assert.deepEqual(signedBearer, { token, usedCookie: false });

    const badSignedBearer = await resolveSessionToken(
      new Headers({ authorization: `Bearer ${token}.invalid_sig` }),
      httpsEnv,
    );
    assert.equal(badSignedBearer, null);
  });
});

describe("RBAC role helpers", () => {
  it("enforces admin superset and strict separation between editor and curator", () => {
    assert.equal(hasRole(["admin"], "editor"), true);
    assert.equal(hasRole(["admin"], "curator"), true);
    assert.equal(hasRole(["admin"], "admin"), true);
    assert.equal(hasRole(["editor"], "editor"), true);
    assert.equal(hasRole(["editor"], "curator"), false);
    assert.equal(hasRole(["editor"], "admin"), false);
    assert.equal(hasRole(["curator"], "curator"), true);
    assert.equal(hasRole(["curator"], "editor"), false);
    assert.equal(hasRole(["curator"], "admin"), false);
    assert.deepEqual(orderRoles(["curator", "admin", "editor", "curator"]), ["admin", "editor", "curator"]);
    assert.equal(isRole("admin"), true);
    assert.equal(isRole("superadmin"), false);
  });

  it("parses BOOTSTRAP_ADMINS strictly and ignores malformed or mutable entries", () => {
    const empty = parseBootstrapAdmins(undefined);
    assert.equal(empty.ids.size, 0);
    assert.equal(empty.emails.size, 0);

    const parsed = parseBootstrapAdmins(
      " , id:usr_01J, EMAIL:Ops@Gizlet.io , id: , email:bad-no-at, handle:idy, github:idy, usr_bare, bare@gizlet.io, id:bad space, email:bad space@gizlet.io ",
    );
    assert.deepEqual([...parsed.ids], ["usr_01J"]);
    assert.deepEqual([...parsed.emails], ["ops@gizlet.io"]);
  });

  it("matches bootstrap admins by immutable id or verified email only", () => {
    const raw = "id:usr_boot_1,email:ops@gizlet.io";

    // Exact id match works even when email is different or unverified
    assert.equal(isBootstrapAdmin({ id: "usr_boot_1", email: "other@example.com", emailVerified: false }, raw), true);
    // Id match is exact (case-sensitive)
    assert.equal(isBootstrapAdmin({ id: "USR_BOOT_1", email: "other@example.com", emailVerified: true }, raw), false);
    // Email match is case-insensitive ONLY when emailVerified === true
    assert.equal(isBootstrapAdmin({ id: "usr_other", email: "OPS@GIZLET.IO", emailVerified: true }, raw), true);
    assert.equal(isBootstrapAdmin({ id: "usr_other", email: "ops@gizlet.io", emailVerified: false }, raw), false);
    assert.equal(isBootstrapAdmin({ id: "usr_other", email: "ops@gizlet.io", emailVerified: null }, raw), false);
    assert.equal(isBootstrapAdmin({ id: "usr_other", email: "ops@gizlet.io" }, raw), false);
    // Empty config matches nobody
    assert.equal(isBootstrapAdmin({ id: "usr_boot_1", email: "ops@gizlet.io", emailVerified: true }, ""), false);
  });

  it("overlays bootstrap admin onto dynamic DB roles cleanly", () => {
    assert.deepEqual(effectiveRoles([], true), ["admin"]);
    assert.deepEqual(effectiveRoles(["curator"], true), ["admin", "curator"]);
    assert.deepEqual(effectiveRoles(["admin", "editor"], true), ["admin", "editor"]);
    assert.deepEqual(effectiveRoles(["curator", "editor"], false), ["editor", "curator"]);
    assert.deepEqual(effectiveRoles([], false), []);
  });
});

describe("sandboxed blog preview CSP", () => {
  it("never includes allow-same-origin and restricts frame-ancestors to dashboard origin", () => {
    const csp = frameCsp("https://dashboard.gizlet.io");
    assert.ok(csp.includes("sandbox allow-scripts"));
    assert.equal(csp.includes("allow-same-origin"), false);
    assert.ok(csp.includes("frame-ancestors https://dashboard.gizlet.io"));
    assert.ok(csp.includes("base-uri 'none'"));
    assert.ok(csp.includes("form-action 'none'"));

    const html = previewPageHtml("https://dashboard.gizlet.io");
    assert.ok(html.includes('data-preview="https://dashboard.gizlet.io"'));
    assert.ok(html.includes('src="https://dashboard.gizlet.io/static/blog-frame.js"'));
  });

  it("extracts html live fenced blocks in order", () => {
    const md = [
      "# Heading",
      "```js",
      "console.log(1)",
      "```",
      "```html live",
      "<div>First</div>",
      "```",
      "```html   live",
      "<div>Second</div>",
      "```",
    ].join("\n");
    assert.deepEqual(liveBlocks(md), ["<div>First</div>", "<div>Second</div>"]);
  });
});
