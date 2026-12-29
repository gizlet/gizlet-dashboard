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
    staffIpPrefixes: new Set(),
    deviceToUser: new Map(),
    window: {
      activeOsUserIds: new Set(),
      activeOsDeviceCount: 0,
      activeDesktopUserIds: new Set(),
      retainedDesktopUserIds: new Set(),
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
    retainedDesktopUserIds: new Set(),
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

test("computeFunnelsModel subtracts registered desktop households (not sessions), requires multi-day evidence for desktop retention, and excludes staff desktop IPs", () => {
  const pg = emptyPgSnapshot();
  pg.staffUserIds = new Set(["u_staff"]);
  pg.staffIpPrefixes = new Set(["203.0.113.50"]);
  pg.deviceToUser = new Map([["dev_staff_os", "u_staff"]]);
  pg.window = {
    activeOsUserIds: new Set(),
    activeOsDeviceCount: 0,
    // 1 registered user with TWO desktop sessions on 1 IP, active on only 1 UTC day (NOT retained!)
    activeDesktopUserIds: new Set(["u_desk_1"]),
    retainedDesktopUserIds: new Set(),
    activeDesktopSessions: 2,
    activeAnySessionUsers: 1,
    newUsers: 0,
    engagedUsers: 0,
  };
  pg.allTime.staffUsers = 1;

  const res = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [
      { category: "gizlet_windows", requests: 30, unique_ips: 3 },
      { category: "gizlet_macos", requests: 10, unique_ips: 1 },
    ],
    totalIps: 3,
    realIps: 3,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [
      // Staff handheld on residential IP 198.51.100.99
      { day: "2026-12-16 00:00:00", device_id: "dev_staff_os", client_ip: "198.51.100.99", country: "CN", device_model: "R36S", requests: 10, store_requests: 5, install_requests: 0, authed_requests: 10 },
    ],
    desktopDailyRows: [
      // Registered user's two desktop clients sharing one IP (1 household, 2 sessions)
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "192.0.2.10", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 5 },
      { day: "2026-12-16 00:00:00", category: "gizlet_macos", client_ip: "192.0.2.10", country: "US", arch: "arm64", client_version: "0.5.0", requests: 10, app_requests: 8, authed_requests: 5 },
      // One genuine unregistered desktop user on another IP
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "192.0.2.20", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 0 },
      // Staff desktop matched via PG session ipAddress -> MUST be excluded, NOT counted as anonymous!
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "203.0.113.50", country: "CN", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 10 },
      // Staff desktop sharing clean home IP with staff handheld -> MUST also be excluded!
      { day: "2026-12-16 00:00:00", category: "gizlet_macos", client_ip: "198.51.100.99", country: "CN", arch: "arm64", client_version: "0.5.0", requests: 8, app_requests: 6, authed_requests: 8 },
    ],
    pg,
  });

  // 2 remaining non-staff desktop households (192.0.2.10 + 192.0.2.20) minus 1 registered user = 1 anon desktop user
  assert.equal(res.install_funnel.unique_users_estimate.registered_client_users, 1);
  assert.equal(res.install_funnel.unique_users_estimate.unregistered_desktop_only_users, 1);
  assert.equal(res.install_funnel.unique_users_estimate.recommended, 2);

  // Single-day desktop sign-in MUST NOT count as retained on 7d window
  assert.equal(res.user_funnel.stages.retained_registered_users, 0);
  assert.equal(res.user_funnel.stages.retained_product_users, 0);

  // Staff handheld + 2 attributable staff desktops were excluded
  assert.equal(res.user_funnel.purity.excluded_staff_devices, 3);

  // When desktop user HAS multi-day evidence, they DO count as retained
  pg.window.retainedDesktopUserIds = new Set(["u_desk_1"]);
  const retainedRes = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 2,
    realIps: 2,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [],
    desktopDailyRows: [],
    pg,
  });
  assert.equal(retainedRes.user_funnel.stages.retained_registered_users, 1);

  // Two registered cross-platform users (desktop+handheld) + two standalone anonymous desktop users -> recommended = 4 (not 3)
  const crossPg = emptyPgSnapshot();
  crossPg.deviceToUser = new Map([
    ["dev_u1", "u1"],
    ["dev_u2", "u2"],
  ]);
  crossPg.window = {
    activeOsUserIds: new Set(["u1", "u2"]),
    activeOsDeviceCount: 2,
    activeDesktopUserIds: new Set(["u1", "u2"]),
    retainedDesktopUserIds: new Set(),
    activeDesktopSessions: 2,
    activeAnySessionUsers: 2,
    newUsers: 0,
    engagedUsers: 0,
  };
  const crossRes = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 4,
    realIps: 4,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [
      { day: "2026-12-16 00:00:00", device_id: "dev_u1", client_ip: "192.0.2.1", country: "US", device_model: "R36S", requests: 10, store_requests: 5, install_requests: 0, authed_requests: 10 },
      { day: "2026-12-16 00:00:00", device_id: "dev_u2", client_ip: "192.0.2.2", country: "US", device_model: "R36S", requests: 10, store_requests: 5, install_requests: 0, authed_requests: 10 },
    ],
    desktopDailyRows: [
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "192.0.2.1", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 10 },
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "192.0.2.2", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 10 },
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "192.0.2.3", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 0 },
      { day: "2026-12-16 00:00:00", category: "gizlet_macos", client_ip: "192.0.2.4", country: "US", arch: "arm64", client_version: "0.5.0", requests: 10, app_requests: 8, authed_requests: 0 },
    ],
    pg: crossPg,
  });
  assert.equal(crossRes.parameters.cross_platform_overlap_pct, 0);
  assert.equal(crossRes.install_funnel.unique_users_estimate.unregistered_desktop_only_users, 2);
  assert.equal(crossRes.install_funnel.unique_users_estimate.recommended, 4);

  // Site-filtered authenticated desktop traffic classifies as registered (0% unregistered), not anonymous
  const siteAuthedDesk = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "gizlet.cc",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 1,
    realIps: 1,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [],
    desktopDailyRows: [
      { day: "2026-12-15 00:00:00", category: "gizlet_windows", client_ip: "198.51.100.30", country: "CN", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 10 },
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "198.51.100.30", country: "CN", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 10 },
    ],
    pg: emptyPgSnapshot(),
  });
  assert.equal(siteAuthedDesk.install_funnel.unique_users_estimate.registered_client_users, 1);
  assert.equal(siteAuthedDesk.install_funnel.unique_users_estimate.unregistered_desktop_only_users, 0);
  assert.equal(siteAuthedDesk.user_funnel.stages.unregistered_share_pct, 0);
  assert.equal(siteAuthedDesk.user_funnel.stages.retained_registered_users, 1);

  // Anonymous desktop user active across 2 distinct days counts as retained unregistered product user
  const anonDeskRetained = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 1,
    realIps: 1,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [],
    desktopDailyRows: [
      { day: "2026-12-15 00:00:00", category: "gizlet_macos", client_ip: "198.51.100.44", country: "US", arch: "arm64", client_version: "0.5.0", requests: 8, app_requests: 6, authed_requests: 0 },
      { day: "2026-12-16 00:00:00", category: "gizlet_macos", client_ip: "198.51.100.44", country: "US", arch: "arm64", client_version: "0.5.0", requests: 8, app_requests: 6, authed_requests: 0 },
    ],
    pg: emptyPgSnapshot(),
  });
  assert.equal(anonDeskRetained.user_funnel.stages.unregistered_product_users, 1);
  assert.equal(anonDeskRetained.user_funnel.stages.retained_unregistered_users, 1);
  assert.equal(anonDeskRetained.user_funnel.stages.retained_product_users, 1);

  // Global (site=all) authenticated desktop without a PG desktop session (e.g. API key) classifies as registered
  const globalAuthedDesk = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 1,
    realIps: 1,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [],
    desktopDailyRows: [
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "198.51.100.77", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 10 },
    ],
    pg: emptyPgSnapshot(),
  });
  assert.equal(globalAuthedDesk.install_funnel.unique_users_estimate.registered_client_users, 1);
  assert.equal(globalAuthedDesk.install_funnel.unique_users_estimate.unregistered_desktop_only_users, 0);
  assert.equal(globalAuthedDesk.user_funnel.stages.unregistered_share_pct, 0);

  // Signed-in handheld + unsigned desktop on same clean home IP deduplicate to 1 user (100% overlap)
  const hhOnlyPg = emptyPgSnapshot();
  hhOnlyPg.deviceToUser = new Map([["dev_hh_only", "u_hh_only"]]);
  const hhOnlyOverlap = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 1,
    realIps: 1,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [
      { day: "2026-12-16 00:00:00", device_id: "dev_hh_only", client_ip: "192.0.2.88", country: "US", device_model: "R36S", requests: 10, store_requests: 5, install_requests: 0, authed_requests: 10 },
    ],
    desktopDailyRows: [
      { day: "2026-12-16 00:00:00", category: "gizlet_macos", client_ip: "192.0.2.88", country: "US", arch: "arm64", client_version: "0.5.0", requests: 10, app_requests: 8, authed_requests: 0 },
    ],
    pg: hhOnlyPg,
  });
  assert.equal(hhOnlyOverlap.parameters.cross_platform_overlap_pct, 100);
  assert.equal(hhOnlyOverlap.install_funnel.unique_users_estimate.recommended, 1);

  // High-fanout safeguard uses raw count (6 devices incl. 1 staff -> still high-fanout after excluding staff)
  const fanoutPg = emptyPgSnapshot();
  fanoutPg.staffUserIds = new Set(["u_staff_f"]);
  fanoutPg.deviceToUser = new Map([["dev_staff_f", "u_staff_f"]]);
  const fanoutRes = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 1,
    realIps: 1,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [
      { day: "2026-12-16 00:00:00", device_id: "dev_staff_f", client_ip: "100.64.1.1", country: "CN", device_model: "R36S", requests: 5, store_requests: 2, install_requests: 0, authed_requests: 5 },
      ...Array.from({ length: LOW_CARDINALITY_IP_MAX_DEVICES }, (_, i) => ({
        day: "2026-12-16 00:00:00",
        device_id: `dev_anon_f_${i + 1}`,
        client_ip: "100.64.1.1",
        country: "CN",
        device_model: "R36S",
        requests: 5,
        store_requests: 2,
        install_requests: 0,
        authed_requests: 0,
      })),
    ],
    desktopDailyRows: [],
    pg: fanoutPg,
  });
  assert.equal(fanoutRes.parameters.high_fanout_ip_days, 1);
  assert.equal(fanoutRes.install_funnel.unique_users_estimate.unregistered_handheld_users, LOW_CARDINALITY_IP_MAX_DEVICES);

  // Two registered desktop users sharing one authenticated IP + one anonymous desktop user on another IP
  const sharedDeskPg = emptyPgSnapshot();
  sharedDeskPg.window = {
    activeOsUserIds: new Set(),
    activeOsDeviceCount: 0,
    activeDesktopUserIds: new Set(["u_sh_1", "u_sh_2"]),
    retainedDesktopUserIds: new Set(["u_sh_1"]),
    activeDesktopIpPrefixes: new Set(["198.51.100.70"]),
    activeDesktopUsersWithoutIp: 0,
    activeDesktopSessions: 2,
    activeAnySessionUsers: 2,
    newUsers: 0,
    engagedUsers: 3, // engaged users > active sessions -> registered_active_users includes them
  };
  const sharedDeskRes = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 2,
    realIps: 2,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [],
    desktopDailyRows: [
      { day: "2026-12-15 00:00:00", category: "gizlet_windows", client_ip: "198.51.100.70", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 10 },
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "198.51.100.70", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 10 },
      { day: "2026-12-15 00:00:00", category: "gizlet_macos", client_ip: "198.51.100.71", country: "US", arch: "arm64", client_version: "0.5.0", requests: 10, app_requests: 6, authed_requests: 0 },
      { day: "2026-12-16 00:00:00", category: "gizlet_macos", client_ip: "198.51.100.71", country: "US", arch: "arm64", client_version: "0.5.0", requests: 10, app_requests: 6, authed_requests: 0 },
    ],
    pg: sharedDeskPg,
  });
  // Anonymous desktop user on .71 must NOT be erased by two registered users sharing .70
  assert.equal(sharedDeskRes.install_funnel.unique_users_estimate.registered_client_users, 2);
  assert.equal(sharedDeskRes.install_funnel.unique_users_estimate.unregistered_desktop_only_users, 1);
  assert.equal(sharedDeskRes.install_funnel.unique_users_estimate.recommended, 3);
  assert.ok(sharedDeskRes.install_funnel.unique_users_estimate.low <= sharedDeskRes.install_funnel.unique_users_estimate.recommended);
  assert.ok(sharedDeskRes.install_funnel.unique_users_estimate.recommended <= sharedDeskRes.install_funnel.unique_users_estimate.high);
  // Device-level retained & app-active totals stay bounded by total_est_devices
  assert.equal(sharedDeskRes.install_funnel.engaged_installs.retained_desktop_est, 2);
  assert.equal(sharedDeskRes.install_funnel.engaged_installs.retained_devices, 2);
  assert.equal(sharedDeskRes.install_funnel.engaged_installs.app_active_desktop_est, 2);
  assert.equal(sharedDeskRes.install_funnel.engaged_installs.app_active_devices, 2);
  assert.ok(sharedDeskRes.install_funnel.engaged_installs.retained_devices <= sharedDeskRes.install_funnel.client_reach.total_est_devices);
  // registered_active_users covers engaged_users_in_window when viewing all sites
  assert.equal(sharedDeskRes.user_funnel.stages.registered_active_users, 3);

  // Partial HTTP auth evidence: 2 PG registered users on separate IPs where only 1 IP sends authed HTTP -> 2 users (not 3)
  const partialAuthPg = emptyPgSnapshot();
  partialAuthPg.window = {
    activeOsUserIds: new Set(),
    activeOsDeviceCount: 0,
    activeDesktopUserIds: new Set(["u_pa_1", "u_pa_2"]),
    retainedDesktopUserIds: new Set(),
    activeDesktopSessions: 2,
    activeAnySessionUsers: 2,
    newUsers: 0,
    engagedUsers: 0,
  };
  const partialAuthRes = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 2,
    realIps: 2,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [],
    desktopDailyRows: [
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "198.51.100.80", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 10 },
      { day: "2026-12-16 00:00:00", category: "gizlet_macos", client_ip: "198.51.100.81", country: "US", arch: "arm64", client_version: "0.5.0", requests: 10, app_requests: 6, authed_requests: 0 },
    ],
    pg: partialAuthPg,
  });
  assert.equal(partialAuthRes.install_funnel.unique_users_estimate.unregistered_desktop_only_users, 0);
  assert.equal(partialAuthRes.install_funnel.unique_users_estimate.recommended, 2);
  assert.equal(partialAuthRes.install_funnel.unique_users_estimate.low, 2);
  assert.equal(partialAuthRes.install_funnel.unique_users_estimate.high, 2);

  // Windows + macOS sharing one IP, both app-active on 2 days -> 2 installs, 2 app-active, 2 retained (100%, not 50%)
  const dualOsSameIpRes = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 1,
    realIps: 1,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [],
    desktopDailyRows: [
      { day: "2026-12-15 00:00:00", category: "gizlet_windows", client_ip: "198.51.100.90", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 0 },
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "198.51.100.90", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 0 },
      { day: "2026-12-15 00:00:00", category: "gizlet_macos", client_ip: "198.51.100.90", country: "US", arch: "arm64", client_version: "0.5.0", requests: 10, app_requests: 6, authed_requests: 0 },
      { day: "2026-12-16 00:00:00", category: "gizlet_macos", client_ip: "198.51.100.90", country: "US", arch: "arm64", client_version: "0.5.0", requests: 10, app_requests: 6, authed_requests: 0 },
    ],
    pg: emptyPgSnapshot(),
  });
  assert.equal(dualOsSameIpRes.install_funnel.client_reach.desktop_est_devices, 2);
  assert.equal(dualOsSameIpRes.install_funnel.engaged_installs.app_active_desktop_est, 2);
  assert.equal(dualOsSameIpRes.install_funnel.engaged_installs.retained_desktop_est, 2);
  assert.equal(dualOsSameIpRes.install_funnel.engaged_installs.app_active_devices, 2);
  assert.equal(dualOsSameIpRes.install_funnel.engaged_installs.retained_devices, 2);

  // Windows on day 1 + macOS on day 2 at the same IP -> 2 installs, 0 retained devices (never merge platforms)
  const crossDayDiffPlatformRes = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "7d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 1,
    realIps: 1,
    nonRealIps: 0,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: [],
    desktopDailyRows: [
      { day: "2026-12-15 00:00:00", category: "gizlet_windows", client_ip: "198.51.100.91", country: "US", arch: "x86_64", client_version: "0.11.2", requests: 10, app_requests: 8, authed_requests: 0 },
      { day: "2026-12-16 00:00:00", category: "gizlet_macos", client_ip: "198.51.100.91", country: "US", arch: "arm64", client_version: "0.5.0", requests: 10, app_requests: 6, authed_requests: 0 },
    ],
    pg: emptyPgSnapshot(),
  });
  assert.equal(crossDayDiffPlatformRes.install_funnel.client_reach.desktop_est_devices, 2);
  assert.equal(crossDayDiffPlatformRes.install_funnel.engaged_installs.retained_desktop_est, 0);
  assert.equal(crossDayDiffPlatformRes.install_funnel.engaged_installs.retained_devices, 0);

  // Regression: registered_active_users & registered_client_users MUST NEVER exceed Postgres total registered users
  // even when signed-in users roam across dozens of bearer/cookie IPs or unlinked handheld devices
  const prodCapPg = emptyPgSnapshot();
  prodCapPg.allTime.registeredUsers = 249;
  prodCapPg.window = {
    activeOsUserIds: new Set(["u_1", "u_2", "u_3"]),
    retainedOsUserIds: new Set(["u_1", "u_2"]),
    activeOsDeviceCount: 4,
    activeDesktopUserIds: new Set(["u_2", "u_3", "u_4"]),
    retainedDesktopUserIds: new Set(["u_2"]),
    activeDesktopIpPrefixes: new Set(["198.51.100.1"]),
    activeDesktopUsersWithoutIp: 2,
    activeDesktopSessions: 5,
    activeDesktopWinSessions: 3,
    activeDesktopMacSessions: 2,
    retainedDesktopSessions: 2,
    retainedDesktopWinSessions: 1,
    retainedDesktopMacSessions: 1,
    activeAnySessionUsers: 12,
    newUsers: 2,
    engagedUsers: 4,
  };
  const roamingDesktopRows = Array.from({ length: 40 }, (_, i) => ({
    day: "2026-12-16 00:00:00",
    category: (i % 2 === 0 ? "gizlet_windows" : "gizlet_macos") as "gizlet_windows" | "gizlet_macos",
    client_ip: `198.51.100.${i + 10}`,
    country: "US",
    arch: i % 2 === 0 ? "x86_64" : "arm64",
    client_version: "0.12.0",
    requests: 10,
    app_requests: 8,
    authed_requests: 10,
  }));
  const unlinkedAuthedHandheldRows = Array.from({ length: 30 }, (_, i) => ({
    day: "2026-12-16 00:00:00",
    device_id: `dev_unlinked_${i}`,
    client_ip: `113.87.10.${i + 1}`,
    country: "CN",
    device_model: "R36S",
    requests: 10,
    store_requests: 5,
    install_requests: 1,
    authed_requests: 10,
  }));
  const prodCapRes = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "30d",
    site: "all",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 100,
    realIps: 90,
    nonRealIps: 10,
    directDownloadIps: 15,
    osIntentIps: 20,
    desktopIntentIps: 9,
    intentRows: [],
    handheldDailyRows: unlinkedAuthedHandheldRows,
    desktopDailyRows: [
      ...roamingDesktopRows,
      // 1 genuinely anonymous desktop user on an unauthenticated IP
      { day: "2026-12-16 00:00:00", category: "gizlet_windows", client_ip: "203.0.113.200", country: "US", arch: "x86_64", client_version: "0.12.0", requests: 10, app_requests: 8, authed_requests: 0 },
    ],
    pg: prodCapPg,
  });
  // Exact 4 unique PG client users (u_1..u_4), NEVER 4 + 30 + 40 = 74!
  assert.equal(prodCapRes.install_funnel.unique_users_estimate.registered_client_users, 4);
  assert.equal(prodCapRes.user_funnel.stages.registered_active_users, 12);
  assert.ok(prodCapRes.user_funnel.stages.registered_active_users <= prodCapPg.allTime.registeredUsers);
  // Desktop installs = 5 exact PG signed-in sessions + 1 anonymous desktop (NOT 40 roaming IPs!)
  assert.equal(prodCapRes.install_funnel.client_reach.desktop_signed_in_est, 5);
  assert.equal(prodCapRes.install_funnel.client_reach.desktop_anon_est, 1);
  assert.equal(prodCapRes.install_funnel.client_reach.desktop_est_devices, 6);
  // Mixed PG IP coverage: the 2 users missing PG IPs are reconciled against the 40 extra HTTP-authed IPs,
  // preserving the 1 genuinely anonymous desktop user on 203.0.113.200
  assert.equal(prodCapRes.install_funnel.unique_users_estimate.unregistered_desktop_only_users, 1);
  assert.equal(prodCapRes.install_funnel.intent.os_intent_ips, 20);
  assert.equal(prodCapRes.install_funnel.intent.desktop_intent_ips, 9);

  // Even when filtered to a single site, site-scoped registered users stay capped by Postgres active/all-time accounts
  const siteCapRes = computeFunnelsModel({
    configured: true,
    emptyDataset: false,
    truncated: false,
    range: "30d",
    site: "gizlet.cc",
    excludeStaff: true,
    categoryRows: [],
    totalIps: 100,
    realIps: 90,
    nonRealIps: 10,
    directDownloadIps: 0,
    intentRows: [],
    handheldDailyRows: unlinkedAuthedHandheldRows,
    desktopDailyRows: roamingDesktopRows,
    pg: prodCapPg,
  });
  assert.ok(siteCapRes.user_funnel.stages.registered_active_users <= prodCapPg.window.activeAnySessionUsers);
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
      `INSERT INTO "session" (id, "expiresAt", token, "createdAt", "updatedAt", "ipAddress", "userId", "clientId", "deviceId")
       VALUES
         ('s_1', now() + interval '7 days', 'tok_1', now(), now(), '113.87.1.1', 'u_real_1', 'gizlet-os', 'dev_real_00000001'),
         ('s_2', now() + interval '7 days', 'tok_2', now() - interval '3 days', now(), '113.87.1.1', 'u_real_1', 'gizlet-desktop', NULL),
         ('s_old', now() + interval '7 days', 'tok_old', now() - interval '20 days', now(), '113.87.2.2', 'u_real_2', 'gizlet-desktop', NULL),
         ('s_3', now() + interval '7 days', 'tok_3', now(), now(), '203.0.113.88', 'u_staff_1', 'gizlet-os', 'dev_staff_0000001')`,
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
    assert.equal(res.user_funnel.all_time_pg.desktop_signed_in_users, 2);
    assert.equal(res.user_funnel.all_time_pg.cloud_save_users, 1);
    assert.equal(res.user_funnel.stages.new_registered_users, 1);
    assert.equal(res.user_funnel.stages.engaged_users_in_window, 1);
    // u_real_1 created desktop session 3d ago inside 7d window -> retained; u_real_2 created 20d ago (outside 7d window) -> NOT retained in 7d
    assert.equal(res.user_funnel.stages.retained_registered_users, 1);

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
