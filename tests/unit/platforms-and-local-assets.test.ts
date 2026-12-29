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
      SITE_ORIGIN: "https://gizlet.io",
      DASHBOARD_ORIGIN: "https://dashboard.gizlet.io",
      DL_ORIGIN: "https://gizlet.io/assets",
      ADMIN_TOKEN: "test-admin-token",
    } as PgEnv & Record<string, unknown>,
    pool,
  );
  return {
    pool,
    env: env as unknown as Env,
    async close() {
      await pool.end();
      await server.stop();
      await db.close();
    },
  };
}

describe("platforms CRUD and requires_local_assets curation guards", () => {
  it("lists, creates, and updates platforms with admin RBAC, alias conflict checks, system protection, and audit logs", async () => {
    const pg = await makePgTestDb();
    try {
      const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
      const req = (path: string, method = "GET", body?: unknown, token = "test-admin-token") =>
        app.fetch(
          new Request(`https://dashboard.gizlet.io${path}`, {
            method,
            headers: {
              Authorization: `Bearer ${token}`,
              ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
          }),
          pg.env,
          ctx,
        );

      // Seeded 36 platforms
      const listRes = await req("/api/v1/platforms");
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as {
        platforms: { id: string; enabled: boolean; system: boolean; sort_order: number }[];
      };
      assert.equal(listBody.platforms.length, 36);
      assert.equal(listBody.platforms.find((p) => p.id === "native")?.system, true);
      assert.equal(listBody.platforms.find((p) => p.id === "port")?.system, true);
      assert.equal(listBody.platforms.find((p) => p.id === "portmaster")?.enabled, false);

      // Create new platform
      const createRes = await req("/api/v1/platforms", "POST", {
        id: "c64",
        name: "C64",
        names: { "zh-CN": "康懋达64" },
        color: "#3F51B5",
        aliases: ["Commodore64"],
        folder_hints: ["c64", "commodore64"],
        sort_order: 370,
        enabled: true,
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        platform: { id: string; color: string; aliases: string[]; names: Record<string, string>; system: boolean };
      };
      assert.equal(created.platform.id, "c64");
      assert.equal(created.platform.color, "#3f51b5");
      assert.deepEqual(created.platform.aliases, ["commodore64"]);
      assert.equal(created.platform.names["zh-CN"], "康懋达64");
      assert.equal(created.platform.system, false);

      // Duplicate ID or conflicting alias -> 409
      assert.equal(
        (await req("/api/v1/platforms", "POST", { id: "c64", name: "Dup", color: "#111111" })).status,
        409,
      );
      assert.equal(
        (await req("/api/v1/platforms", "POST", { id: "amiga", name: "Amiga", color: "#111111", aliases: ["commodore64"] })).status,
        409,
      );

      // Update platform metadata
      const patchRes = await req("/api/v1/platforms/c64", "PATCH", {
        name: "Commodore 64",
        enabled: false,
        sort_order: 375,
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as {
        platform: { name: string; enabled: boolean; sort_order: number };
      };
      assert.equal(patched.platform.name, "Commodore 64");
      assert.equal(patched.platform.enabled, false);
      assert.equal(patched.platform.sort_order, 375);

      // Concurrent PATCHes on disjoint fields preserve both updates cleanly
      const [pColor, pOrder] = await Promise.all([
        req("/api/v1/platforms/c64", "PATCH", { color: "#123456" }),
        req("/api/v1/platforms/c64", "PATCH", { sort_order: 380 }),
      ]);
      assert.equal(pColor.status, 200);
      assert.equal(pOrder.status, 200);
      const afterConcurrent = (
        await (await req("/api/v1/platforms")).json()
      ) as { platforms: { id: string; color: string; sort_order: number }[] };
      const c64 = afterConcurrent.platforms.find((p) => p.id === "c64");
      assert.equal(c64?.color, "#123456");
      assert.equal(c64?.sort_order, 380);

      // Concurrent POSTs claiming the same alias: exactly one succeeds, one returns 409
      const [c1, c2] = await Promise.all([
        req("/api/v1/platforms", "POST", { id: "zx", name: "ZX", color: "#222222", aliases: ["speccy"] }),
        req("/api/v1/platforms", "POST", { id: "amstrad", name: "Amstrad", color: "#333333", aliases: ["speccy"] }),
      ]);
      assert.deepEqual([c1.status, c2.status].sort(), [201, 409]);

      // System platforms cannot be disabled
      const disableNative = await req("/api/v1/platforms/native", "PATCH", { enabled: false });
      assert.equal(disableNative.status, 400);
      const disablePort = await req("/api/v1/platforms/port", "PATCH", { enabled: false });
      assert.equal(disablePort.status, 400);

      // Audit logs written for platform.create and platform.update (including concurrent writes)
      const audits = (
        await pg.pool.query(
          "SELECT action, target_type, target_id FROM dashboard.audit_logs WHERE target_type = 'platform' ORDER BY id ASC",
        )
      ).rows;
      assert.equal(audits.length, 5);
      assert.deepEqual(audits.slice(0, 4), [
        { action: "platform.create", target_type: "platform", target_id: "c64" },
        { action: "platform.update", target_type: "platform", target_id: "c64" },
        { action: "platform.update", target_type: "platform", target_id: "c64" },
        { action: "platform.update", target_type: "platform", target_id: "c64" },
      ]);
      assert.equal(audits[4]?.action, "platform.create");
      assert.ok(["zx", "amstrad"].includes(audits[4]?.target_id));
    } finally {
      await pg.close();
    }
  });

  it("blocks awesome and hero curation on requires_local_assets gizlets, filters by requires_local_assets, and excludes them from /api/v1/featured", async () => {
    const pg = await makePgTestDb();
    try {
      const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
      const now = new Date();

      await pg.pool.query(
        `INSERT INTO gizlets (repo, owner, name_repo, app_id, name, kind, category, platform, tags, latest_tag, stable_tag, version, visibility, publish, awesome, hero, requires_local_assets, flame, created_at, updated_at, checked_at)
         VALUES
           ('github.com/o/rom-shell', 'o', 'rom-shell', 'dev.o.romshell', 'ROM Shell', 'app', 'game', 'nes', ARRAY['action']::text[], 'v1.0.0', 'v1.0.0', '1.0.0', 'listed', true, false, false, true, 50, $1, $1, $1),
           ('github.com/o/homebrew', 'o', 'homebrew', 'dev.o.homebrew', 'NES Homebrew', 'app', 'game', 'nes', ARRAY['action']::text[], 'v1.0.0', 'v1.0.0', '1.0.0', 'listed', true, true, false, false, 40, $1, $1, $1)`,
        [now],
      );
      await pg.pool.query(
        `INSERT INTO releases (repo, tag, version, status, warnings, spec_json, published_at, updated_at)
         VALUES
           ('github.com/o/rom-shell', 'v1.0.0', '1.0.0', 'ready', '[]'::jsonb, '{}'::jsonb, $1, $1),
           ('github.com/o/homebrew', 'v1.0.0', '1.0.0', 'ready', '[]'::jsonb, '{}'::jsonb, $1, $1)`,
        [now],
      );

      const req = (path: string, method = "GET") =>
        app.fetch(
          new Request(`https://dashboard.gizlet.io${path}`, {
            method,
            headers: { Authorization: "Bearer test-admin-token" },
          }),
          pg.env,
          ctx,
        );

      // Filter by requires_local_assets=1 / 0
      const localOnly = (await (await req("/api/v1/gizlets?requires_local_assets=1")).json()) as {
        gizlets: { repo: string; requires_local_assets: boolean }[];
      };
      assert.deepEqual(localOnly.gizlets.map((g) => g.repo), ["github.com/o/rom-shell"]);
      assert.equal(localOnly.gizlets[0]?.requires_local_assets, true);

      const downloadPlay = (await (await req("/api/v1/gizlets?requires_local_assets=0")).json()) as {
        gizlets: { repo: string; requires_local_assets: boolean }[];
      };
      assert.deepEqual(downloadPlay.gizlets.map((g) => g.repo), ["github.com/o/homebrew"]);
      assert.equal(downloadPlay.gizlets[0]?.requires_local_assets, false);

      // Reject setting awesome=true or hero=true on requires_local_assets gizlets
      const setAwesome = await req("/api/v1/gizlets/github.com/o/rom-shell/awesome", "PUT");
      assert.equal(setAwesome.status, 400);
      const setHero = await req("/api/v1/gizlets/github.com/o/rom-shell/hero", "PUT");
      assert.equal(setHero.status, 400);

      // Clearing awesome/hero (DELETE) stays allowed
      const clearAwesome = await req("/api/v1/gizlets/github.com/o/rom-shell/awesome", "DELETE");
      assert.equal(clearAwesome.status, 200);

      // /api/v1/featured excludes requires_local_assets gizlets
      const feat = (await (await req("/api/v1/featured")).json()) as {
        gizlets: { repo: string }[];
        awesome: { repo: string }[];
        listed_by_shelf: Record<string, number>;
      };
      assert.deepEqual(feat.gizlets.map((g) => g.repo), ["github.com/o/homebrew"]);
      assert.deepEqual(feat.awesome.map((g) => g.repo), ["github.com/o/homebrew"]);
      assert.equal(feat.listed_by_shelf.game, 1);
    } finally {
      await pg.close();
    }
  });
});
