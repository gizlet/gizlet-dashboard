import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { Env } from "../env.ts";
import { apiError, withPg } from "../auth.ts";
import { fromMs, markExploreFacetsDirty, withTransaction } from "../lib/pg.ts";

/**
 * Local development & test seeding routes.
 * Strictly disabled in production (`DEV_HOST_OVERRIDE !== "1"` always returns 404).
 */
export const devRoutes = new Hono<{ Bindings: Env }>();

function signCookieValue(value: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  return crypto.subtle
    .importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    .then((key) => crypto.subtle.sign("HMAC", key, enc.encode(value)))
    .then((sig) => {
      const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)));
      return encodeURIComponent(`${value}.${b64}`);
    });
}

devRoutes.use("/api/v1/dev/*", async (c, next) => {
  if (c.env.DEV_HOST_OVERRIDE !== "1") {
    return apiError(c, 404, "not_found", "Not found");
  }
  return next();
});

/** Create a user, optional staff roles, session token + signed cookie, and optional personal API key. */
devRoutes.post("/api/v1/dev/user", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    id?: string;
    name?: string;
    email?: string;
    emailVerified?: boolean;
    handle?: string | null;
    githubLogin?: string | null;
    roles?: string[];
    clientId?: string | null;
    apiKeyScopes?: string[];
    createdAt?: string;
    expiresAt?: string;
    updatedAt?: string;
  };
  const userId = body.id ?? `usr_${randomUUID().slice(0, 8)}`;
  const name = body.name ?? userId;
  const email = body.email ?? `${userId}@example.test`;
  const emailVerified = body.emailVerified !== false;
  const token = randomBytes(24).toString("base64url");
  const sessionId = `ses_${randomUUID().slice(0, 12)}`;
  const createdAt = body.createdAt ?? new Date().toISOString();
  const expiresAt = body.expiresAt ?? new Date(Date.now() + 7 * 86_400_000).toISOString();
  const updatedAt = body.updatedAt ?? new Date().toISOString();

  return withPg(c.env, c.executionCtx, async (pool) => {
    await pool.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", handle, "githubLogin", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, now())
       ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, "emailVerified" = excluded."emailVerified", handle = excluded.handle, "githubLogin" = excluded."githubLogin"`,
      [userId, name, email, emailVerified, body.handle ?? null, body.githubLogin ?? null, createdAt],
    );
    await pool.query(`DELETE FROM "staffRole" WHERE "userId" = $1`, [userId]);
    for (const role of body.roles ?? []) {
      await pool.query(`INSERT INTO "staffRole" ("userId", role) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [userId, role]);
    }
    await pool.query(
      `INSERT INTO "session" (id, "expiresAt", token, "createdAt", "updatedAt", "userId", "clientId")
       VALUES ($1, $2, $3, now(), $4, $5, $6)`,
      [sessionId, expiresAt, token, updatedAt, userId, body.clientId ?? null],
    );

    let apiKey: string | null = null;
    if (body.apiKeyScopes?.length) {
      apiKey = `gzk_${randomBytes(32).toString("base64url")}`;
      const digest = createHash("sha256").update(apiKey).digest("hex");
      await pool.query(
        `INSERT INTO personal_api_key (id, user_id, name, prefix, digest, scopes) VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), userId, "dev-key", apiKey.slice(0, 12), digest, body.apiKeyScopes],
      );
    }

    const signedCookie = await signCookieValue(token, c.env.BETTER_AUTH_SECRET);
    return c.json(
      {
        user_id: userId,
        session_id: sessionId,
        email,
        session_token: token,
        cookie: `better-auth.session_token=${signedCookie}`,
        expires_at: expiresAt,
        updated_at: updatedAt,
        api_key: apiKey,
      },
      201,
      { "cache-control": "no-store" },
    );
  });
});

/** Inspect raw Postgres session row in tests to verify read-only auth never mutates or deletes sessions. */
devRoutes.get("/api/v1/dev/session/:token", async (c) => {
  const token = c.req.param("token");
  return withPg(c.env, c.executionCtx, async (pool) => {
    const { rows } = await pool.query<{ id: string; expiresAt: Date | string; updatedAt: Date | string }>(
      `SELECT id, "expiresAt", "updatedAt" FROM "session" WHERE token = $1`,
      [token],
    );
    const row = rows[0];
    if (!row) return c.json({ exists: false }, 200, { "cache-control": "no-store" });
    return c.json(
      {
        exists: true,
        id: row.id,
        expires_at: new Date(row.expiresAt).toISOString(),
        updated_at: new Date(row.updatedAt).toISOString(),
      },
      200,
      { "cache-control": "no-store" },
    );
  });
});

/** Seed representative sample gizlets, releases, comments, blog posts, wants, links, seasons, and probes. */
devRoutes.post("/api/v1/dev/seed", async (c) => {
  const now = Date.now();
  const nowDate = fromMs(now);
  const hourSec = Math.floor(now / 1000 / 3600) * 3600;
  const spec = JSON.stringify({ id: "sample", name: "Sample", version: "1.0.0", packages: [] });
  const seedUserCreated = fromMs(now - 60 * 86_400_000);

  await withTransaction(c.env, async (client) => {
    await client.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       VALUES
         ('usr_player', 'Player One', 'player1@seed.test', true, $1, $1),
         ('u1', 'Voter One', 'u1@seed.test', true, $1, $1),
         ('u2', 'Voter Two', 'u2@seed.test', true, $1, $1)
       ON CONFLICT (id) DO NOTHING`,
      [seedUserCreated],
    );

    await client.query(
      `INSERT INTO seasons (number, started_at, tiers)
       VALUES (0, $1, '[0,100,300,800,2000,5000,10000]'::jsonb)
       ON CONFLICT (number) DO UPDATE SET started_at = excluded.started_at`,
      [fromMs(now - 30 * 86_400_000)],
    );

    await client.query(
      `INSERT INTO gizlets
        (repo, owner, name_repo, repository_id, app_id, name, names, description, kind, category, platform, tags, permissions, latest_tag, stable_tag, version, downloads, visibility, visibility_locked, publish, marks, score, flame, created_at, updated_at, checked_at)
       VALUES
        ('github.com/gizlet/overeaten', 'gizlet', 'overeaten', 1001, 'overeaten', 'Overeaten', '{"zh-CN":"自助大胃王"}'::jsonb, '3D handheld buffet game', 'app', 'game', 'native', ARRAY['arcade']::text[], ARRAY[]::text[], 'v1.4.2', 'v1.4.2', '1.4.2', 12940, 'listed', true, true, ARRAY['scanned']::text[], 92, 4820, $1, $1, $1),
        ('gizlet.io/kuro/pixel-synth', 'kuro', 'pixel-synth', 2001, 'pixel-synth', 'Pixel Synth Pocket', '{"zh-CN":"口袋像素合成器"}'::jsonb, 'Chiptune synth for handhelds', 'app', 'app', 'native', ARRAY['media']::text[], ARRAY[]::text[], 'v0.3.0', 'v0.3.0', '0.3.0', 610, 'published', false, true, ARRAY[]::text[], 55, 215, $1, $1, $1),
        ('github.com/momo-dev/gba-companion', 'momo-dev', 'gba-companion', 1002, 'gba-companion', 'GBA Companion', '{"zh-Hans":"GBA 伴侣"}'::jsonb, 'Pocket utility', 'app', 'game', 'gba', ARRAY['rpg']::text[], ARRAY[]::text[], 'v1.0.1', 'v1.0.1', '1.0.1', 340, 'published', false, true, ARRAY[]::text[], 48, 98, $1, $1, $1),
        ('github.com/gizlet/runtime-godot4', 'gizlet', 'runtime-godot4', 1003, 'runtime-godot4', 'Godot 4 Runtime', '{}'::jsonb, 'Shared Godot 4 runtime', 'runtime', 'app', NULL, ARRAY[]::text[], ARRAY[]::text[], 'v4.4.0', 'v4.4.0', '4.4.0', 9210, 'published', false, true, ARRAY['scanned']::text[], 70, 0, $1, $1, $1),
        ('github.com/gizlet/installer-nes', 'gizlet', 'installer-nes', 1005, 'io.gizlet.installer-nes', 'NES Installer', '{"zh-CN":"NES 安装器"}'::jsonb, 'Scan volumes and install NES ROM shells', 'app', 'app', 'native', ARRAY['installer']::text[], ARRAY['apps.read','apps.launch','assets.scan','store.install']::text[], 'v0.1.0', 'v0.1.0', '0.1.0', 420, 'listed', true, true, ARRAY['scanned']::text[], 84, 350, $1, $1, $1),
        ('github.com/gizlet/shelf-launcher', 'gizlet', 'shelf-launcher', 1006, 'io.gizlet.shelf-launcher', 'Shelf Launcher', '{"zh-CN":"书架启动器"}'::jsonb, 'Custom handheld home screen', 'app', 'app', 'native', ARRAY['launcher']::text[], ARRAY['apps.read','apps.launch']::text[], 'v0.4.0', 'v0.4.0', '0.4.0', 510, 'listed', true, true, ARRAY['scanned']::text[], 81, 300, $1, $1, $1),
        ('github.com/retro-fan/pm-classic', 'retro-fan', 'pm-classic', 1007, 'dev.retro-fan.pm-classic', 'PM Classic', '{}'::jsonb, 'Legacy PortMaster package', 'app', 'game', 'portmaster', ARRAY['action']::text[], ARRAY[]::text[], 'v1.0.0', 'v1.0.0', '1.0.0', 150, 'published', true, true, ARRAY[]::text[], 60, 80, $1, $1, $1)
       ON CONFLICT (repo) DO UPDATE SET
        name = excluded.name,
        names = excluded.names,
        description = excluded.description,
        kind = excluded.kind,
        category = excluded.category,
        platform = excluded.platform,
        tags = excluded.tags,
        permissions = excluded.permissions,
        latest_tag = excluded.latest_tag,
        stable_tag = excluded.stable_tag,
        version = excluded.version,
        downloads = excluded.downloads,
        visibility = excluded.visibility,
        visibility_locked = excluded.visibility_locked,
        publish = excluded.publish,
        awesome = false,
        hero = false,
        marks = excluded.marks,
        score = excluded.score,
        flame = excluded.flame,
        updated_at = excluded.updated_at,
        checked_at = excluded.checked_at`,
      [nowDate],
    );

    await client.query(
      `INSERT INTO releases (repo, tag, version, status, revision, error, warnings, spec_json, mirrored, published_at, updated_at, scan, source)
       VALUES
        ('github.com/gizlet/overeaten', 'v1.4.2', '1.4.2', 'ready', 1, NULL, '[]'::jsonb, $1::jsonb, true, $2, $2, 'clean', 'github'),
        ('gizlet.io/kuro/pixel-synth', 'v0.3.0', '0.3.0', 'ready', 2, NULL, '[]'::jsonb, $1::jsonb, true, $2, $2, NULL, 'uploaded'),
        ('github.com/momo-dev/gba-companion', 'v1.0.1', '1.0.1', 'checking', 1, NULL, '["missing cover art"]'::jsonb, $1::jsonb, false, $3, $3, NULL, 'github'),
        ('github.com/gizlet/runtime-godot4', 'v4.4.0', '4.4.0', 'failed', 1, 'manifest mismatch', '[]'::jsonb, $1::jsonb, false, $4, $4, NULL, 'github'),
        ('github.com/gizlet/installer-nes', 'v0.1.0', '0.1.0', 'ready', 1, NULL, '[]'::jsonb, $1::jsonb, true, $2, $2, 'clean', 'github'),
        ('github.com/gizlet/shelf-launcher', 'v0.4.0', '0.4.0', 'ready', 1, NULL, '[]'::jsonb, $1::jsonb, true, $2, $2, 'clean', 'github'),
        ('github.com/retro-fan/pm-classic', 'v1.0.0', '1.0.0', 'ready', 1, NULL, '[]'::jsonb, $1::jsonb, true, $2, $2, NULL, 'github')
       ON CONFLICT (repo, tag) DO UPDATE SET
        version = excluded.version,
        status = excluded.status,
        revision = excluded.revision,
        error = excluded.error,
        warnings = excluded.warnings,
        spec_json = excluded.spec_json,
        mirrored = excluded.mirrored,
        published_at = excluded.published_at,
        updated_at = excluded.updated_at,
        scan = excluded.scan,
        source = excluded.source`,
      [spec, nowDate, fromMs(now - 45 * 60 * 1000), fromMs(now - 60 * 1000)],
    );

    await client.query(
      `INSERT INTO packages (repo, tag, file, target, tier, entry, size, sha256, object, revision)
       VALUES
        ('github.com/gizlet/overeaten', 'v1.4.2', 'overeaten-arm64.gzl', 'aarch64-unknown-linux-gnu', 'lite', 'overeaten', 1024000, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'github.com/gizlet/overeaten/v1.4.2/packages/r1/overeaten-arm64.gzl', 1),
        ('gizlet.io/kuro/pixel-synth', 'v0.3.0', 'pixel-synth.gzl', 'aarch64-unknown-linux-gnu', 'lite', 'synth', 512000, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'gizlet.io/kuro/pixel-synth/v0.3.0/packages/r2/pixel-synth.gzl', 2),
        ('github.com/gizlet/installer-nes', 'v0.1.0', 'installer-nes.gzl', 'aarch64-unknown-linux-gnu', 'lite', 'installer-nes', 256000, 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 'github.com/gizlet/installer-nes/v0.1.0/packages/r1/installer-nes.gzl', 1),
        ('github.com/gizlet/shelf-launcher', 'v0.4.0', 'shelf-launcher.gzl', 'aarch64-unknown-linux-gnu', 'lite', 'shelf-launcher', 384000, 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd', 'github.com/gizlet/shelf-launcher/v0.4.0/packages/r1/shelf-launcher.gzl', 1),
        ('github.com/retro-fan/pm-classic', 'v1.0.0', 'pm-classic.gzl', 'aarch64-unknown-linux-gnu', 'lite', 'pm-classic', 768000, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 'github.com/retro-fan/pm-classic/v1.0.0/packages/r1/pm-classic.gzl', 1)
       ON CONFLICT (repo, tag, file) DO UPDATE SET
        target = excluded.target,
        tier = excluded.tier,
        entry = excluded.entry,
        size = excluded.size,
        sha256 = excluded.sha256,
        object = excluded.object,
        revision = excluded.revision`,
    );

    await client.query(
      `INSERT INTO hosted_builds
        (repo, build, version, tag, status, toml, source, created_by, created_at, expires_at, submitted_at)
       VALUES
        ('gizlet.io/kuro/pixel-synth', 1, '0.2.0', 'v0.2.0-dev.1', 'submitted', 'id = "pixel-synth"', 'web', 'usr_kuro', $1, $2, $1),
        ('gizlet.io/kuro/pixel-synth', 2, '0.3.0', 'v0.3.0', 'submitted', 'id = "pixel-synth"', 'web', 'usr_kuro', $3, $4, $3),
        ('gizlet.io/kuro/pixel-synth', 3, '0.4.0', 'v0.4.0-dev.3', 'expired', 'id = "pixel-synth"', 'web', 'usr_kuro', $3, $3, NULL),
        ('github.com/gizlet/runtime-godot4', 1, '4.4.0', 'v4.4.0-dev.1', 'submitted', 'id = "runtime-godot4"', 'github-actions', 'github:1003', $3, $4, $3)
       ON CONFLICT (repo, build) DO UPDATE SET
        version = excluded.version,
        tag = excluded.tag,
        status = excluded.status,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at,
        submitted_at = excluded.submitted_at`,
      [fromMs(now - 2 * 86_400_000), fromMs(now - 86_400_000), nowDate, fromMs(now + 86_400_000)],
    );

    await client.query(
      `INSERT INTO comments (id, repo, parent_id, user_id, author_name, author_github, developer, body, created_at, deleted_at)
       VALUES (1, 'github.com/gizlet/overeaten', NULL, 'usr_player', 'Player One', 'player1', false, 'Runs locked 60fps on R36MAX2!', $1, NULL)
       ON CONFLICT (id) DO UPDATE SET
        body = excluded.body,
        deleted_at = NULL`,
      [nowDate],
    );
    await client.query(
      "SELECT setval(pg_get_serial_sequence('comments', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM comments), 1))",
    );

    await client.query(
      `INSERT INTO links (id, gizlet, repo, repository_id, user_id, expires_at, created_at)
       VALUES ('eat', 'id:1001', 'github.com/gizlet/overeaten', 1001, NULL, NULL, $1)
       ON CONFLICT (id) DO UPDATE SET
        gizlet = excluded.gizlet,
        repo = excluded.repo,
        repository_id = excluded.repository_id,
        expires_at = NULL`,
      [nowDate],
    );

    await client.query(
      `INSERT INTO wants (handheld, user_id, created_at)
       VALUES ('r36h', 'u1', $1), ('r36h', 'u2', $1), ('rg35xxplus', 'u1', $1)
       ON CONFLICT (handheld, user_id) DO NOTHING`,
      [nowDate],
    );

    await client.query(
      `INSERT INTO fame_events (created_at, user_id, repo, action, detail, outcome)
       SELECT $1, 'u1', 'github.com/gizlet/overeaten', 'download', '{}'::jsonb, 'scored'
        WHERE NOT EXISTS (SELECT 1 FROM fame_events WHERE user_id = 'u1' AND repo = 'github.com/gizlet/overeaten' AND action = 'download')`,
      [nowDate],
    );

    await client.query(
      `INSERT INTO blog_posts
        (id, slug, title, summary, body, source_locale, category, tags, format, revision, published_slug, published_title, published_summary, published_body, published_source_locale, published_category, published_tags, published_format, published_at, revised_at, created_by, updated_by, published_by, created_at, updated_at)
       VALUES
        (1, 'hello-dashboard', 'Welcome to Gizlet Dashboard', 'Seeded announcement post', '# Hello\n\nSeeded body.', 'en', 'news', ARRAY['dashboard']::text[], 'markdown', 1, 'hello-dashboard', 'Welcome to Gizlet Dashboard', 'Seeded announcement post', '# Hello\n\nSeeded body.', 'en', 'news', ARRAY['dashboard']::text[], 'markdown', $1, $1, 'seed', 'seed', 'seed', $1, $1)
       ON CONFLICT (id) DO NOTHING`,
      [nowDate],
    );
    await client.query(
      "SELECT setval(pg_get_serial_sequence('blog_posts', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM blog_posts), 1))",
    );

    await markExploreFacetsDirty(c.env, client);
  });

  await c.env.STATUS_DB.batch([
    c.env.STATUS_DB.prepare(
      `INSERT OR REPLACE INTO status_probes (bucket, host, country, probe, region, city, asn, http_status, latency_ms)
       VALUES (?1, 'gizlet.io', 'US', 0, 'us', 'New York', 15169, 200, 112),
              (?1, 'gizlet.io', 'JP', 0, 'jp', 'Tokyo', 2497, 200, 84),
              (?1, 'gizlet.io', 'CN', 1, 'cn-sh', 'Shanghai', 4134, 200, 165),
              (?1, 'gizlet.io', 'CN', 5, 'cn-fz', 'Fuzhou', 4837, NULL, 420),
              (?1, 'gizlet.cc', 'US', 0, 'us', 'New York', 15169, 200, 190),
              (?1, 'gizlet.cc', 'JP', 0, 'jp', 'Tokyo', 2497, 200, 110),
              (?1, 'gizlet.cc', 'CN', 0, 'cn-bj', 'Beijing', 4808, 200, 58),
              (?1, 'gizlet.cc', 'CN', 5, 'cn-fz', 'Fuzhou', 4837, NULL, 240),
              (?1, 'gizlet.cc#ip', 'US', 0, 'us', 'New York', 15169, 200, 185),
              (?1, 'gizlet.cc#ip', 'JP', 0, 'jp', 'Tokyo', 2497, 200, 105),
              (?1, 'gizlet.cc#ip', 'CN', 0, 'cn-bj', 'Beijing', 4808, 200, 54),
              (?1, 'gizlet.cc#ip', 'CN', 5, 'cn-fz', 'Fuzhou', 4837, 200, 88)`,
    ).bind(hourSec),
  ]).catch(() => {});

  // Seed sample platform release manifests in local R2 for /api/v1/ops/health
  await Promise.all([
    c.env.BUCKET.put("releases/v0.9.0/manifest.json", JSON.stringify({ tag: "v0.9.0" })),
    c.env.BUCKET.put("releases/v0.9.0/manifest.json.sig", "sig"),
    c.env.BUCKET.put("releases/v0.9.1-dev.2/manifest.json", JSON.stringify({ tag: "v0.9.1-dev.2" })),
    c.env.BUCKET.put("macos/latest.json", JSON.stringify({ manifest: JSON.stringify({ tag: "v0.2.1" }), signature: "sig" })),
    c.env.BUCKET.put("windows/update.json", JSON.stringify({ manifest: JSON.stringify({ tag: "v0.2.1" }), signature: "sig" })),
  ]).catch(() => {});

  return c.json({ ok: true }, 200, { "cache-control": "no-store" });
});
