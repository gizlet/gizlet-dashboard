/**
 * Pure server-side passive Install Estimation Funnel & Real/Anonymous User Funnel engine.
 *
 * Zero client telemetry or hardware fingerprinting: combines passive Cloudflare Workers
 * Analytics Engine (`gizlet_http_v1`) signals with shared Neon Postgres account/session/Fame
 * tables to estimate deduplicated installs, real vs. automated traffic, and registered vs.
 * unregistered product users.
 */
import type { Pool } from "pg";
import type { Env } from "../env.ts";
import {
  analyticsConfigured,
  analyticsDataset,
  rangeSpec,
  runAnalyticsSql,
  sqlLiteral,
  type AnalyticsRange,
} from "./analytics.ts";
import { staffMembers } from "./roles.ts";

export const LOW_CARDINALITY_IP_MAX_DEVICES = 5;
export const MAX_HOUSEHOLD_CLUSTER_SIZE = 5;
const DETAIL_ROW_LIMIT = 10_000;
const MIN_REGION_DRIFT_SAMPLE = 3;

const REAL_CATEGORIES = new Set(["browser", "gizlet_os", "gizlet_macos", "gizlet_windows"]);
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/**
 * Normalize an IP address to its residential household grouping prefix:
 * - IPv4 -> exact `/32`
 * - IPv4-mapped IPv6 (`::ffff:a.b.c.d`) -> normalized IPv4 `/32`
 * - IPv6 -> canonical `/56` prefix (`h0:h1:h2:h3::/56`) to neutralize RFC 4941 privacy suffixes
 */
export function normalizeIpPrefix(rawIp: string | null | undefined): string {
  const trimmed = (rawIp ?? "").trim().toLowerCase();
  if (!trimmed) return "";

  const zoneIdx = trimmed.indexOf("%");
  const clean = zoneIdx >= 0 ? trimmed.slice(0, zoneIdx) : trimmed;

  if (IPV4_RE.test(clean)) return clean;
  if (!clean.includes(":")) return clean;

  const lastColon = clean.lastIndexOf(":");
  const maybeV4 = clean.slice(lastColon + 1);
  let expanded: number[] | null = null;
  if (maybeV4.includes(".") && IPV4_RE.test(maybeV4)) {
    const octets = maybeV4.split(".").map((p) => Number.parseInt(p, 10));
    const v4Hi = (octets[0]! << 8) | octets[1]!;
    const v4Lo = (octets[2]! << 8) | octets[3]!;
    const prefixPart = clean.slice(0, lastColon);
    const hextets = expandIpv6Groups(prefixPart, 6);
    if (hextets) {
      expanded = [...hextets, v4Hi, v4Lo];
      if (
        expanded[0] === 0 &&
        expanded[1] === 0 &&
        expanded[2] === 0 &&
        expanded[3] === 0 &&
        expanded[4] === 0 &&
        expanded[5] === 0xffff
      ) {
        return maybeV4;
      }
    }
  } else {
    expanded = expandIpv6Groups(clean, 8);
  }

  if (!expanded || expanded.length !== 8) return clean;
  const h0 = expanded[0]!.toString(16);
  const h1 = expanded[1]!.toString(16);
  const h2 = expanded[2]!.toString(16);
  const h3 = (expanded[3]! & 0xff00).toString(16);
  return `${h0}:${h1}:${h2}:${h3}::/56`;
}

function expandIpv6Groups(raw: string, expectedTotal: number): number[] | null {
  const parts = raw.split("::");
  if (parts.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const segs = side.split(":");
    const out: number[] = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };
  const left = parseSide(parts[0]!);
  if (!left) return null;
  if (parts.length === 1) {
    return left.length === expectedTotal ? left : null;
  }
  const right = parseSide(parts[1]!);
  if (!right) return null;
  const missing = expectedTotal - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

class BoundedUnionFind {
  private parent = new Map<string, string>();
  private size = new Map<string, number>();

  add(key: string): void {
    if (!this.parent.has(key)) {
      this.parent.set(key, key);
      this.size.set(key, 1);
    }
  }

  find(key: string): string {
    this.add(key);
    let root = key;
    while (this.parent.get(root) !== root) {
      root = this.parent.get(root)!;
    }
    let cur = key;
    while (cur !== root) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  unionBounded(a: string, b: string, maxClusterSize: number): boolean {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return false;
    const sa = this.size.get(ra) ?? 1;
    const sb = this.size.get(rb) ?? 1;
    if (sa + sb > maxClusterSize) return false;
    if (sa < sb) {
      this.parent.set(ra, rb);
      this.size.set(rb, sa + sb);
    } else {
      this.parent.set(rb, ra);
      this.size.set(ra, sa + sb);
    }
    return true;
  }
}

export interface CategoryTrafficRow {
  category: string;
  requests: number;
  unique_ips: number;
}

export interface IntentRouteRow {
  route_group: string;
  unique_ips: number;
  requests: number;
}

export interface HandheldDailyRow {
  day: string;
  device_id: string;
  client_ip: string;
  country: string;
  device_model: string;
  requests: number;
  store_requests: number;
  install_requests: number;
  authed_requests: number;
}

export interface DesktopDailyRow {
  day: string;
  category: "gizlet_windows" | "gizlet_macos" | string;
  client_ip: string;
  country: string;
  arch: string;
  client_version: string;
  requests: number;
  app_requests: number;
  authed_requests: number;
}

export interface PgFunnelSnapshot {
  staffUserIds: ReadonlySet<string>;
  staffIpPrefixes: ReadonlySet<string>;
  deviceToUser: ReadonlyMap<string, string>;
  window: {
    activeOsUserIds: ReadonlySet<string>;
    retainedOsUserIds?: ReadonlySet<string>;
    activeOsDeviceCount: number;
    activeDesktopUserIds: ReadonlySet<string>;
    retainedDesktopUserIds: ReadonlySet<string>;
    activeDesktopIpPrefixes?: ReadonlySet<string>;
    activeDesktopUsersWithoutIp?: number;
    activeDesktopSessions: number;
    activeDesktopWinSessions?: number;
    activeDesktopMacSessions?: number;
    retainedDesktopSessions?: number;
    retainedDesktopWinSessions?: number;
    retainedDesktopMacSessions?: number;
    activeAnySessionUsers: number;
    newUsers: number;
    engagedUsers: number;
  };
  allTime: {
    registeredUsers: number;
    staffUsers: number;
    linkedHandheldUsers: number;
    linkedHandheldDevices: number;
    desktopSignedInUsers: number;
    cloudSaveUsers: number;
    communityUsers: number;
    creatorUsers: number;
    engagedOrCreatorUsers: number;
  };
}

export interface FunnelComputeInput {
  configured: boolean;
  emptyDataset: boolean;
  truncated: boolean;
  range: AnalyticsRange;
  site: string;
  excludeStaff: boolean;
  categoryRows: CategoryTrafficRow[];
  realIps: number;
  nonRealIps: number;
  totalIps: number;
  directDownloadIps: number;
  osIntentIps?: number;
  desktopIntentIps?: number;
  intentRows: IntentRouteRow[];
  handheldDailyRows: HandheldDailyRow[];
  desktopDailyRows: DesktopDailyRow[];
  pg: PgFunnelSnapshot;
}

export interface AnalyticsFunnelsResponse {
  configured: boolean;
  empty_dataset: boolean;
  truncated: boolean;
  range: AnalyticsRange;
  site: string;
  exclude_staff: boolean;
  site_scoped_pg_note: boolean;
  install_funnel: {
    intent: {
      install_page_ips: number;
      direct_download_ips: number;
      direct_os_download_ips: number;
      direct_desktop_download_ips: number;
      os_intent_ips: number;
      desktop_intent_ips: number;
      cdn_redirect_note: boolean;
    };
    client_reach: {
      total_est_devices: number;
      handheld_devices: number;
      handheld_with_id: number;
      handheld_legacy_no_id: number;
      desktop_est_devices: number;
      desktop_signed_in_est: number;
      desktop_anon_est: number;
      desktop_windows_est: number;
      desktop_macos_est: number;
      desktop_raw_unique_ips: number;
      desktop_peak_daily_ips: number;
      desktop_unique_signatures: number;
    };
    engaged_installs: {
      store_engaged_handhelds: number;
      app_installing_handhelds: number;
      retained_handhelds: number;
      retained_desktop_est: number;
      desktop_windows_retained_est: number;
      desktop_macos_retained_est: number;
      retained_devices: number;
      app_active_desktop_est: number;
      desktop_windows_app_est: number;
      desktop_macos_app_est: number;
      app_active_devices: number;
      multi_day_supported: boolean;
    };
    unique_users_estimate: {
      low: number;
      recommended: number;
      high: number;
      registered_client_users: number;
      registered_exact_users: number;
      signed_in_unlinked_handhelds: number;
      unregistered_handheld_users: number;
      unregistered_handheld_raw_devices: number;
      unregistered_handheld_absorbed: number;
      unregistered_handheld_merged_away: number;
      unregistered_desktop_only_users: number;
    };
  };
  user_funnel: {
    purity: {
      total_requests: number;
      real_requests: number;
      non_real_requests: number;
      real_request_pct: number;
      total_ips: number;
      real_ips: number;
      non_real_ips: number;
      pure_non_real_ips: number;
      real_ip_pct: number;
      excluded_staff_users: number;
      excluded_staff_devices: number;
      categories: {
        category: string;
        kind: "real" | "non_real";
        requests: number;
        unique_ips: number;
      }[];
    };
    stages: {
      real_reach_ips: number;
      browser_ips: number;
      web_play_ips: number;
      explore_ips: number;
      real_product_users: number;
      unregistered_product_users: number;
      registered_product_users: number;
      unregistered_share_pct: number;
      retained_product_users: number;
      retained_unregistered_users: number;
      retained_registered_users: number;
      registered_active_users: number;
      new_registered_users: number;
      engaged_users_in_window: number;
    };
    all_time_pg: {
      registered_users: number;
      staff_users: number;
      linked_handheld_users: number;
      linked_handheld_devices: number;
      desktop_signed_in_users: number;
      cloud_save_users: number;
      community_users: number;
      creator_users: number;
      engaged_or_creator_users: number;
    };
  };
  parameters: {
    ip_drift: {
      overall: number;
      cn: number;
      non_cn: number;
      cn_raw: number;
      non_cn_raw: number;
      sample_overall: number;
      sample_cn: number;
      sample_non_cn: number;
    };
    unregistered_share_pct: number;
    os_signin_penetration_pct: number;
    avg_devices_per_signed_in_user: number;
    same_day_ip_merge_pct: number;
    low_cardinality_ip_max: number;
    high_fanout_ip_days: number;
    cross_platform_overlap_pct: number;
    cross_platform_sample_ip_days: number;
    retention_2d_pct: number;
    store_engagement_pct: number;
    non_real_traffic_pct: number;
  };
  daily_trend: {
    day: string;
    handheld_devices: number;
    registered_handhelds: number;
    anonymous_handhelds: number;
    desktop_ips: number;
    est_active_users: number;
  }[];
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function round1(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

function round2(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return round1((part / total) * 100);
}

interface HandheldDeviceState {
  key: string;
  hasDeviceId: boolean;
  linkedUserId: string | null;
  hasAuthedReq: boolean;
  days: Set<string>;
  ipPrefixes: Set<string>;
  countryWeights: Map<string, number>;
  requests: number;
  storeRequests: number;
  installRequests: number;
}

interface IpDayBucket {
  day: string;
  ipPrefix: string;
  handheldKeys: Set<string>;
  linkedUsers: Set<string>;
  desktopSigs: Set<string>;
  desktopAuthed: boolean;
}

/**
 * Pure estimation engine transforming passive Analytics Engine rows + PG account snapshots
 * into Install Estimation Funnel, Real/Anonymous User Funnel, calibration parameters, and daily trend.
 */
export function computeFunnelsModel(input: FunnelComputeInput): AnalyticsFunnelsResponse {
  const { configured, emptyDataset, truncated, range, site, excludeStaff, pg } = input;
  const multiDaySupported = range !== "24h";
  const siteScoped = site !== "all";

  // 1. Traffic purity (Real vs Non-Real / Automated)
  let totalRequests = 0;
  let realRequests = 0;
  let nonRealRequests = 0;
  let browserIps = 0;

  const categories = input.categoryRows
    .map((r) => {
      const cat = r.category || "other";
      const kind: "real" | "non_real" = REAL_CATEGORIES.has(cat) ? "real" : "non_real";
      const reqs = Math.max(0, Math.round(r.requests));
      const ips = Math.max(0, Math.round(r.unique_ips));
      totalRequests += reqs;
      if (kind === "real") realRequests += reqs;
      else nonRealRequests += reqs;
      if (cat === "browser") browserIps = ips;
      return { category: cat, kind, requests: reqs, unique_ips: ips };
    })
    .sort((a, b) => b.requests - a.requests);

  const realIps = Math.max(0, Math.round(input.realIps));
  const nonRealIps = Math.max(0, Math.round(input.nonRealIps));
  const totalIps = Math.max(realIps, Math.round(input.totalIps));
  const pureNonRealIps = Math.max(0, totalIps - realIps);

  // 2. Intent signals from normalized route groups
  const intentByRoute = new Map(input.intentRows.map((r) => [r.route_group, Math.max(0, Math.round(r.unique_ips))]));
  const installPageIps = intentByRoute.get("web.install") ?? 0;
  const webPlayIps = intentByRoute.get("web.play") ?? 0;
  const exploreIps = intentByRoute.get("web.explore") ?? 0;
  const directOsDownloadIps = intentByRoute.get("dl.os") ?? 0;
  const directMacDownloadIps = intentByRoute.get("dl.macos") ?? 0;
  const directWinDownloadIps = intentByRoute.get("dl.windows") ?? 0;
  const directDesktopDownloadIps = directMacDownloadIps + directWinDownloadIps;
  const directDownloadIps = Math.max(
    Math.round(input.directDownloadIps),
    Math.max(directOsDownloadIps, directMacDownloadIps, directWinDownloadIps),
  );
  const osIntentIps = Math.max(
    Math.round(input.osIntentIps ?? Math.max(installPageIps, directOsDownloadIps)),
    installPageIps,
    directOsDownloadIps,
  );
  const desktopIntentIps = Math.max(
    Math.round(input.desktopIntentIps ?? directDesktopDownloadIps),
    directMacDownloadIps,
    directWinDownloadIps,
  );

  // 3. Handheld device aggregation + staff exclusion + per-(day, ipPrefix) buckets
  const devices = new Map<string, HandheldDeviceState>();
  const ipDayBuckets = new Map<string, IpDayBucket>();
  const excludedStaffDeviceKeys = new Set<string>();
  const staffHandheldIpDayCounts = new Map<string, number>();
  const rawIpDayEntityCounts = new Map<string, Set<string>>();

  const trackRawEntity = (day: string, ipPrefix: string, entityKey: string) => {
    if (!day || !ipPrefix) return;
    const bKey = `${day}|${ipPrefix}`;
    let s = rawIpDayEntityCounts.get(bKey);
    if (!s) {
      s = new Set();
      rawIpDayEntityCounts.set(bKey, s);
    }
    s.add(entityKey);
  };

  for (const row of input.handheldDailyRows) {
    const day = (row.day || "").slice(0, 10);
    const ipPrefix = normalizeIpPrefix(row.client_ip);
    const rawId = (row.device_id ?? "").trim();
    const key = rawId || (ipPrefix ? `legacy:${ipPrefix}:${(row.device_model ?? "").trim() || "unknown"}` : "");
    if (day && ipPrefix && key) trackRawEntity(day, ipPrefix, `h:${key}`);
  }
  for (const row of input.desktopDailyRows) {
    const day = (row.day || "").slice(0, 10);
    const ipPrefix = normalizeIpPrefix(row.client_ip);
    if (!day || !ipPrefix) continue;
    const cat = row.category === "gizlet_macos" ? "gizlet_macos" : "gizlet_windows";
    trackRawEntity(day, ipPrefix, `d:${cat}|${(row.arch ?? "").trim()}|${(row.client_version ?? "").trim()}`);
  }

  const isHighFanoutIpDay = (day: string, ipPrefix: string): boolean =>
    (rawIpDayEntityCounts.get(`${day}|${ipPrefix}`)?.size ?? 0) > LOW_CARDINALITY_IP_MAX_DEVICES;

  const getBucket = (day: string, ipPrefix: string): IpDayBucket => {
    const bKey = `${day}|${ipPrefix}`;
    let b = ipDayBuckets.get(bKey);
    if (!b) {
      b = {
        day,
        ipPrefix,
        handheldKeys: new Set(),
        linkedUsers: new Set(),
        desktopSigs: new Set(),
        desktopAuthed: false,
      };
      ipDayBuckets.set(bKey, b);
    }
    return b;
  };

  for (const row of input.handheldDailyRows) {
    const day = (row.day || "").slice(0, 10);
    if (!day) continue;
    const rawId = (row.device_id ?? "").trim();
    const ipPrefix = normalizeIpPrefix(row.client_ip);
    const hasDeviceId = rawId.length > 0;
    const key = hasDeviceId
      ? rawId
      : ipPrefix
        ? `legacy:${ipPrefix}:${(row.device_model ?? "").trim() || "unknown"}`
        : "";
    if (!key) continue;

    const linkedUserId = hasDeviceId ? (pg.deviceToUser.get(rawId) ?? null) : null;
    const isStaff = linkedUserId !== null && pg.staffUserIds.has(linkedUserId);
    if (isStaff) {
      excludedStaffDeviceKeys.add(key);
      if (ipPrefix && !isHighFanoutIpDay(day, ipPrefix)) {
        const bKey = `${day}|${ipPrefix}`;
        staffHandheldIpDayCounts.set(bKey, (staffHandheldIpDayCounts.get(bKey) ?? 0) + 1);
      }
      if (excludeStaff) continue;
    }

    let dev = devices.get(key);
    if (!dev) {
      dev = {
        key,
        hasDeviceId,
        linkedUserId,
        hasAuthedReq: false,
        days: new Set(),
        ipPrefixes: new Set(),
        countryWeights: new Map(),
        requests: 0,
        storeRequests: 0,
        installRequests: 0,
      };
      devices.set(key, dev);
    }
    const reqs = Math.max(0, row.requests);
    dev.days.add(day);
    dev.requests += reqs;
    dev.storeRequests += Math.max(0, row.store_requests);
    dev.installRequests += Math.max(0, row.install_requests);
    if (row.authed_requests > 0) dev.hasAuthedReq = true;
    if (ipPrefix) {
      dev.ipPrefixes.add(ipPrefix);
      const bucket = getBucket(day, ipPrefix);
      bucket.handheldKeys.add(key);
      if (linkedUserId) bucket.linkedUsers.add(linkedUserId);
    }
    const country = (row.country ?? "").trim().toUpperCase();
    if (country) {
      dev.countryWeights.set(country, (dev.countryWeights.get(country) ?? 0) + Math.max(1, reqs));
    }
  }

  // 4. Desktop daily aggregation (IPv4 /32 & IPv6 /56 normalized)
  const desktopAllIps = new Set<string>();
  const desktopAuthedIps = new Set<string>();
  const desktopAppActiveIps = new Set<string>();
  const desktopAppActiveDailyIps = new Map<string, Set<string>>();
  const desktopIpDays = new Map<string, Set<string>>();
  const desktopWinIps = new Set<string>();
  const desktopMacIps = new Set<string>();
  const desktopWinIpDays = new Map<string, Set<string>>();
  const desktopMacIpDays = new Map<string, Set<string>>();
  const desktopWinAppActiveIps = new Set<string>();
  const desktopMacAppActiveIps = new Set<string>();
  const desktopWinAppActiveDailyIps = new Map<string, Set<string>>();
  const desktopMacAppActiveDailyIps = new Map<string, Set<string>>();
  const desktopSigs = new Set<string>();
  const desktopIpCountryWeights = new Map<string, Map<string, number>>();
  const desktopDailyIps = new Map<string, Set<string>>();
  const desktopAuthedDailyIps = new Map<string, Set<string>>();
  const desktopWinDailyIps = new Map<string, Set<string>>();
  const desktopMacDailyIps = new Map<string, Set<string>>();
  const desktopWinIpCountries = new Map<string, Map<string, number>>();
  const desktopMacIpCountries = new Map<string, Map<string, number>>();

  const recordCountryWeight = (map: Map<string, Map<string, number>>, ip: string, country: string, weight: number) => {
    if (!country) return;
    let cw = map.get(ip);
    if (!cw) {
      cw = new Map();
      map.set(ip, cw);
    }
    cw.set(country, (cw.get(country) ?? 0) + Math.max(1, weight));
  };

  const excludedStaffDesktopKeys = new Set<string>();

  for (const row of input.desktopDailyRows) {
    const day = (row.day || "").slice(0, 10);
    const ipPrefix = normalizeIpPrefix(row.client_ip);
    if (!day || !ipPrefix) continue;

    const cat = row.category === "gizlet_macos" ? "gizlet_macos" : "gizlet_windows";
    const sig = `${cat}|${(row.arch ?? "").trim()}|${(row.client_version ?? "").trim()}`;
    const staffAttributedDesktop =
      !isHighFanoutIpDay(day, ipPrefix) &&
      (pg.staffIpPrefixes.has(ipPrefix) || staffHandheldIpDayCounts.has(`${day}|${ipPrefix}`));
    if (staffAttributedDesktop) {
      excludedStaffDesktopKeys.add(`${ipPrefix}|${cat}`);
      if (excludeStaff) continue;
    }

    const country = (row.country ?? "").trim().toUpperCase();
    const reqs = Math.max(0, row.requests);

    desktopAllIps.add(ipPrefix);
    desktopSigs.add(`${ipPrefix}|${sig}`);
    recordCountryWeight(desktopIpCountryWeights, ipPrefix, country, reqs);

    let ipDays = desktopIpDays.get(ipPrefix);
    if (!ipDays) {
      ipDays = new Set();
      desktopIpDays.set(ipPrefix, ipDays);
    }
    ipDays.add(day);
    if (row.app_requests > 0) {
      desktopAppActiveIps.add(ipPrefix);
      let appDaySet = desktopAppActiveDailyIps.get(day);
      if (!appDaySet) {
        appDaySet = new Set();
        desktopAppActiveDailyIps.set(day, appDaySet);
      }
      appDaySet.add(ipPrefix);
    }
    if (row.authed_requests > 0) {
      desktopAuthedIps.add(ipPrefix);
      let ad = desktopAuthedDailyIps.get(day);
      if (!ad) {
        ad = new Set();
        desktopAuthedDailyIps.set(day, ad);
      }
      ad.add(ipPrefix);
    }

    let daySet = desktopDailyIps.get(day);
    if (!daySet) {
      daySet = new Set();
      desktopDailyIps.set(day, daySet);
    }
    daySet.add(ipPrefix);

    if (cat === "gizlet_windows") {
      desktopWinIps.add(ipPrefix);
      recordCountryWeight(desktopWinIpCountries, ipPrefix, country, reqs);
      let s = desktopWinDailyIps.get(day);
      if (!s) {
        s = new Set();
        desktopWinDailyIps.set(day, s);
      }
      s.add(ipPrefix);
      let pd = desktopWinIpDays.get(ipPrefix);
      if (!pd) {
        pd = new Set();
        desktopWinIpDays.set(ipPrefix, pd);
      }
      pd.add(day);
      if (row.app_requests > 0) {
        desktopWinAppActiveIps.add(ipPrefix);
        let pas = desktopWinAppActiveDailyIps.get(day);
        if (!pas) {
          pas = new Set();
          desktopWinAppActiveDailyIps.set(day, pas);
        }
        pas.add(ipPrefix);
      }
    } else {
      desktopMacIps.add(ipPrefix);
      recordCountryWeight(desktopMacIpCountries, ipPrefix, country, reqs);
      let s = desktopMacDailyIps.get(day);
      if (!s) {
        s = new Set();
        desktopMacDailyIps.set(day, s);
      }
      s.add(ipPrefix);
      let pd = desktopMacIpDays.get(ipPrefix);
      if (!pd) {
        pd = new Set();
        desktopMacIpDays.set(ipPrefix, pd);
      }
      pd.add(day);
      if (row.app_requests > 0) {
        desktopMacAppActiveIps.add(ipPrefix);
        let pas = desktopMacAppActiveDailyIps.get(day);
        if (!pas) {
          pas = new Set();
          desktopMacAppActiveDailyIps.set(day, pas);
        }
        pas.add(ipPrefix);
      }
    }

    const bucket = getBucket(day, ipPrefix);
    bucket.desktopSigs.add(sig);
    if (row.authed_requests > 0) bucket.desktopAuthed = true;
  }

  // 5. Measure empirical dynamic IP drift multiplier k from real handheld device_ids
  let driftSampleOverall = 0;
  let driftSumOverall = 0;
  let driftSampleCn = 0;
  let driftSumCn = 0;
  let driftSampleNonCn = 0;
  let driftSumNonCn = 0;

  let handheldWithId = 0;
  let handheldLegacyNoId = 0;
  let storeEngagedHandhelds = 0;
  let appInstallingHandhelds = 0;
  let retainedHandhelds = 0;

  const primaryCountryOf = (weights: Map<string, number> | undefined): string => {
    if (!weights || weights.size === 0) return "";
    let best = "";
    let bestW = -1;
    for (const [c, w] of weights) {
      if (w > bestW) {
        bestW = w;
        best = c;
      }
    }
    return best;
  };

  for (const dev of devices.values()) {
    if (dev.hasDeviceId) handheldWithId++;
    else handheldLegacyNoId++;

    if (dev.storeRequests > 0) storeEngagedHandhelds++;
    if (dev.installRequests > 0) appInstallingHandhelds++;
    if (multiDaySupported && dev.days.size >= 2) retainedHandhelds++;

    if (dev.hasDeviceId && dev.ipPrefixes.size > 0) {
      const ipCount = dev.ipPrefixes.size;
      driftSampleOverall++;
      driftSumOverall += ipCount;
      const primaryCountry = primaryCountryOf(dev.countryWeights);
      if (primaryCountry === "CN") {
        driftSampleCn++;
        driftSumCn += ipCount;
      } else if (primaryCountry) {
        driftSampleNonCn++;
        driftSumNonCn += ipCount;
      }
    }
  }

  const driftOverall = driftSampleOverall > 0 ? clamp(driftSumOverall / driftSampleOverall, 1, 20) : 1;
  const driftCnRaw = driftSampleCn > 0 ? clamp(driftSumCn / driftSampleCn, 1, 20) : driftOverall;
  const driftNonCnRaw = driftSampleNonCn > 0 ? clamp(driftSumNonCn / driftSampleNonCn, 1, 20) : driftOverall;
  const driftCn = driftSampleCn >= MIN_REGION_DRIFT_SAMPLE ? driftCnRaw : driftOverall;
  const driftNonCn = driftSampleNonCn >= MIN_REGION_DRIFT_SAMPLE ? driftNonCnRaw : driftOverall;

  // 6. Same-day low-cardinality IP clustering for unregistered handhelds & cross-platform overlap
  const absorbedByRegistered = new Set<string>();
  const uf = new BoundedUnionFind();
  let highFanoutIpDays = 0;
  let cleanDesktopIpDays = 0;
  let overlappingDesktopIpDays = 0;

  const cleanBuckets: IpDayBucket[] = [];
  for (const bucket of ipDayBuckets.values()) {
    if (isHighFanoutIpDay(bucket.day, bucket.ipPrefix)) {
      highFanoutIpDays++;
      continue;
    }
    cleanBuckets.push(bucket);
    // Measure cross-platform overlap across all unauthenticated desktop IP-days
    // (including desktops sharing a clean home IP with a signed-in handheld) while
    // excluding authenticated desktops that are already subtracted from desktopAnonHouseholdsEst.
    if (bucket.desktopSigs.size > 0 && !bucket.desktopAuthed) {
      cleanDesktopIpDays++;
      if (bucket.handheldKeys.size > 0) overlappingDesktopIpDays++;
    }
    if (bucket.linkedUsers.size === 1) {
      for (const hk of bucket.handheldKeys) {
        const dev = devices.get(hk);
        if (dev && !dev.linkedUserId && !dev.hasAuthedReq) {
          absorbedByRegistered.add(hk);
        }
      }
    }
  }

  for (const dev of devices.values()) {
    if (!dev.linkedUserId && !dev.hasAuthedReq && !absorbedByRegistered.has(dev.key)) {
      uf.add(dev.key);
    }
  }
  for (const bucket of cleanBuckets) {
    const anonKeys: string[] = [];
    for (const hk of bucket.handheldKeys) {
      const dev = devices.get(hk);
      if (dev && !dev.linkedUserId && !dev.hasAuthedReq && !absorbedByRegistered.has(hk)) {
        anonKeys.push(hk);
      }
    }
    if (anonKeys.length >= 2) {
      anonKeys.sort();
      const anchor = anonKeys[0]!;
      for (let i = 1; i < anonKeys.length; i++) {
        uf.unionBounded(anchor, anonKeys[i]!, MAX_HOUSEHOLD_CLUSTER_SIZE);
      }
    }
  }

  // Tally handheld identity classes
  const registeredObservedUserIds = new Set<string>();
  const registeredRetainedUserIds = new Set<string>();
  let signedInLinkedHandhelds = 0;
  let signedInUnlinkedHandhelds = 0;
  let signedInUnlinkedRetained = 0;
  let anonHandheldRawDevices = 0;
  const anonClusterRoots = new Set<string>();
  const anonRetainedClusterRoots = new Set<string>();

  for (const dev of devices.values()) {
    const isRetained = multiDaySupported ? dev.days.size >= 2 : dev.storeRequests > 0;
    if (dev.linkedUserId) {
      signedInLinkedHandhelds++;
      registeredObservedUserIds.add(dev.linkedUserId);
      if (isRetained) registeredRetainedUserIds.add(dev.linkedUserId);
    } else if (dev.hasAuthedReq) {
      signedInUnlinkedHandhelds++;
      if (isRetained) signedInUnlinkedRetained++;
    } else {
      anonHandheldRawDevices++;
      if (!absorbedByRegistered.has(dev.key)) {
        const root = uf.find(dev.key);
        anonClusterRoots.add(root);
        if (isRetained) anonRetainedClusterRoots.add(root);
      }
    }
  }

  const anonAbsorbedCount = absorbedByRegistered.size;
  const anonUnabsorbedCount = Math.max(0, anonHandheldRawDevices - anonAbsorbedCount);
  const anonHandheldClusters = anonClusterRoots.size;
  const anonHandheldMergedAway = Math.max(0, anonUnabsorbedCount - anonHandheldClusters);
  const anonRetainedClusters = anonRetainedClusterRoots.size;

  // 7. Calibrate desktop device & household estimates using measured handheld IP drift
  const calibratePlatform = (
    ipSet: Set<string>,
    countryMap: Map<string, Map<string, number>>,
    dailyMap: Map<string, Set<string>>,
    signedInFloor: number,
  ): { est: number; peakDaily: number } => {
    let peakDaily = 0;
    for (const s of dailyMap.values()) {
      if (s.size > peakDaily) peakDaily = s.size;
    }
    if (ipSet.size === 0) return { est: signedInFloor, peakDaily: 0 };

    let cnCount = 0;
    let nonCnCount = 0;
    for (const ip of ipSet) {
      if (primaryCountryOf(countryMap.get(ip)) === "CN") cnCount++;
      else nonCnCount++;
    }
    const rawEst = cnCount / driftCn + nonCnCount / driftNonCn;
    const floor = Math.min(ipSet.size, Math.max(peakDaily, signedInFloor));
    return { est: Math.round(clamp(rawEst, floor, ipSet.size)), peakDaily };
  };

  // Only fold global PG desktop/OS sessions when viewing all sites (PG sessions are not tagged by mirror host)
  const activeDesktopUsersFiltered = new Set<string>();
  const retainedDesktopUsersFiltered = new Set<string>();
  const retainedOsUsersFiltered = new Set<string>();
  if (!siteScoped) {
    for (const uid of pg.window.activeDesktopUserIds) {
      if (!excludeStaff || !pg.staffUserIds.has(uid)) activeDesktopUsersFiltered.add(uid);
    }
    for (const uid of pg.window.retainedDesktopUserIds) {
      if (!excludeStaff || !pg.staffUserIds.has(uid)) retainedDesktopUsersFiltered.add(uid);
    }
    for (const uid of pg.window.retainedOsUserIds ?? []) {
      if (!excludeStaff || !pg.staffUserIds.has(uid)) retainedOsUsersFiltered.add(uid);
    }
  }
  const signedInDesktopUsers = activeDesktopUsersFiltered.size;
  const signedInDesktopSessions = siteScoped ? 0 : pg.window.activeDesktopSessions;

  const hasPgAccountTruth =
    pg.allTime.registeredUsers > 0 ||
    pg.window.activeAnySessionUsers > 0 ||
    pg.window.activeOsUserIds.size > 0 ||
    pg.window.activeDesktopUserIds.size > 0;

  // HTTP auth desktop evidence (used for site-scoped / HTTP-only estimation and to exclude signed-in IPs from anonymous pools)
  const httpAuthedDesktop = calibratePlatform(desktopAuthedIps, desktopIpCountryWeights, desktopAuthedDailyIps, 0);
  const effectiveSignedInDesktopUsers = siteScoped
    ? httpAuthedDesktop.est
    : hasPgAccountTruth
      ? signedInDesktopUsers
      : Math.max(signedInDesktopUsers, httpAuthedDesktop.est);
  const effectiveSignedInDesktopSessions = siteScoped
    ? httpAuthedDesktop.est
    : hasPgAccountTruth
      ? signedInDesktopSessions
      : Math.max(signedInDesktopSessions, httpAuthedDesktop.est);
  const unlinkedAuthedDesktopUsers = hasPgAccountTruth && !siteScoped
    ? 0
    : Math.max(0, effectiveSignedInDesktopUsers - signedInDesktopUsers);

  const overallDesktopHouseholds = calibratePlatform(
    desktopAllIps,
    desktopIpCountryWeights,
    desktopDailyIps,
    effectiveSignedInDesktopUsers,
  );
  const winDesktopAll = calibratePlatform(desktopWinIps, desktopWinIpCountries, desktopWinDailyIps, 0);
  const macDesktopAll = calibratePlatform(desktopMacIps, desktopMacIpCountries, desktopMacDailyIps, 0);
  const desktopPeakDailyIps = overallDesktopHouseholds.peakDaily;

  const crossPlatformOverlapRate = cleanDesktopIpDays > 0 ? overlappingDesktopIpDays / cleanDesktopIpDays : 0;

  // Reconcile unauthenticated desktop HTTP IPs against both HTTP auth evidence and Postgres
  // desktop session IPs so roaming signed-in laptops never inflate anonymous desktop installs
  // and shared-IP registered users never erase unrelated anonymous IPs.
  const pgDesktopIps = !siteScoped && pg.window.activeDesktopIpPrefixes ? pg.window.activeDesktopIpPrefixes : null;
  const isKnownRegDesktopIp = (ip: string): boolean =>
    desktopAuthedIps.has(ip) || (pgDesktopIps !== null && pgDesktopIps.has(ip));

  const desktopUnattributedIps = new Set<string>();
  const desktopUnattributedDailyIps = new Map<string, Set<string>>();
  for (const [ip, days] of desktopIpDays) {
    if (isKnownRegDesktopIp(ip)) continue;
    desktopUnattributedIps.add(ip);
    for (const d of days) {
      let s = desktopUnattributedDailyIps.get(d);
      if (!s) {
        s = new Set();
        desktopUnattributedDailyIps.set(d, s);
      }
      s.add(ip);
    }
  }
  const desktopUnattributedHouseholds = calibratePlatform(
    desktopUnattributedIps,
    desktopIpCountryWeights,
    desktopUnattributedDailyIps,
    0,
  ).est;

  const hasPgDesktopIpEvidence = pgDesktopIps !== null && pgDesktopIps.size > 0;
  let unaccountedPgDesktopUsers = 0;
  if (!siteScoped) {
    if (hasPgDesktopIpEvidence) {
      // Reconcile PG users missing ipAddress against authenticated HTTP IPs not already in pgDesktopIps
      const extraHttpAuthedIps = new Set<string>();
      const extraHttpAuthedDailyIps = new Map<string, Set<string>>();
      for (const ip of desktopAuthedIps) {
        if (pgDesktopIps.has(ip)) continue;
        extraHttpAuthedIps.add(ip);
        for (const d of desktopIpDays.get(ip) ?? []) {
          let s = extraHttpAuthedDailyIps.get(d);
          if (!s) {
            s = new Set();
            extraHttpAuthedDailyIps.set(d, s);
          }
          s.add(ip);
        }
      }
      const extraHttpAuthedHouseholds = calibratePlatform(
        extraHttpAuthedIps,
        desktopIpCountryWeights,
        extraHttpAuthedDailyIps,
        0,
      ).est;
      unaccountedPgDesktopUsers = Math.max(
        0,
        (pg.window.activeDesktopUsersWithoutIp ?? 0) - extraHttpAuthedHouseholds,
      );
    } else {
      unaccountedPgDesktopUsers = Math.max(0, signedInDesktopUsers - httpAuthedDesktop.est);
    }
  }
  const desktopAnonHouseholdsEst = Math.max(0, desktopUnattributedHouseholds - unaccountedPgDesktopUsers);

  // Split desktop devices cleanly into Signed-In (exact PG sessions when global) + Anonymous (drift-calibrated unattributed IPs)
  const splitPlatformSet = (
    ipDaysMap: Map<string, Set<string>>,
    countryMap: Map<string, Map<string, number>>,
    appActiveSet: Set<string>,
    wantKnownReg: boolean,
  ) => {
    const ips = new Set<string>();
    const dailyIps = new Map<string, Set<string>>();
    const appIps = new Set<string>();
    const appDailyIps = new Map<string, Set<string>>();
    const retIps = new Set<string>();
    const retDailyIps = new Map<string, Set<string>>();
    for (const [ip, days] of ipDaysMap) {
      if (isKnownRegDesktopIp(ip) !== wantKnownReg) continue;
      ips.add(ip);
      const isApp = appActiveSet.has(ip);
      const isRet = multiDaySupported ? days.size >= 2 : isApp;
      if (isApp) appIps.add(ip);
      if (isRet) retIps.add(ip);
      for (const d of days) {
        let s = dailyIps.get(d);
        if (!s) {
          s = new Set();
          dailyIps.set(d, s);
        }
        s.add(ip);
        if (isApp) {
          let sa = appDailyIps.get(d);
          if (!sa) {
            sa = new Set();
            appDailyIps.set(d, sa);
          }
          sa.add(ip);
        }
        if (isRet) {
          let sr = retDailyIps.get(d);
          if (!sr) {
            sr = new Set();
            retDailyIps.set(d, sr);
          }
          sr.add(ip);
        }
      }
    }
    return {
      est: calibratePlatform(ips, countryMap, dailyIps, 0).est,
      appEst: calibratePlatform(appIps, countryMap, appDailyIps, 0).est,
      retEst: calibratePlatform(retIps, countryMap, retDailyIps, 0).est,
    };
  };

  const winAnon = splitPlatformSet(desktopWinIpDays, desktopWinIpCountries, desktopWinAppActiveIps, false);
  const macAnon = splitPlatformSet(desktopMacIpDays, desktopMacIpCountries, desktopMacAppActiveIps, false);
  const winReg = splitPlatformSet(desktopWinIpDays, desktopWinIpCountries, desktopWinAppActiveIps, true);
  const macReg = splitPlatformSet(desktopMacIpDays, desktopMacIpCountries, desktopMacAppActiveIps, true);

  let desktopWinEst = 0;
  let desktopMacEst = 0;
  let desktopEstDevices = 0;
  let desktopSignedInEst = 0;
  let desktopAnonEst = 0;
  let desktopWinAppEst = 0;
  let desktopMacAppEst = 0;
  let desktopWinRetEst = 0;
  let desktopMacRetEst = 0;

  const splitCountByPlatform = (total: number, knownWin: number, knownMac: number): [number, number] => {
    const cappedWin = Math.min(total, Math.max(0, knownWin));
    const cappedMac = Math.min(total - cappedWin, Math.max(0, knownMac));
    const rem = Math.max(0, total - cappedWin - cappedMac);
    if (rem === 0) return [cappedWin, cappedMac];
    const httpWinW = desktopWinIps.size;
    const httpMacW = desktopMacIps.size;
    const addWin = httpWinW + httpMacW > 0 ? Math.round((rem * httpWinW) / (httpWinW + httpMacW)) : Math.ceil(rem / 2);
    return [cappedWin + addWin, cappedMac + (rem - addWin)];
  };

  if (!siteScoped && signedInDesktopSessions > 0) {
    // Use exact Postgres signed-in desktop sessions so roaming signed-in laptops never inflate device counts,
    // plus drift-calibrated anonymous unattributed desktop installs.
    const [signedInWin, signedInMac] = splitCountByPlatform(
      signedInDesktopSessions,
      pg.window.activeDesktopWinSessions ?? 0,
      pg.window.activeDesktopMacSessions ?? 0,
    );
    // Reduce anonymous platform estimates by unaccounted PG users when PG session IPs were absent
    const rawAnonTotal = winAnon.est + macAnon.est;
    const anonScale =
      rawAnonTotal > 0 && unaccountedPgDesktopUsers > 0
        ? Math.max(0, rawAnonTotal - unaccountedPgDesktopUsers) / rawAnonTotal
        : 1;
    const anonWinDevices = Math.round(winAnon.est * anonScale);
    const anonMacDevices = Math.round(macAnon.est * anonScale);

    desktopSignedInEst = signedInDesktopSessions;
    desktopAnonEst = anonWinDevices + anonMacDevices;
    desktopWinEst = signedInWin + anonWinDevices;
    desktopMacEst = signedInMac + anonMacDevices;
    desktopEstDevices = desktopWinEst + desktopMacEst;

    desktopWinAppEst = Math.min(desktopWinEst, Math.min(signedInWin, winReg.appEst) + Math.min(anonWinDevices, winAnon.appEst));
    desktopMacAppEst = Math.min(desktopMacEst, Math.min(signedInMac, macReg.appEst) + Math.min(anonMacDevices, macAnon.appEst));

    const pgRetainedDeskTotal = multiDaySupported
      ? Math.max(pg.window.retainedDesktopSessions ?? 0, retainedDesktopUsersFiltered.size)
      : Math.max(signedInDesktopSessions, activeDesktopUsersFiltered.size);
    const [pgRetWin, pgRetMac] = splitCountByPlatform(
      Math.min(signedInDesktopSessions, pgRetainedDeskTotal),
      pg.window.retainedDesktopWinSessions ?? 0,
      pg.window.retainedDesktopMacSessions ?? 0,
    );
    desktopWinRetEst = Math.min(
      desktopWinEst,
      Math.min(signedInWin, Math.max(pgRetWin, winReg.retEst)) + Math.min(anonWinDevices, winAnon.retEst),
    );
    desktopMacRetEst = Math.min(
      desktopMacEst,
      Math.min(signedInMac, Math.max(pgRetMac, macReg.retEst)) + Math.min(anonMacDevices, macAnon.retEst),
    );
  } else {
    desktopWinEst = winDesktopAll.est;
    desktopMacEst = macDesktopAll.est;
    desktopEstDevices = Math.max(effectiveSignedInDesktopSessions, overallDesktopHouseholds.est, desktopWinEst + desktopMacEst);
    desktopSignedInEst = Math.min(desktopEstDevices, effectiveSignedInDesktopSessions);
    desktopAnonEst = Math.max(0, desktopEstDevices - desktopSignedInEst);

    const winAppAll = calibratePlatform(desktopWinAppActiveIps, desktopWinIpCountries, desktopWinAppActiveDailyIps, 0).est;
    const macAppAll = calibratePlatform(desktopMacAppActiveIps, desktopMacIpCountries, desktopMacAppActiveDailyIps, 0).est;
    desktopWinAppEst = Math.min(desktopWinEst, winAppAll);
    desktopMacAppEst = Math.min(desktopMacEst, macAppAll);

    const collectRetainedIps = (
      ipDaysMap: Map<string, Set<string>>,
      appActiveSet: Set<string>,
    ): { ips: Set<string>; dailyIps: Map<string, Set<string>> } => {
      const ips = new Set<string>();
      const dailyIps = new Map<string, Set<string>>();
      for (const [ip, days] of ipDaysMap) {
        const meetsRetention = multiDaySupported ? days.size >= 2 : appActiveSet.has(ip);
        if (!meetsRetention) continue;
        ips.add(ip);
        for (const d of days) {
          let s = dailyIps.get(d);
          if (!s) {
            s = new Set();
            dailyIps.set(d, s);
          }
          s.add(ip);
        }
      }
      return { ips, dailyIps };
    };
    const winRetAll = collectRetainedIps(desktopWinIpDays, desktopWinAppActiveIps);
    const macRetAll = collectRetainedIps(desktopMacIpDays, desktopMacAppActiveIps);
    desktopWinRetEst = Math.min(
      desktopWinEst,
      calibratePlatform(winRetAll.ips, desktopWinIpCountries, winRetAll.dailyIps, 0).est,
    );
    desktopMacRetEst = Math.min(
      desktopMacEst,
      calibratePlatform(macRetAll.ips, desktopMacIpCountries, macRetAll.dailyIps, 0).est,
    );
  }

  const desktopAppActiveDevicesEst = Math.min(desktopEstDevices, desktopWinAppEst + desktopMacAppEst);
  const desktopRetainedDevicesEst = Math.min(desktopEstDevices, desktopWinRetEst + desktopMacRetEst);

  const desktopAnonDevicesEst = Math.max(desktopAnonHouseholdsEst, desktopAnonEst);
  const desktopAnonOnlyUsers = Math.max(0, Math.round(desktopAnonHouseholdsEst * (1 - crossPlatformOverlapRate)));
  const desktopUnattributedPeakDaily = Math.max(
    0,
    ...[...desktopUnattributedDailyIps.values()].map((s) => s.size),
  );
  const desktopAnonPeakDailyIps = Math.max(0, desktopUnattributedPeakDaily - unaccountedPgDesktopUsers);
  const desktopAnonPeakOnly = Math.max(
    0,
    Math.round(desktopAnonPeakDailyIps * (1 - crossPlatformOverlapRate)),
  );

  // Retained anonymous desktop-only users
  const anonDesktopRetainedIps = new Set<string>();
  const anonDesktopRetainedDailyIps = new Map<string, Set<string>>();
  let siteScopedAuthedDesktopRetainedIps = 0;
  for (const [ip, days] of desktopIpDays) {
    const meetsRetention = multiDaySupported ? days.size >= 2 : desktopAppActiveIps.has(ip);
    if (!meetsRetention) continue;
    if (desktopAuthedIps.has(ip)) {
      siteScopedAuthedDesktopRetainedIps++;
      continue;
    }
    if (pgDesktopIps && pgDesktopIps.has(ip)) continue;
    anonDesktopRetainedIps.add(ip);
    for (const d of days) {
      let s = anonDesktopRetainedDailyIps.get(d);
      if (!s) {
        s = new Set();
        anonDesktopRetainedDailyIps.set(d, s);
      }
      s.add(ip);
    }
  }
  const desktopAnonRetainedHouseholds = calibratePlatform(
    anonDesktopRetainedIps,
    desktopIpCountryWeights,
    anonDesktopRetainedDailyIps,
    0,
  ).est;
  const desktopAnonRetainedOnlyUsers = Math.min(
    desktopAnonOnlyUsers,
    Math.max(0, Math.round(desktopAnonRetainedHouseholds * (1 - crossPlatformOverlapRate))),
  );

  // 8. Unified registered vs unregistered product user counts & 3-point prediction interval
  // Postgres is the ground truth for registered accounts: active registered users can NEVER
  // exceed total external registered users in Postgres.
  const exactRegisteredClientUserIds = new Set<string>(registeredObservedUserIds);
  if (!siteScoped) {
    for (const uid of pg.window.activeOsUserIds) {
      if (!excludeStaff || !pg.staffUserIds.has(uid)) exactRegisteredClientUserIds.add(uid);
    }
    for (const uid of activeDesktopUsersFiltered) {
      exactRegisteredClientUserIds.add(uid);
    }
  }

  const registeredExactUsers = exactRegisteredClientUserIds.size;
  const pgRegisteredCeiling = pg.allTime.registeredUsers > 0 ? pg.allTime.registeredUsers : Number.POSITIVE_INFINITY;
  const siteRegisteredCeiling =
    pg.window.activeAnySessionUsers > 0 ? pg.window.activeAnySessionUsers : pgRegisteredCeiling;

  let registeredClientUsers: number;
  if (!siteScoped && hasPgAccountTruth) {
    registeredClientUsers = Math.min(pgRegisteredCeiling, registeredExactUsers);
  } else if (siteScoped && hasPgAccountTruth) {
    registeredClientUsers = Math.min(
      siteRegisteredCeiling,
      registeredExactUsers + signedInUnlinkedHandhelds + unlinkedAuthedDesktopUsers,
    );
  } else {
    registeredClientUsers = registeredExactUsers + signedInUnlinkedHandhelds + unlinkedAuthedDesktopUsers;
  }

  const unregisteredProductUsers = anonHandheldClusters + desktopAnonOnlyUsers;
  const recommendedUsers = registeredClientUsers + unregisteredProductUsers;

  const lowUsers = Math.min(
    recommendedUsers,
    registeredClientUsers + (multiDaySupported ? anonRetainedClusters + desktopAnonPeakOnly : anonRetainedClusters),
  );
  const highUsers = Math.max(
    recommendedUsers,
    registeredClientUsers + anonHandheldRawDevices + desktopAnonDevicesEst,
  );

  // Require real multi-day evidence for retention on 7d-90d (never count a 1-day desktop sign-in as retained)
  const retainedRegisteredSet = new Set<string>(registeredRetainedUserIds);
  if (!siteScoped) {
    const osRetainedSource = multiDaySupported ? retainedOsUsersFiltered : pg.window.activeOsUserIds;
    for (const uid of osRetainedSource) {
      if (!excludeStaff || !pg.staffUserIds.has(uid)) retainedRegisteredSet.add(uid);
    }
    const desktopRetainedSource = multiDaySupported ? retainedDesktopUsersFiltered : activeDesktopUsersFiltered;
    for (const uid of desktopRetainedSource) {
      retainedRegisteredSet.add(uid);
    }
  }
  const retainedRegisteredRaw =
    !siteScoped && hasPgAccountTruth
      ? retainedRegisteredSet.size
      : retainedRegisteredSet.size +
        signedInUnlinkedRetained +
        Math.min(unlinkedAuthedDesktopUsers, siteScopedAuthedDesktopRetainedIps);
  const retainedRegisteredUsers = Math.min(registeredClientUsers, retainedRegisteredRaw);
  const retainedUnregisteredUsers = anonRetainedClusters + desktopAnonRetainedOnlyUsers;
  const retainedProductUsers = retainedRegisteredUsers + retainedUnregisteredUsers;

  const registeredActiveUsers = !siteScoped && hasPgAccountTruth
    ? Math.min(
        pgRegisteredCeiling,
        Math.max(registeredClientUsers, pg.window.activeAnySessionUsers, pg.window.engagedUsers),
      )
    : registeredClientUsers;

  // User funnel includes all active registered accounts (client + web/ecosystem) alongside
  // deduplicated unregistered client users so Stage 2's registered split always matches Stage 4.
  const totalRealProductUsers = registeredActiveUsers + unregisteredProductUsers;

  // 9. Daily trend series (sorted chronologically)
  const allDays = new Set<string>();
  for (const dev of devices.values()) {
    for (const d of dev.days) allDays.add(d);
  }
  for (const d of desktopDailyIps.keys()) allDays.add(d);

  const dailyTrend = [...allDays]
    .sort()
    .map((day) => {
      const dayRegisteredUsers = new Set<string>();
      let dayRegHandhelds = 0;
      let dayAnonHandhelds = 0;
      let daySignedInUnlinked = 0;
      const dayAnonKeys = new Set<string>();

      for (const dev of devices.values()) {
        if (!dev.days.has(day)) continue;
        if (dev.linkedUserId) {
          dayRegHandhelds++;
          dayRegisteredUsers.add(dev.linkedUserId);
        } else if (dev.hasAuthedReq) {
          dayRegHandhelds++;
          daySignedInUnlinked++;
        } else {
          dayAnonHandhelds++;
          dayAnonKeys.add(dev.key);
        }
      }

      const dayUf = new BoundedUnionFind();
      const dayAbsorbed = new Set<string>();
      const dayDesktopIps = desktopDailyIps.get(day) ?? new Set<string>();
      let dayOverlappingDesktopIps = 0;

      for (const k of dayAnonKeys) dayUf.add(k);

      for (const bucket of ipDayBuckets.values()) {
        if (bucket.day !== day) continue;
        if (isHighFanoutIpDay(bucket.day, bucket.ipPrefix)) continue;

        if (bucket.desktopSigs.size > 0 && bucket.handheldKeys.size > 0) {
          dayOverlappingDesktopIps++;
        }
        if (bucket.linkedUsers.size === 1) {
          for (const hk of bucket.handheldKeys) {
            if (dayAnonKeys.has(hk)) dayAbsorbed.add(hk);
          }
        }
        const bucketAnons = [...bucket.handheldKeys].filter((hk) => dayAnonKeys.has(hk) && !dayAbsorbed.has(hk)).sort();
        if (bucketAnons.length >= 2) {
          const anchor = bucketAnons[0]!;
          for (let i = 1; i < bucketAnons.length; i++) {
            dayUf.unionBounded(anchor, bucketAnons[i]!, MAX_HOUSEHOLD_CLUSTER_SIZE);
          }
        }
      }

      const dayAnonRoots = new Set<string>();
      for (const k of dayAnonKeys) {
        if (!dayAbsorbed.has(k)) dayAnonRoots.add(dayUf.find(k));
      }

      const dayNonOverlappingDesktop = Math.max(0, dayDesktopIps.size - dayOverlappingDesktopIps);
      const estActiveUsers = dayRegisteredUsers.size + daySignedInUnlinked + dayAnonRoots.size + dayNonOverlappingDesktop;

      return {
        day,
        handheld_devices: dayRegHandhelds + dayAnonHandhelds,
        registered_handhelds: dayRegHandhelds,
        anonymous_handhelds: dayAnonHandhelds,
        desktop_ips: dayDesktopIps.size,
        est_active_users: estActiveUsers,
      };
    });

  const handheldTotal = devices.size;
  const totalEstDevices = handheldTotal + desktopEstDevices;
  const signedInHandheldTotal = signedInLinkedHandhelds + signedInUnlinkedHandhelds;
  const signedInDevicesObserved =
    Math.max(signedInLinkedHandhelds, siteScoped ? 0 : pg.window.activeOsDeviceCount) +
    signedInUnlinkedHandhelds +
    signedInDesktopSessions;
  const avgDevicesPerSignedInUser =
    registeredClientUsers > 0 ? round2(Math.max(registeredClientUsers, signedInDevicesObserved) / registeredClientUsers) : 0;

  const excludedStaffUsersTotal = excludeStaff ? pg.allTime.staffUsers : 0;
  const excludedStaffDevicesTotal = excludeStaff ? excludedStaffDeviceKeys.size + excludedStaffDesktopKeys.size : 0;

  return {
    configured,
    empty_dataset: emptyDataset,
    truncated,
    range,
    site,
    exclude_staff: excludeStaff,
    site_scoped_pg_note: siteScoped,
    install_funnel: {
      intent: {
        install_page_ips: installPageIps,
        direct_download_ips: directDownloadIps,
        direct_os_download_ips: directOsDownloadIps,
        direct_desktop_download_ips: directDesktopDownloadIps,
        os_intent_ips: osIntentIps,
        desktop_intent_ips: desktopIntentIps,
        cdn_redirect_note: true,
      },
      client_reach: {
        total_est_devices: totalEstDevices,
        handheld_devices: handheldTotal,
        handheld_with_id: handheldWithId,
        handheld_legacy_no_id: handheldLegacyNoId,
        desktop_est_devices: desktopEstDevices,
        desktop_signed_in_est: desktopSignedInEst,
        desktop_anon_est: desktopAnonEst,
        desktop_windows_est: desktopWinEst,
        desktop_macos_est: desktopMacEst,
        desktop_raw_unique_ips: desktopAllIps.size,
        desktop_peak_daily_ips: desktopPeakDailyIps,
        desktop_unique_signatures: desktopSigs.size,
      },
      engaged_installs: {
        store_engaged_handhelds: storeEngagedHandhelds,
        app_installing_handhelds: appInstallingHandhelds,
        retained_handhelds: retainedHandhelds,
        retained_desktop_est: desktopRetainedDevicesEst,
        desktop_windows_retained_est: desktopWinRetEst,
        desktop_macos_retained_est: desktopMacRetEst,
        retained_devices: (multiDaySupported ? retainedHandhelds : storeEngagedHandhelds) + desktopRetainedDevicesEst,
        app_active_desktop_est: desktopAppActiveDevicesEst,
        desktop_windows_app_est: desktopWinAppEst,
        desktop_macos_app_est: desktopMacAppEst,
        app_active_devices: appInstallingHandhelds + desktopAppActiveDevicesEst,
        multi_day_supported: multiDaySupported,
      },
      unique_users_estimate: {
        low: lowUsers,
        recommended: recommendedUsers,
        high: highUsers,
        registered_client_users: registeredClientUsers,
        registered_exact_users: registeredExactUsers,
        signed_in_unlinked_handhelds: signedInUnlinkedHandhelds,
        unregistered_handheld_users: anonHandheldClusters,
        unregistered_handheld_raw_devices: anonHandheldRawDevices,
        unregistered_handheld_absorbed: anonAbsorbedCount,
        unregistered_handheld_merged_away: anonHandheldMergedAway,
        unregistered_desktop_only_users: desktopAnonOnlyUsers,
      },
    },
    user_funnel: {
      purity: {
        total_requests: totalRequests,
        real_requests: realRequests,
        non_real_requests: nonRealRequests,
        real_request_pct: pct(realRequests, totalRequests),
        total_ips: totalIps,
        real_ips: realIps,
        non_real_ips: nonRealIps,
        pure_non_real_ips: pureNonRealIps,
        real_ip_pct: pct(realIps, totalIps),
        excluded_staff_users: excludedStaffUsersTotal,
        excluded_staff_devices: excludedStaffDevicesTotal,
        categories,
      },
      stages: {
        real_reach_ips: realIps,
        browser_ips: browserIps,
        web_play_ips: webPlayIps,
        explore_ips: exploreIps,
        real_product_users: totalRealProductUsers,
        unregistered_product_users: unregisteredProductUsers,
        registered_product_users: registeredActiveUsers,
        unregistered_share_pct: pct(unregisteredProductUsers, totalRealProductUsers),
        retained_product_users: retainedProductUsers,
        retained_unregistered_users: retainedUnregisteredUsers,
        retained_registered_users: retainedRegisteredUsers,
        registered_active_users: registeredActiveUsers,
        new_registered_users: pg.window.newUsers,
        engaged_users_in_window: pg.window.engagedUsers,
      },
      all_time_pg: {
        registered_users: pg.allTime.registeredUsers,
        staff_users: pg.allTime.staffUsers,
        linked_handheld_users: pg.allTime.linkedHandheldUsers,
        linked_handheld_devices: pg.allTime.linkedHandheldDevices,
        desktop_signed_in_users: pg.allTime.desktopSignedInUsers,
        cloud_save_users: pg.allTime.cloudSaveUsers,
        community_users: pg.allTime.communityUsers,
        creator_users: pg.allTime.creatorUsers,
        engaged_or_creator_users: pg.allTime.engagedOrCreatorUsers,
      },
    },
    parameters: {
      ip_drift: {
        overall: round2(driftOverall),
        cn: round2(driftCn),
        non_cn: round2(driftNonCn),
        cn_raw: round2(driftCnRaw),
        non_cn_raw: round2(driftNonCnRaw),
        sample_overall: driftSampleOverall,
        sample_cn: driftSampleCn,
        sample_non_cn: driftSampleNonCn,
      },
      unregistered_share_pct: pct(unregisteredProductUsers, totalRealProductUsers),
      os_signin_penetration_pct: pct(signedInHandheldTotal, handheldTotal),
      avg_devices_per_signed_in_user: avgDevicesPerSignedInUser,
      same_day_ip_merge_pct: pct(anonHandheldMergedAway + anonAbsorbedCount, anonHandheldRawDevices),
      low_cardinality_ip_max: LOW_CARDINALITY_IP_MAX_DEVICES,
      high_fanout_ip_days: highFanoutIpDays,
      cross_platform_overlap_pct: round1(crossPlatformOverlapRate * 100),
      cross_platform_sample_ip_days: cleanDesktopIpDays,
      retention_2d_pct: multiDaySupported ? pct(retainedHandhelds, handheldTotal) : 0,
      store_engagement_pct: pct(storeEngagedHandhelds, handheldTotal),
      non_real_traffic_pct: pct(nonRealRequests, totalRequests),
    },
    daily_trend: dailyTrend,
  };
}

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

async function queryPgFunnelSnapshot(
  env: Env,
  pool: Pool,
  hours: number,
  excludeStaff: boolean,
): Promise<PgFunnelSnapshot> {
  const staff = await staffMembers(pool, env.BOOTSTRAP_ADMINS).catch(() => []);
  const staffUserIds = new Set(staff.map((m) => m.user_id));
  const excludeIds = excludeStaff ? [...staffUserIds] : [];
  const windowStartIso = new Date(Date.now() - hours * 3600 * 1000).toISOString();

  const staffIdArray = [...staffUserIds];
  const [deviceLinksRes, activeSessionsRes, staffIpsRes, countsRes] = await Promise.all([
    pool
      .query<{ device_id: string; user_id: string }>(
        `SELECT DISTINCT ON (device_id) device_id, user_id
           FROM (
             SELECT device_id, user_id, linked_at AS ts
               FROM fame_devices
              WHERE device_id IS NOT NULL AND device_id <> ''
             UNION ALL
             SELECT "deviceId" AS device_id, "userId" AS user_id, "updatedAt" AS ts
               FROM "session"
              WHERE "deviceId" IS NOT NULL AND "deviceId" <> ''
           ) combined
          ORDER BY device_id, ts DESC`,
      )
      .catch((err) => {
        console.error("Failed to query PG device links", err);
        return { rows: [] as { device_id: string; user_id: string }[] };
      }),
    pool
      .query<{
        user_id: string;
        client_id: string | null;
        distinct_devices: number;
        win_devices: number;
        mac_devices: number;
        retained_devices: number;
        retained_win_devices: number;
        retained_mac_devices: number;
        ip_addresses: string[] | null;
        multi_day_retained: boolean;
      }>(
        `SELECT "userId" AS user_id,
                "clientId" AS client_id,
                count(DISTINCT COALESCE(NULLIF("deviceId", ''), id))::int AS distinct_devices,
                count(DISTINCT CASE WHEN "userAgent" ~* 'Win|Windows' THEN COALESCE(NULLIF("deviceId", ''), id) END)::int AS win_devices,
                count(DISTINCT CASE WHEN "userAgent" ~* 'Mac|Darwin|CFNetwork' THEN COALESCE(NULLIF("deviceId", ''), id) END)::int AS mac_devices,
                count(DISTINCT CASE WHEN "createdAt" >= $1::timestamptz AND date_trunc('day', "updatedAt" AT TIME ZONE 'UTC') > date_trunc('day', "createdAt" AT TIME ZONE 'UTC') THEN COALESCE(NULLIF("deviceId", ''), id) END)::int AS retained_devices,
                count(DISTINCT CASE WHEN "userAgent" ~* 'Win|Windows' AND "createdAt" >= $1::timestamptz AND date_trunc('day', "updatedAt" AT TIME ZONE 'UTC') > date_trunc('day', "createdAt" AT TIME ZONE 'UTC') THEN COALESCE(NULLIF("deviceId", ''), id) END)::int AS retained_win_devices,
                count(DISTINCT CASE WHEN "userAgent" ~* 'Mac|Darwin|CFNetwork' AND "createdAt" >= $1::timestamptz AND date_trunc('day', "updatedAt" AT TIME ZONE 'UTC') > date_trunc('day', "createdAt" AT TIME ZONE 'UTC') THEN COALESCE(NULLIF("deviceId", ''), id) END)::int AS retained_mac_devices,
                array_remove(array_agg(DISTINCT NULLIF("ipAddress", '')), NULL) AS ip_addresses,
                (
                  bool_or(
                    "createdAt" >= $1::timestamptz
                    AND date_trunc('day', "updatedAt" AT TIME ZONE 'UTC') > date_trunc('day', "createdAt" AT TIME ZONE 'UTC')
                  )
                  OR count(DISTINCT date_trunc('day', "updatedAt" AT TIME ZONE 'UTC')) >= 2
                ) AS multi_day_retained
           FROM "session"
          WHERE "updatedAt" >= $1::timestamptz
            AND NOT ("userId" = ANY($2::text[]))
          GROUP BY "userId", "clientId"`,
        [windowStartIso, excludeIds],
      )
      .catch((err) => {
        console.error("Failed to query PG active sessions", err);
        return {
          rows: [] as {
            user_id: string;
            client_id: string | null;
            distinct_devices: number;
            win_devices: number;
            mac_devices: number;
            retained_devices: number;
            retained_win_devices: number;
            retained_mac_devices: number;
            ip_addresses: string[] | null;
            multi_day_retained: boolean;
          }[],
        };
      }),
    staffIdArray.length > 0
      ? pool
          .query<{ ip_address: string }>(
            `SELECT DISTINCT "ipAddress" AS ip_address
               FROM "session"
              WHERE "userId" = ANY($1::text[])
                AND "updatedAt" >= $2::timestamptz
                AND "ipAddress" IS NOT NULL
                AND "ipAddress" <> ''`,
            [staffIdArray, windowStartIso],
          )
          .catch((err) => {
            console.error("Failed to query PG staff session IPs", err);
            return { rows: [] as { ip_address: string }[] };
          })
      : Promise.resolve({ rows: [] as { ip_address: string }[] }),
    pool
      .query<{
        registered_users: number;
        new_users: number;
        linked_handheld_users: number;
        linked_handheld_devices: number;
        desktop_signed_in_users: number;
        cloud_save_users: number;
        community_users: number;
        creator_users: number;
        engaged_or_creator_users: number;
        engaged_users_window: number;
        active_or_engaged_users_window: number;
      }>(
        `WITH
         ext_users AS (
           SELECT id, "createdAt" FROM "user" WHERE NOT (id = ANY($2::text[]))
         ),
         all_linked_handhelds AS (
           SELECT device_id, user_id FROM fame_devices WHERE NOT (user_id = ANY($2::text[]))
           UNION
           SELECT "deviceId" AS device_id, "userId" AS user_id
             FROM "session"
            WHERE "deviceId" IS NOT NULL AND "deviceId" <> '' AND NOT ("userId" = ANY($2::text[]))
         ),
         cloud_u AS (
           SELECT DISTINCT "userId" AS uid FROM cloud_profile WHERE "deletedAt" IS NULL AND NOT ("userId" = ANY($2::text[]))
         ),
         community_u AS (
           SELECT user_id AS uid FROM ratings WHERE NOT (user_id = ANY($2::text[]))
           UNION
           SELECT user_id AS uid FROM likes WHERE NOT (user_id = ANY($2::text[]))
           UNION
           SELECT user_id AS uid FROM comments WHERE deleted_at IS NULL AND user_id IS NOT NULL AND NOT (user_id = ANY($2::text[]))
           UNION
           SELECT user_id AS uid FROM wants WHERE NOT (user_id = ANY($2::text[]))
         ),
         creator_u AS (
           SELECT owner_user_id AS uid FROM hosted_gizlets WHERE deleted_at IS NULL AND owner_user_id IS NOT NULL AND NOT (owner_user_id = ANY($2::text[]))
           UNION
           SELECT user_id AS uid FROM fame_authors WHERE developer IS TRUE AND NOT (user_id = ANY($2::text[]))
         ),
         engaged_win AS (
           SELECT "userId" AS uid FROM cloud_profile WHERE "deletedAt" IS NULL AND "updatedAt" >= $1::timestamptz AND NOT ("userId" = ANY($2::text[]))
           UNION
           SELECT user_id AS uid FROM ratings WHERE updated_at >= $1::timestamptz AND NOT (user_id = ANY($2::text[]))
           UNION
           SELECT user_id AS uid FROM likes WHERE created_at >= $1::timestamptz AND NOT (user_id = ANY($2::text[]))
           UNION
           SELECT user_id AS uid FROM comments WHERE deleted_at IS NULL AND user_id IS NOT NULL AND created_at >= $1::timestamptz AND NOT (user_id = ANY($2::text[]))
           UNION
           SELECT user_id AS uid FROM wants WHERE created_at >= $1::timestamptz AND NOT (user_id = ANY($2::text[]))
           UNION
           SELECT owner_user_id AS uid FROM hosted_gizlets WHERE deleted_at IS NULL AND owner_user_id IS NOT NULL AND created_at >= $1::timestamptz AND NOT (owner_user_id = ANY($2::text[]))
         )
         SELECT
           (SELECT count(*)::int FROM ext_users) AS registered_users,
           (SELECT count(*)::int FROM ext_users WHERE "createdAt" >= $1::timestamptz) AS new_users,
           (SELECT count(DISTINCT user_id)::int FROM all_linked_handhelds) AS linked_handheld_users,
           (SELECT count(DISTINCT device_id)::int FROM all_linked_handhelds) AS linked_handheld_devices,
           (SELECT count(DISTINCT "userId")::int FROM "session" WHERE "clientId" = 'gizlet-desktop' AND NOT ("userId" = ANY($2::text[]))) AS desktop_signed_in_users,
           (SELECT count(*)::int FROM cloud_u) AS cloud_save_users,
           (SELECT count(*)::int FROM community_u) AS community_users,
           (SELECT count(*)::int FROM creator_u) AS creator_users,
           (SELECT count(*)::int FROM (SELECT uid FROM cloud_u UNION SELECT uid FROM community_u UNION SELECT uid FROM creator_u) u) AS engaged_or_creator_users,
           (SELECT count(*)::int FROM engaged_win) AS engaged_users_window,
           (SELECT count(*)::int FROM (
              SELECT "userId" AS uid FROM "session" WHERE "updatedAt" >= $1::timestamptz AND NOT ("userId" = ANY($2::text[]))
              UNION
              SELECT uid FROM engaged_win
            ) active_u) AS active_or_engaged_users_window`,
        [windowStartIso, excludeIds],
      )
      .catch((err) => {
        console.error("Failed to query PG funnel counts", err);
        return { rows: [] };
      }),
  ]);

  const deviceToUser = new Map<string, string>();
  for (const row of deviceLinksRes.rows) {
    if (row.device_id && row.user_id) deviceToUser.set(row.device_id, row.user_id);
  }

  const staffIpPrefixes = new Set<string>();
  for (const row of staffIpsRes.rows) {
    const norm = normalizeIpPrefix(row.ip_address);
    if (norm) staffIpPrefixes.add(norm);
  }

  const activeOsUserIds = new Set<string>();
  const retainedOsUserIds = new Set<string>();
  const activeDesktopUserIds = new Set<string>();
  const retainedDesktopUserIds = new Set<string>();
  const activeDesktopIpPrefixes = new Set<string>();
  let activeDesktopUsersWithoutIp = 0;
  const activeAnyUserIds = new Set<string>();
  let activeOsDeviceCount = 0;
  let activeDesktopSessions = 0;
  let activeDesktopWinSessions = 0;
  let activeDesktopMacSessions = 0;
  let retainedDesktopSessions = 0;
  let retainedDesktopWinSessions = 0;
  let retainedDesktopMacSessions = 0;

  for (const row of activeSessionsRes.rows) {
    activeAnyUserIds.add(row.user_id);
    if (row.client_id === "gizlet-os") {
      activeOsUserIds.add(row.user_id);
      if (row.multi_day_retained) retainedOsUserIds.add(row.user_id);
      activeOsDeviceCount += Number(row.distinct_devices ?? 0);
    } else if (row.client_id === "gizlet-desktop") {
      activeDesktopUserIds.add(row.user_id);
      if (row.multi_day_retained) retainedDesktopUserIds.add(row.user_id);
      const distinctDev = Number(row.distinct_devices ?? 0);
      const winDev = Number(row.win_devices ?? 0);
      const macDev = Number(row.mac_devices ?? 0);
      activeDesktopSessions += distinctDev;
      activeDesktopWinSessions += winDev;
      activeDesktopMacSessions += macDev;
      const retDev = Math.max(Number(row.retained_devices ?? 0), row.multi_day_retained ? 1 : 0);
      retainedDesktopSessions += Math.min(distinctDev, retDev);
      retainedDesktopWinSessions += Math.min(winDev, Number(row.retained_win_devices ?? 0));
      retainedDesktopMacSessions += Math.min(macDev, Number(row.retained_mac_devices ?? 0));
      const normalizedIps = (row.ip_addresses ?? []).map((ip) => normalizeIpPrefix(ip)).filter(Boolean);
      if (normalizedIps.length === 0) activeDesktopUsersWithoutIp++;
      else for (const ip of normalizedIps) activeDesktopIpPrefixes.add(ip);
    }
  }

  const c = countsRes.rows[0];
  return {
    staffUserIds,
    staffIpPrefixes,
    deviceToUser,
    window: {
      activeOsUserIds,
      retainedOsUserIds,
      activeOsDeviceCount,
      activeDesktopUserIds,
      retainedDesktopUserIds,
      activeDesktopIpPrefixes,
      activeDesktopUsersWithoutIp,
      activeDesktopSessions,
      activeDesktopWinSessions,
      activeDesktopMacSessions,
      retainedDesktopSessions,
      retainedDesktopWinSessions,
      retainedDesktopMacSessions,
      activeAnySessionUsers: Math.max(activeAnyUserIds.size, Number(c?.active_or_engaged_users_window ?? 0)),
      newUsers: Number(c?.new_users ?? 0),
      engagedUsers: Number(c?.engaged_users_window ?? 0),
    },
    allTime: {
      registeredUsers: Number(c?.registered_users ?? 0),
      staffUsers: staffUserIds.size,
      linkedHandheldUsers: Number(c?.linked_handheld_users ?? 0),
      linkedHandheldDevices: Number(c?.linked_handheld_devices ?? 0),
      desktopSignedInUsers: Number(c?.desktop_signed_in_users ?? 0),
      cloudSaveUsers: Number(c?.cloud_save_users ?? 0),
      communityUsers: Number(c?.community_users ?? 0),
      creatorUsers: Number(c?.creator_users ?? 0),
      engagedOrCreatorUsers: Number(c?.engaged_or_creator_users ?? 0),
    },
  };
}

export interface FunnelsFilters {
  range: AnalyticsRange;
  site: string;
  excludeStaff: boolean;
}

export async function queryAnalyticsFunnels(
  env: Env,
  pool: Pool,
  opts: FunnelsFilters,
): Promise<AnalyticsFunnelsResponse> {
  const spec = rangeSpec(opts.range);
  const pg = await queryPgFunnelSnapshot(env, pool, spec.hours, opts.excludeStaff);

  if (!analyticsConfigured(env)) {
    return computeFunnelsModel({
      configured: false,
      emptyDataset: true,
      truncated: false,
      range: opts.range,
      site: opts.site,
      excludeStaff: opts.excludeStaff,
      categoryRows: [],
      realIps: 0,
      nonRealIps: 0,
      totalIps: 0,
      directDownloadIps: 0,
      intentRows: [],
      handheldDailyRows: [],
      desktopDailyRows: [],
      pg,
    });
  }

  const ds = analyticsDataset(env);
  const siteClause = opts.site !== "all" ? ` AND blob1 = ${sqlLiteral(opts.site)}` : "";
  const timeAndSite = `timestamp >= NOW() - ${spec.intervalSql}${siteClause}`;
  const realCatFilter =
    "(blob4 = 'browser' OR blob4 = 'gizlet_os' OR blob4 = 'gizlet_macos' OR blob4 = 'gizlet_windows')";
  const nonRealCatFilter =
    "(blob4 = 'ai_agent' OR blob4 = 'search_bot' OR blob4 = 'cli' OR blob4 = 'gizlet_script' OR blob4 = 'probe' OR blob4 = 'other')";

  const [
    catRes,
    totalIpsRes,
    realIpsRes,
    nonRealIpsRes,
    directDlIpsRes,
    osIntentIpsRes,
    desktopIntentIpsRes,
    intentRes,
    handheldRes,
    desktopRes,
  ] = await Promise.all([
      runAnalyticsSql<Record<string, unknown>>(
        env,
        `SELECT blob4 AS category,
                SUM(_sample_interval) AS requests,
                COUNT(DISTINCT blob9) AS unique_ips
           FROM ${ds}
          WHERE ${timeAndSite}
          GROUP BY category
          ORDER BY requests DESC
          LIMIT 30`,
      ),
      runAnalyticsSql<Record<string, unknown>>(
        env,
        `SELECT COUNT(DISTINCT blob9) AS total_ips
           FROM ${ds}
          WHERE ${timeAndSite} AND blob9 != ''`,
      ),
      runAnalyticsSql<Record<string, unknown>>(
        env,
        `SELECT COUNT(DISTINCT blob9) AS real_ips
           FROM ${ds}
          WHERE ${timeAndSite} AND ${realCatFilter} AND blob9 != ''`,
      ),
      runAnalyticsSql<Record<string, unknown>>(
        env,
        `SELECT COUNT(DISTINCT blob9) AS non_real_ips
           FROM ${ds}
          WHERE ${timeAndSite} AND ${nonRealCatFilter} AND blob9 != ''`,
      ),
      runAnalyticsSql<Record<string, unknown>>(
        env,
        `SELECT COUNT(DISTINCT blob9) AS direct_download_ips
           FROM ${ds}
          WHERE ${timeAndSite}
            AND ${realCatFilter}
            AND (blob2 = 'dl.os' OR blob2 = 'dl.macos' OR blob2 = 'dl.windows')
            AND blob9 != ''`,
      ),
      runAnalyticsSql<Record<string, unknown>>(
        env,
        `SELECT COUNT(DISTINCT blob9) AS os_intent_ips
           FROM ${ds}
          WHERE ${timeAndSite}
            AND ${realCatFilter}
            AND (blob2 = 'web.install' OR blob2 = 'dl.os')
            AND blob9 != ''`,
      ),
      runAnalyticsSql<Record<string, unknown>>(
        env,
        `SELECT COUNT(DISTINCT blob9) AS desktop_intent_ips
           FROM ${ds}
          WHERE ${timeAndSite}
            AND ${realCatFilter}
            AND (blob2 = 'dl.macos' OR blob2 = 'dl.windows')
            AND blob9 != ''`,
      ),
      runAnalyticsSql<Record<string, unknown>>(
        env,
        `SELECT blob2 AS route_group,
                COUNT(DISTINCT blob9) AS unique_ips,
                SUM(_sample_interval) AS requests
           FROM ${ds}
          WHERE ${timeAndSite}
            AND ${realCatFilter}
            AND (blob2 = 'web.install' OR blob2 = 'web.play' OR blob2 = 'web.explore' OR blob2 = 'web.gizlet'
                 OR blob2 = 'dl.os' OR blob2 = 'dl.macos' OR blob2 = 'dl.windows' OR blob2 = 'dl.gzl')
            AND blob9 != ''
          GROUP BY route_group
          LIMIT 20`,
      ),
      runAnalyticsSql<Record<string, unknown>>(
        env,
        `SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day,
                blob13 AS device_id,
                blob9 AS client_ip,
                blob10 AS country,
                blob7 AS device_model,
                SUM(_sample_interval) AS requests,
                SUM(if(blob2 = 'api.featured' OR blob2 = 'api.gizlets' OR blob2 = 'api.gizlet_detail' OR blob2 = 'api.gizlet_install' OR blob2 = 'api.updates' OR blob2 = 'dl.gzl', _sample_interval, 0)) AS store_requests,
                SUM(if(blob2 = 'api.gizlet_install' OR blob2 = 'dl.gzl', _sample_interval, 0)) AS install_requests,
                SUM(if(blob15 = 'bearer' OR blob15 = 'cookie' OR blob15 = 'api_key', _sample_interval, 0)) AS authed_requests
           FROM ${ds}
          WHERE ${timeAndSite} AND blob4 = 'gizlet_os'
          GROUP BY day, device_id, client_ip, country, device_model
          ORDER BY requests DESC
          LIMIT ${DETAIL_ROW_LIMIT}`,
      ),
      runAnalyticsSql<Record<string, unknown>>(
        env,
        `SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day,
                blob4 AS category,
                blob9 AS client_ip,
                blob10 AS country,
                blob7 AS arch,
                blob6 AS client_version,
                SUM(_sample_interval) AS requests,
                SUM(if(blob2 = 'dl.macos_meta' OR blob2 = 'dl.windows_meta' OR blob2 = 'api.featured' OR blob2 = 'api.gizlets' OR blob2 = 'api.updates' OR blob2 = 'api.os_latest' OR blob2 = 'api.account' OR blob2 = 'api.lan', _sample_interval, 0)) AS app_requests,
                SUM(if(blob15 = 'bearer' OR blob15 = 'cookie' OR blob15 = 'api_key', _sample_interval, 0)) AS authed_requests
           FROM ${ds}
          WHERE ${timeAndSite} AND (blob4 = 'gizlet_windows' OR blob4 = 'gizlet_macos') AND blob9 != ''
          GROUP BY day, category, client_ip, country, arch, client_version
          ORDER BY requests DESC
          LIMIT ${DETAIL_ROW_LIMIT}`,
      ),
    ]);

  const truncated = handheldRes.rows.length >= DETAIL_ROW_LIMIT || desktopRes.rows.length >= DETAIL_ROW_LIMIT;

  return computeFunnelsModel({
    configured: true,
    emptyDataset: catRes.emptyDataset,
    truncated,
    range: opts.range,
    site: opts.site,
    excludeStaff: opts.excludeStaff,
    categoryRows: catRes.rows.map((r) => ({
      category: str(r.category) || "other",
      requests: num(r.requests),
      unique_ips: num(r.unique_ips),
    })),
    totalIps: num(totalIpsRes.rows[0]?.total_ips),
    realIps: num(realIpsRes.rows[0]?.real_ips),
    nonRealIps: num(nonRealIpsRes.rows[0]?.non_real_ips),
    directDownloadIps: num(directDlIpsRes.rows[0]?.direct_download_ips),
    osIntentIps: num(osIntentIpsRes.rows[0]?.os_intent_ips),
    desktopIntentIps: num(desktopIntentIpsRes.rows[0]?.desktop_intent_ips),
    intentRows: intentRes.rows.map((r) => ({
      route_group: str(r.route_group),
      unique_ips: num(r.unique_ips),
      requests: num(r.requests),
    })),
    handheldDailyRows: handheldRes.rows.map((r) => ({
      day: str(r.day),
      device_id: str(r.device_id),
      client_ip: str(r.client_ip),
      country: str(r.country),
      device_model: str(r.device_model),
      requests: num(r.requests),
      store_requests: num(r.store_requests),
      install_requests: num(r.install_requests),
      authed_requests: num(r.authed_requests),
    })),
    desktopDailyRows: desktopRes.rows.map((r) => ({
      day: str(r.day),
      category: str(r.category),
      client_ip: str(r.client_ip),
      country: str(r.country),
      arch: str(r.arch),
      client_version: str(r.client_version),
      requests: num(r.requests),
      app_requests: num(r.app_requests),
      authed_requests: num(r.authed_requests),
    })),
    pg,
  });
}
