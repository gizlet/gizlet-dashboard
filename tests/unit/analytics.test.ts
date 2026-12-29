import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { servePGlite } from "../../scripts/pg-server.ts";
import pg from "pg";
import {
  analyticsDataset,
  buildBaseWhere,
  escapeSqlString,
  parseCategoryFilter,
  parseCountryFilter,
  parseIpFilter,
  parseRange,
  parseRouteGroupFilter,
  parseSiteFilter,
} from "../../worker/lib/analytics.ts";
import {
  computeFunnelsModel,
  LOW_CARDINALITY_IP_MAX_DEVICES,
  normalizeIpPrefix,
  queryAnalyticsFunnels,
  type FunnelComputeInput,
  type PgFunnelSnapshot,
} from "../../worker/lib/analytics-funnels.ts";

test("analytics filter parsers strictly allowlist values and reject SQL injection attempts", () => {
  assert.equal(parseRange("24h"), "24h");
  assert.equal(parseRange("90d"), "90d");
  assert.equal(parseRange("365d; DROP TABLE"), "7d");

  assert.equal(parseSiteFilter("gizlet.cc"), "gizlet.cc");
  assert.equal(parseSiteFilter("ALL"), "all");
  assert.equal(parseSiteFilter("gizlet.cc' OR '1'='1"), "all");

  assert.equal(parseCountryFilter("cn"), "CN");
  assert.equal(parseCountryFilter("USA"), null);
  assert.equal(parseCountryFilter("C'"), null);

  assert.equal(parseIpFilter("113.87.12.34"), "113.87.12.34");
  assert.equal(parseIpFilter("2409:8a55::1"), "2409:8a55::1");
  assert.equal(parseIpFilter("1.1.1.1' OR 1=1"), null);

  assert.equal(parseCategoryFilter("gizlet_os"), "gizlet_os");
  assert.equal(parseCategoryFilter("ai_agent"), "ai_agent");
  assert.equal(parseCategoryFilter("invalid"), null);

  assert.equal(parseRouteGroupFilter("api.os_latest"), "api.os_latest");
  assert.equal(parseRouteGroupFilter("api.os_latest; --"), null);

  assert.equal(escapeSqlString("a'b\\c"), "a''b\\\\c");
  assert.equal(analyticsDataset({ ANALYTICS_DATASET: "gizlet_http_v1" }), "gizlet_http_v1");
  assert.throws(() => analyticsDataset({ ANALYTICS_DATASET: "bad-name; drop" }));
});

test("buildBaseWhere composes interval, probe exclusion, and site filters cleanly", () => {
  assert.equal(
    buildBaseWhere({ range: "24h", site: "all", includeProbes: false }),
    "timestamp >= NOW() - INTERVAL '24' HOUR AND blob4 != 'probe'",
  );
  assert.equal(
    buildBaseWhere({ range: "30d", site: "gizlet.cc", includeProbes: true }),
    "timestamp >= NOW() - INTERVAL '30' DAY AND blob1 = 'gizlet.cc'",
  );
});

test("normalizeIpPrefix preserves IPv4, unwraps ::ffff:, and masks IPv6 to /56", () => {
  assert.equal(normalizeIpPrefix("113.87.12.34"), "113.87.12.34");
  assert.equal(normalizeIpPrefix(" ::ffff:192.0.2.44 "), "192.0.2.44");
  assert.equal(normalizeIpPrefix("0:0:0:0:0:ffff:10.1.2.3"), "10.1.2.3");
  assert.equal(normalizeIpPrefix("2409:8a55:1234:5678:abcd:ef01:2345:6789"), "2409:8a55:1234:5600::/56");
  // Two RFC 4941 privacy suffixes on the same /56 household prefix normalize identically
  assert.equal(
    normalizeIpPrefix("2606:4700:1234:5601::a1"),
    normalizeIpPrefix("2606:4700:1234:56ff::b2"),
  );
  assert.equal(normalizeIpPrefix("2606:4700:1234:5601::a1%eth0"), "2606:4700:1234:5600::/56");
  assert.equal(normalizeIpPrefix(""), "");
});

function emptyPgSnapshot(): PgFunnelSnapshot {
  return {
    staffUserIds: new Set(),
    deviceToUser: new Map(),
    window: {
      activeOsUserIds: new Set(),
      activeOsDeviceCount: 0,
      activeDesktopUserIds: new Set(),
      activeDesktopSessions: 0,
      activeAnySessionUsers: 0,
      newUsers: 0,
      engagedUsers: 0,
    },
    allTime: {
      registeredUsers: 0,
      staffUsers: 0,
      linkedHandheldUsers: 0,
      linkedHandheldDevices: 0,
      desktopSignedInUsers: 0,
      cloudSaveUsers: 0,
      communityUsers: 0,
      creatorUsers: 0,
      engagedOrCreatorUsers: 0,
    },
  };
}

test("computeFunnelsModel handles empty datasets without NaN or negative counts", () => {
  const res = computeFunnelsModel({
    configured: true,
    emptyDataset: true,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    realIps: 0,
    nonRealIps: 0,
    totalIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [],
    desktopDailyRows: [],
    pg: emptyPgSnapshot(),
  });

  assert.equal(res.install_funnel.unique_users_estimate.low, 0);
  assert.equal(res.install_funnel.unique_users_estimate.recommended, 0);
  assert.equal(res.install_funnel.unique_users_estimate.high, 0);
  assert.equal(res.parameters.ip_drift.overall, 1);
  assert.equal(res.user_funnel.purity.real_request_pct, 0);
  assert.deepEqual(res.daily_trend, []);
});

test("computeFunnelsModel deduplicates staff, household IP pairs, signed-in absorption, CGNAT skip, IP drift, and cross-platform overlap", () => {
  const pg = emptyPgSnapshot();
  pg.staffUserIds = new Set(["u_staff"]);
  pg.deviceToUser = new Map([
    ["dev_staff_1", "u_staff"],
    ["dev_reg_1", "u_reg_1"],
  ]);
  pg.window = {
    activeOsUserIds: new Set(["u_reg_1"]),
    activeOsDeviceCount: 1,
    activeDesktopUserIds: new Set(),
    activeDesktopSessions: 0,
    activeAnySessionUsers: 2,
    newUsers: 1,
    engagedUsers: 1,
  };
  pg.allTime = {
    registeredUsers: 10,
    staffUsers: 1,
    linkedHandheldUsers: 3,
    linkedHandheldDevices: 4,
    desktopSignedInUsers: 2,
    cloudSaveUsers: 2,
    communityUsers: 4,
    creatorUsers: 1,
    engagedOrCreatorUsers: 5,
  };

  // Build a CGNAT IP-day with LOW_CARDINALITY_IP_MAX_DEVICES + 1 = 6 distinct anonymous handhelds
  const cgnatRows = Array.from({ length: LOW_CARDINALITY_IP_MAX_DEVICES + 1 }, (_, i) => ({
    day: "2026-12-16 00:00:00",
    device_id: `dev_cgnat_${i + 1}`,
    client_ip: "100.64.0.99",
    country: "CN",
    device_model: "R36S",
    requests: 5,
    store_requests: 3,
    install_requests: 0,
    authed_requests: 0,
  }));

  const input: FunnelComputeInput = {
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [
      { category: "gizlet_os", requests: 120, unique_ips: 14 },
      { category: "browser", requests: 40, unique_ips: 20 },
      { category: "gizlet_windows", requests: 20, unique_ips: 4 },
      { category: "gizlet_macos", requests: 10, unique_ips: 2 },
      { category: "ai_agent", requests: 30, unique_ips: 5 },
      { category: "probe", requests: 10, unique_ips: 2 },
    ],
    totalIps: 38,
    realIps: 30,
    nonRealIps: 10,
    directDownloadIps: 6,
    intentRows: [
      { route_group: "web.install", unique_ips: 12, requests: 18 },
      { route_group: "web.play", unique_ips: 5, requests: 7 },
      { route_group: "web.explore", unique_ips: 15, requests: 25 },
      { route_group: "dl.os", unique_ips: 4, requests: 5 },
      { route_group: "dl.windows", unique_ips: 2, requests: 2 },
    ],
    handheldDailyRows: [
      // Staff device -> excluded when excludeStaff = true
      { day: "2026-12-15 00:00:00", device_id: "dev_staff_1", client_ip: "1.1.1.1", country: "CN", device_model: "R36S", requests: 50, store_requests: 20, install_requests: 5, authed_requests: 50 },
      // Registered handheld active across 2 days & 2 CN IPs (drift = 2)
      { day: "2026-12-15 00:00:00", device_id: "dev_reg_1", client_ip: "113.87.1.1", country: "CN", device_model: "R36MAX2", requests: 10, store_requests: 6, install_requests: 1, authed_requests: 5 },
      { day: "2026-12-16 00:00:00", device_id: "dev_reg_1", client_ip: "113.87.1.2", country: "CN", device_model: "R36MAX2", requests: 10, store_requests: 6, install_requests: 0, authed_requests: 5 },
      // Unregistered handheld sharing clean home IP with dev_reg_1 on 12-16 -> absorbed into u_reg_1!
      { day: "2026-12-16 00:00:00", device_id: "dev_anon_absorbed", client_ip: "113.87.1.2", country: "CN", device_model: "R36S", requests: 6, store_requests: 4, install_requests: 0, authed_requests: 0 },
      // Two unregistered handhelds sharing a clean home IP on 12-15 -> merged into 1 household cluster!
      // dev_anon_pair_a also changes IP on 12-16 (drift = 2) and is retained (>=2 days)
      { day: "2026-12-15 00:00:00", device_id: "dev_anon_pair_a", client_ip: "120.24.5.1", country: "CN", device_model: "R36S", requests: 8, store_requests: 5, install_requests: 1, authed_requests: 0 },
      { day: "2026-12-15 00:00:00", device_id: "dev_anon_pair_b", client_ip: "120.24.5.1", country: "CN", device_model: "R36S", requests: 4, store_requests: 2, install_requests: 0, authed_requests: 0 },
      { day: "2026-12-16 00:00:00", device_id: "dev_anon_pair_a", client_ip: "120.24.5.2", country: "CN", device_model: "R36S", requests: 8, store_requests: 5, install_requests: 0, authed_requests: 0 },
      // Six unregistered handhelds on CGNAT IP -> MUST NOT be merged!
      ...cgnatRows,
    ],
    desktopDailyRows: [
      // Windows launcher on same clean IP as dev_anon_pair_a on 12-16 (overlap!)
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "120.24.5.2", country: "CN", arch: "x86_64", client_version: "0.11.2", requests: 6, app_requests: 5, authed_requests: 0 },
      // Standalone macOS + Windows on same non-overlapping US IP -> 2 devices, 1 household
      { day: "2026-12-16 00:00:00", category: "gizlet_macos", client_ip: "198.51.100.7", country: "US", arch: "arm64", client_version: "0.5.0", requests: 5, app_requests: 5, authed_requests: 0 },
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "198.51.100.7", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 4, app_requests: 4, authed_requests: 0 },
    ],
    pg,
  };

  const res = computeFunnelsModel(input);

  // Staff excluded: 10 total non-staff handhelds (1 reg + 1 absorbed + 2 pair + 6 cgnat)
  assert.equal(res.user_funnel.purity.excluded_staff_devices, 1);
  assert.equal(res.user_funnel.purity.excluded_staff_users, 1);
  assert.equal(res.install_funnel.client_reach.handheld_devices, 10);

  // Signed-in absorption & same-day low-card IP merge & CGNAT protection
  const est = res.install_funnel.unique_users_estimate;
  assert.equal(est.registered_exact_users, 1);
  assert.equal(est.unregistered_handheld_raw_devices, 9);
  assert.equal(est.unregistered_handheld_absorbed, 1); // dev_anon_absorbed
  assert.equal(est.unregistered_handheld_merged_away, 1); // dev_anon_pair_b merged into dev_anon_pair_a
  assert.equal(est.unregistered_handheld_users, 7); // 1 pair cluster + 6 unmerged CGNAT devices
  assert.equal(res.parameters.high_fanout_ip_days, 1);

  // Cross-platform overlap: 2 clean desktop IP-days (120.24.5.2 overlaps with handheld, 198.51.100.7 does not) -> 50%
  assert.equal(res.parameters.cross_platform_overlap_pct, 50);
  assert.equal(res.parameters.cross_platform_sample_ip_days, 2);

  // Desktop dual-OS on 198.51.100.7 counts 2 desktop devices (Win + Mac) + 1 Win on 120.24.5.2 = 3 devices, 2 households
  assert.equal(res.install_funnel.client_reach.desktop_windows_est, 2);
  assert.equal(res.install_funnel.client_reach.desktop_macos_est, 1);
  assert.equal(res.install_funnel.client_reach.desktop_est_devices, 3);
  assert.equal(est.unregistered_desktop_only_users, 1); // round(2 households * (1 - 0.5))

  // Bounds strictly monotonic: low <= recommended <= high
  assert.ok(est.low <= est.recommended && est.recommended <= est.high);
  assert.equal(est.recommended, 1 + 7 + 1); // 9

  // Traffic purity: real = 120 + 40 + 20 + 10 = 190, non-real = 30 + 10 = 40, total = 230
  assert.equal(res.user_funnel.purity.total_requests, 230);
  assert.equal(res.user_funnel.purity.real_requests, 190);
  assert.equal(res.user_funnel.purity.non_real_requests, 40);
  assert.equal(res.user_funnel.purity.pure_non_real_ips, 8);

  // Toggle excludeStaff = false includes the staff device
  const withStaff = computeFunnelsModel({ ...input, excludeStaff: false });
  assert.equal(withStaff.install_funnel.client_reach.handheld_devices, 11);
  assert.equal(withStaff.user_funnel.purity.excluded_staff_devices, 0);

  // Site-scoped filter does NOT fold global PG desktop/OS sessions when viewing a single mirror host
  const siteScoped = computeFunnelsModel({
    ...input,
    site: "gizlet.cc",
    handheldDailyRows: [],
    desktopDailyRows: [],
  });
  assert.equal(siteScoped.site_scoped_pg_note, true);
  assert.equal(siteScoped.install_funnel.unique_users_estimate.registered_client_users, 0);

  // Authed handheld without PG device_id link still counts consistently in avg_devices and registered_active_users
  const unlinkedAuthed = computeFunnelsModel({
    ...input,
    pg: emptyPgSnapshot(),
    handheldDailyRows: [
      { day: "2026-12-16 00:00:00", device_id: "dev_token_only_1", client_ip: "113.87.9.9", country: "CN", device_model: "R36S", requests: 10, store_requests: 5, install_requests: 1, authed_requests: 8 },
    ],
    desktopDailyRows: [],
  });
  assert.equal(unlinkedAuthed.install_funnel.unique_users_estimate.registered_client_users, 1);
  assert.equal(unlinkedAuthed.user_funnel.stages.registered_active_users, 1);
  assert.equal(unlinkedAuthed.parameters.avg_devices_per_signed_in_user, 1);
});

test("queryAnalyticsFunnels executes PG queries cleanly against PGlite schema", async () => {
  const db = await PGlite.create(undefined, { extensions: { pg_trgm } });
  const server = await servePGlite(db, 0);
  const pool = new pg.Pool({ connectionString: server.url, max: 1 });
  try {
    const schemaSql = readFileSync(join(process.cwd(), "tests/fixtures/pg-schema.sql"), "utf8");
    await pool.query(schemaSql);

    await pool.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       VALUES
         ('u_staff_1', 'Staff', 'staff@test.local', true, now(), now()),
         ('u_real_1', 'Real User', 'real1@test.local', true, now(), now()),
         ('u_real_2', 'Real Two', 'real2@test.local', true, now() - interval '40 days', now())`,
    );
    await pool.query(`INSERT INTO "staffRole" ("userId", role) VALUES ('u_staff_1', 'admin')`);
    await pool.query(
      `INSERT INTO "session" (id, "expiresAt", token, "createdAt", "updatedAt", "userId", "clientId", "deviceId")
       VALUES
         ('s_1', now() + interval '7 days', 'tok_1', now(), now(), 'u_real_1', 'gizlet-os', 'dev_real_00000001'),
         ('s_2', now() + interval '7 days', 'tok_2', now(), now(), 'u_real_1', 'gizlet-desktop', NULL),
         ('s_3', now() + interval '7 days', 'tok_3', now(), now(), 'u_staff_1', 'gizlet-os', 'dev_staff_0000001')`,
    );
    await pool.query(
      `INSERT INTO fame_devices (device_id, user_id, linked_at) VALUES ('dev_real_00000001', 'u_real_1', now())`,
    );
    await pool.query(
      `INSERT INTO cloud_profile (id, "userId", name, revision, "createdAt", "updatedAt")
       VALUES ('cp_1', 'u_real_1', 'Main', 1, now(), now())`,
    );

    const unconfiguredEnv = {
      BOOTSTRAP_ADMINS: "",
      CF_ACCOUNT_ID: "",
      CF_ANALYTICS_TOKEN: "",
    } as Parameters<typeof queryAnalyticsFunnels>[0];

    const res = await queryAnalyticsFunnels(unconfiguredEnv, pool, {
      range: "7d",
      site: "all",
      excludeStaff: true,
    });
    assert.equal(res.configured, false);
    assert.equal(res.user_funnel.all_time_pg.registered_users, 2);
    assert.equal(res.user_funnel.all_time_pg.staff_users, 1);
    assert.equal(res.user_funnel.all_time_pg.linked_handheld_users, 1);
    assert.equal(res.user_funnel.all_time_pg.desktop_signed_in_users, 1);
    assert.equal(res.user_funnel.all_time_pg.cloud_save_users, 1);
    assert.equal(res.user_funnel.stages.new_registered_users, 1);
    assert.equal(res.user_funnel.stages.engaged_users_in_window, 1);

    const inclStaff = await queryAnalyticsFunnels(unconfiguredEnv, pool, {
      range: "7d",
      site: "all",
      excludeStaff: false,
    });
    assert.equal(inclStaff.user_funnel.all_time_pg.registered_users, 3);
    assert.equal(inclStaff.user_funnel.all_time_pg.linked_handheld_users, 2);
  } finally {
    await pool.end();
    await server.stop();
    await db.close();
  }
});
