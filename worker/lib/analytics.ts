/**
 * Cloudflare Workers Analytics Engine SQL query client and parameter-validated query builders
 * for `gizlet_http_v1` (written by gizlet.io Worker).
 */
import type { Env } from "../env.ts";

export type AnalyticsRange = "24h" | "7d" | "30d" | "90d";

const VALID_RANGES: Record<AnalyticsRange, { intervalSql: string; bucketSql: string; hours: number }> = {
  "24h": { intervalSql: "INTERVAL '24' HOUR", bucketSql: "toStartOfInterval(timestamp, INTERVAL '1' HOUR)", hours: 24 },
  "7d": { intervalSql: "INTERVAL '7' DAY", bucketSql: "toStartOfInterval(timestamp, INTERVAL '1' DAY)", hours: 7 * 24 },
  "30d": { intervalSql: "INTERVAL '30' DAY", bucketSql: "toStartOfInterval(timestamp, INTERVAL '1' DAY)", hours: 30 * 24 },
  "90d": { intervalSql: "INTERVAL '90' DAY", bucketSql: "toStartOfInterval(timestamp, INTERVAL '1' DAY)", hours: 90 * 24 },
};

export function rangeSpec(range: AnalyticsRange): { intervalSql: string; bucketSql: string; hours: number } {
  return VALID_RANGES[range];
}

export const AGENT_CATEGORIES = [
  "gizlet_os",
  "gizlet_macos",
  "gizlet_windows",
  "gizlet_script",
  "browser",
  "ai_agent",
  "search_bot",
  "cli",
  "probe",
  "other",
] as const;

export type AgentCategory = (typeof AGENT_CATEGORIES)[number];

const DATASET_RE = /^[A-Za-z0-9_]{1,64}$/;
const SITE_RE = /^[a-z0-9.-]{1,100}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const IP_RE = /^[0-9a-fA-F:.]{2,64}$/;
const ROUTE_GROUP_RE = /^[a-z0-9_.]{1,48}$/;

export function parseRange(raw: string | undefined): AnalyticsRange {
  if (raw && raw in VALID_RANGES) return raw as AnalyticsRange;
  return "7d";
}

export function parseSiteFilter(raw: string | undefined): string {
  const s = (raw ?? "all").trim().toLowerCase();
  if (!s || s === "all") return "all";
  return SITE_RE.test(s) ? s : "all";
}

export function parseCountryFilter(raw: string | undefined): string | null {
  const s = (raw ?? "").trim().toUpperCase();
  return COUNTRY_RE.test(s) ? s : null;
}

export function parseIpFilter(raw: string | undefined): string | null {
  const s = (raw ?? "").trim();
  return IP_RE.test(s) ? s : null;
}

export function parseCategoryFilter(raw: string | undefined): AgentCategory | null {
  const s = (raw ?? "").trim().toLowerCase();
  return (AGENT_CATEGORIES as readonly string[]).includes(s) ? (s as AgentCategory) : null;
}

export function parseRouteGroupFilter(raw: string | undefined): string | null {
  const s = (raw ?? "").trim().toLowerCase();
  return ROUTE_GROUP_RE.test(s) ? s : null;
}

export function escapeSqlString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "''");
}

export function sqlLiteral(s: string): string {
  return `'${escapeSqlString(s)}'`;
}

export function analyticsDataset(env: Pick<Env, "ANALYTICS_DATASET">): string {
  const raw = (env.ANALYTICS_DATASET ?? "gizlet_http_v1").trim();
  if (!DATASET_RE.test(raw)) throw new Error(`Invalid analytics dataset name: ${raw}`);
  return raw;
}

export function analyticsConfigured(env: Pick<Env, "CF_ACCOUNT_ID" | "CF_ANALYTICS_TOKEN">): boolean {
  return Boolean(env.CF_ACCOUNT_ID?.trim() && env.CF_ANALYTICS_TOKEN?.trim());
}

function analyticsApiBase(env: Pick<Env, "CF_ANALYTICS_API" | "DEV_HOST_OVERRIDE">): string {
  if (env.DEV_HOST_OVERRIDE === "1" && env.CF_ANALYTICS_API?.trim()) {
    return env.CF_ANALYTICS_API.trim().replace(/\/+$/, "");
  }
  return "https://api.cloudflare.com";
}

export class AnalyticsQueryError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface SqlApiResponse<T> {
  data?: T[];
  rows?: number;
}

function isMissingDatasetError(status: number, text: string): boolean {
  if (status !== 400 && status !== 404) return false;
  return /doesn't exist|does not exist|unknown table|not found/i.test(text);
}

/** Run one read-only SQL query against Cloudflare Workers Analytics Engine. */
export async function runAnalyticsSql<T extends Record<string, unknown>>(
  env: Pick<Env, "CF_ACCOUNT_ID" | "CF_ANALYTICS_TOKEN" | "CF_ANALYTICS_API" | "DEV_HOST_OVERRIDE">,
  sql: string,
): Promise<{ rows: T[]; emptyDataset: boolean }> {
  const accountId = env.CF_ACCOUNT_ID?.trim();
  const token = env.CF_ANALYTICS_TOKEN?.trim();
  if (!accountId || !token) {
    throw new AnalyticsQueryError(503, "Cloudflare Analytics Engine credentials are not configured");
  }
  const url = `${analyticsApiBase(env)}/client/v4/accounts/${encodeURIComponent(accountId)}/analytics_engine/sql`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "text/plain; charset=utf-8",
    },
    body: sql,
  });
  const text = await res.text();
  if (!res.ok) {
    if (isMissingDatasetError(res.status, text)) {
      return { rows: [], emptyDataset: true };
    }
    throw new AnalyticsQueryError(res.status >= 500 ? 502 : res.status, `Analytics Engine query failed (${res.status}): ${text.slice(0, 240)}`);
  }
  let parsed: SqlApiResponse<T>;
  try {
    parsed = JSON.parse(text) as SqlApiResponse<T>;
  } catch {
    throw new AnalyticsQueryError(502, "Analytics Engine returned non-JSON response");
  }
  return { rows: Array.isArray(parsed.data) ? parsed.data : [], emptyDataset: false };
}

export interface CommonFilters {
  range: AnalyticsRange;
  site: string;
  includeProbes: boolean;
}

export function buildBaseWhere(opts: CommonFilters): string {
  const spec = VALID_RANGES[opts.range];
  const clauses: string[] = [`timestamp >= NOW() - ${spec.intervalSql}`];
  if (!opts.includeProbes) clauses.push("blob4 != 'probe'");
  if (opts.site !== "all") clauses.push(`blob1 = ${sqlLiteral(opts.site)}`);
  return clauses.join(" AND ");
}

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

export interface AnalyticsSummaryResult {
  configured: boolean;
  empty_dataset: boolean;
  range: AnalyticsRange;
  site: string;
  include_probes: boolean;
  totals: {
    requests: number;
    unique_ips: number;
    active_handhelds: number;
    desktop_windows: number;
    desktop_macos: number;
    ai_requests: number;
    error_requests: number;
    mirror_requests: number;
    avg_latency_ms: number;
  };
  sites: { site: string; requests: number; unique_ips: number }[];
  trend: { bucket: string; requests: number; unique_ips: number; active_handhelds: number; errors: number }[];
}

export async function queryAnalyticsSummary(env: Env, opts: CommonFilters): Promise<AnalyticsSummaryResult> {
  if (!analyticsConfigured(env)) {
    return {
      configured: false,
      empty_dataset: true,
      range: opts.range,
      site: opts.site,
      include_probes: opts.includeProbes,
      totals: {
        requests: 0,
        unique_ips: 0,
        active_handhelds: 0,
        desktop_windows: 0,
        desktop_macos: 0,
        ai_requests: 0,
        error_requests: 0,
        mirror_requests: 0,
        avg_latency_ms: 0,
      },
      sites: [],
      trend: [],
    };
  }
  const ds = analyticsDataset(env);
  const where = buildBaseWhere(opts);
  const bucketSql = VALID_RANGES[opts.range].bucketSql;

  const [totalsRes, handheldsRes, desktopRes, sitesRes, trendRes, trendHandheldsRes] = await Promise.all([
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT
         SUM(_sample_interval) AS requests,
         COUNT(DISTINCT blob9) AS unique_ips,
         SUM(if(blob4 = 'ai_agent', _sample_interval, 0)) AS ai_requests,
         SUM(if(double1 >= 400, _sample_interval, 0)) AS error_requests,
         SUM(if(blob1 != 'gizlet.io', _sample_interval, 0)) AS mirror_requests,
         SUM(double2 * _sample_interval) AS latency_weighted
       FROM ${ds}
       WHERE ${where}`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT COUNT(DISTINCT if(blob13 != '', blob13, blob9)) AS active_handhelds
       FROM ${ds}
       WHERE ${where} AND blob4 = 'gizlet_os'`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob4 AS category, COUNT(DISTINCT blob9) AS unique_ips
       FROM ${ds}
       WHERE ${where} AND (blob4 = 'gizlet_windows' OR blob4 = 'gizlet_macos') AND blob9 != ''
       GROUP BY category`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob1 AS site, SUM(_sample_interval) AS requests, COUNT(DISTINCT blob9) AS unique_ips
       FROM ${ds}
       WHERE ${where}
       GROUP BY site
       ORDER BY requests DESC
       LIMIT 20`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT
         ${bucketSql} AS bucket,
         SUM(_sample_interval) AS requests,
         COUNT(DISTINCT blob9) AS unique_ips,
         SUM(if(double1 >= 400, _sample_interval, 0)) AS errors
       FROM ${ds}
       WHERE ${where}
       GROUP BY bucket
       ORDER BY bucket ASC`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT
         ${bucketSql} AS bucket,
         COUNT(DISTINCT if(blob13 != '', blob13, blob9)) AS active_handhelds
       FROM ${ds}
       WHERE ${where} AND blob4 = 'gizlet_os'
       GROUP BY bucket
       ORDER BY bucket ASC`,
    ),
  ]);

  const emptyDataset = totalsRes.emptyDataset;
  const t = totalsRes.rows[0] ?? {};
  const requests = Math.round(num(t.requests));
  const latencyWeighted = num(t.latency_weighted);
  const desktopMap = new Map(desktopRes.rows.map((r) => [str(r.category), Math.round(num(r.unique_ips))]));
  const handheldByBucket = new Map(
    trendHandheldsRes.rows.map((r) => [str(r.bucket), Math.round(num(r.active_handhelds))]),
  );

  return {
    configured: true,
    empty_dataset: emptyDataset,
    range: opts.range,
    site: opts.site,
    include_probes: opts.includeProbes,
    totals: {
      requests,
      unique_ips: Math.round(num(t.unique_ips)),
      active_handhelds: Math.round(num(handheldsRes.rows[0]?.active_handhelds)),
      desktop_windows: desktopMap.get("gizlet_windows") ?? 0,
      desktop_macos: desktopMap.get("gizlet_macos") ?? 0,
      ai_requests: Math.round(num(t.ai_requests)),
      error_requests: Math.round(num(t.error_requests)),
      mirror_requests: Math.round(num(t.mirror_requests)),
      avg_latency_ms: requests > 0 ? Math.round(latencyWeighted / requests) : 0,
    },
    sites: sitesRes.rows.map((r) => ({
      site: str(r.site) || "unknown",
      requests: Math.round(num(r.requests)),
      unique_ips: Math.round(num(r.unique_ips)),
    })),
    trend: trendRes.rows.map((r) => {
      const bucket = str(r.bucket);
      return {
        bucket,
        requests: Math.round(num(r.requests)),
        unique_ips: Math.round(num(r.unique_ips)),
        active_handhelds: handheldByBucket.get(bucket) ?? 0,
        errors: Math.round(num(r.errors)),
      };
    }),
  };
}

/** Compact 7d HTTP summary for OverviewPage (fast, gracefully returns null if unconfigured). */
export async function queryOverviewHttpSummary(
  env: Env,
): Promise<{ configured: boolean; requests_7d: number; unique_ips_7d: number; active_handhelds_7d: number } | null> {
  if (!analyticsConfigured(env)) return { configured: false, requests_7d: 0, unique_ips_7d: 0, active_handhelds_7d: 0 };
  const ds = analyticsDataset(env);
  const where = "timestamp >= NOW() - INTERVAL '7' DAY AND blob4 != 'probe'";
  const [tot, hh] = await Promise.all([
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT SUM(_sample_interval) AS requests, COUNT(DISTINCT blob9) AS unique_ips FROM ${ds} WHERE ${where}`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT COUNT(DISTINCT if(blob13 != '', blob13, blob9)) AS active_handhelds FROM ${ds} WHERE ${where} AND blob4 = 'gizlet_os'`,
    ),
  ]);
  return {
    configured: true,
    requests_7d: Math.round(num(tot.rows[0]?.requests)),
    unique_ips_7d: Math.round(num(tot.rows[0]?.unique_ips)),
    active_handhelds_7d: Math.round(num(hh.rows[0]?.active_handhelds)),
  };
}

export async function queryAnalyticsAgents(env: Env, opts: CommonFilters) {
  if (!analyticsConfigured(env)) {
    return { configured: false, empty_dataset: true, categories: [], names: [], handheld_models: [], desktop_versions: [], top_user_agents: [] };
  }
  const ds = analyticsDataset(env);
  const where = buildBaseWhere(opts);

  const [catRes, nameRes, modelRes, desktopRes, uaRes] = await Promise.all([
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob4 AS category, SUM(_sample_interval) AS requests, COUNT(DISTINCT blob9) AS unique_ips
       FROM ${ds}
       WHERE ${where}
       GROUP BY category
       ORDER BY requests DESC
       LIMIT 20`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob4 AS category, blob5 AS name, SUM(_sample_interval) AS requests, COUNT(DISTINCT blob9) AS unique_ips
       FROM ${ds}
       WHERE ${where}
       GROUP BY category, name
       ORDER BY requests DESC
       LIMIT 40`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob7 AS device_model, blob6 AS client_version,
              COUNT(DISTINCT if(blob13 != '', blob13, blob9)) AS devices,
              SUM(_sample_interval) AS requests
       FROM ${ds}
       WHERE ${where} AND blob4 = 'gizlet_os'
       GROUP BY device_model, client_version
       ORDER BY devices DESC, requests DESC
       LIMIT 50`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob4 AS category, blob6 AS client_version, blob7 AS arch,
              COUNT(DISTINCT blob9) AS unique_ips, SUM(_sample_interval) AS requests
       FROM ${ds}
       WHERE ${where} AND (blob4 = 'gizlet_windows' OR blob4 = 'gizlet_macos')
       GROUP BY category, client_version, arch
       ORDER BY unique_ips DESC, requests DESC
       LIMIT 40`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob4 AS category, blob5 AS name, blob8 AS user_agent,
              SUM(_sample_interval) AS requests, COUNT(DISTINCT blob9) AS unique_ips
       FROM ${ds}
       WHERE ${where}
       GROUP BY category, name, user_agent
       ORDER BY requests DESC
       LIMIT 60`,
    ),
  ]);

  return {
    configured: true,
    empty_dataset: catRes.emptyDataset,
    categories: catRes.rows.map((r) => ({
      category: str(r.category) || "other",
      requests: Math.round(num(r.requests)),
      unique_ips: Math.round(num(r.unique_ips)),
    })),
    names: nameRes.rows.map((r) => ({
      category: str(r.category) || "other",
      name: str(r.name) || "unknown",
      requests: Math.round(num(r.requests)),
      unique_ips: Math.round(num(r.unique_ips)),
    })),
    handheld_models: modelRes.rows.map((r) => ({
      device_model: str(r.device_model) || "(legacy / unknown)",
      client_version: str(r.client_version) || "legacy",
      devices: Math.round(num(r.devices)),
      requests: Math.round(num(r.requests)),
    })),
    desktop_versions: desktopRes.rows.map((r) => ({
      category: str(r.category),
      client_version: str(r.client_version) || "unknown",
      arch: str(r.arch) || "unknown",
      unique_ips: Math.round(num(r.unique_ips)),
      requests: Math.round(num(r.requests)),
    })),
    top_user_agents: uaRes.rows.map((r) => ({
      category: str(r.category) || "other",
      name: str(r.name) || "unknown",
      user_agent: str(r.user_agent),
      requests: Math.round(num(r.requests)),
      unique_ips: Math.round(num(r.unique_ips)),
    })),
  };
}

export async function queryAnalyticsGeo(
  env: Env,
  opts: CommonFilters & { country: string | null; ip: string | null },
) {
  if (!analyticsConfigured(env)) {
    return { configured: false, empty_dataset: true, countries: [], regions: [], top_ips: [], ip_detail: null };
  }
  const ds = analyticsDataset(env);
  const where = buildBaseWhere(opts);
  const regionWhere = opts.country ? `${where} AND blob10 = ${sqlLiteral(opts.country)}` : where;
  const ipWhere = opts.country ? `${where} AND blob10 = ${sqlLiteral(opts.country)}` : where;

  const [countriesRes, regionsRes, topIpsRes, ipDetailRes] = await Promise.all([
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob10 AS country, SUM(_sample_interval) AS requests, COUNT(DISTINCT blob9) AS unique_ips
       FROM ${ds}
       WHERE ${where}
       GROUP BY country
       ORDER BY unique_ips DESC, requests DESC
       LIMIT 60`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob10 AS country, blob11 AS region, blob12 AS city,
              SUM(_sample_interval) AS requests, COUNT(DISTINCT blob9) AS unique_ips
       FROM ${ds}
       WHERE ${regionWhere}
       GROUP BY country, region, city
       ORDER BY unique_ips DESC, requests DESC
       LIMIT 80`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob9 AS client_ip, blob10 AS country, blob11 AS region, blob12 AS city,
              blob1 AS site, blob4 AS agent_category, blob5 AS agent_name,
              SUM(_sample_interval) AS requests,
              SUM(if(double1 >= 400, _sample_interval, 0)) AS errors
       FROM ${ds}
       WHERE ${ipWhere} AND blob9 != ''
       GROUP BY client_ip, country, region, city, site, agent_category, agent_name
       ORDER BY requests DESC
       LIMIT 100`,
    ),
    opts.ip
      ? runAnalyticsSql<Record<string, unknown>>(
          env,
          `SELECT blob1 AS site, blob2 AS route_group, blob3 AS method, blob4 AS agent_category,
                  blob8 AS user_agent, blob10 AS country, blob11 AS region, blob12 AS city,
                  blob14 AS target_key, double1 AS status_code,
                  SUM(_sample_interval) AS requests
           FROM ${ds}
           WHERE ${where} AND blob9 = ${sqlLiteral(opts.ip)}
           GROUP BY site, route_group, method, agent_category, user_agent, country, region, city, target_key, status_code
           ORDER BY requests DESC
           LIMIT 100`,
        )
      : Promise.resolve(null),
  ]);

  return {
    configured: true,
    empty_dataset: countriesRes.emptyDataset,
    countries: countriesRes.rows.map((r) => ({
      country: str(r.country) || "ZZ",
      requests: Math.round(num(r.requests)),
      unique_ips: Math.round(num(r.unique_ips)),
    })),
    regions: regionsRes.rows.map((r) => ({
      country: str(r.country) || "ZZ",
      region: str(r.region),
      city: str(r.city),
      requests: Math.round(num(r.requests)),
      unique_ips: Math.round(num(r.unique_ips)),
    })),
    top_ips: topIpsRes.rows.map((r) => ({
      client_ip: str(r.client_ip),
      country: str(r.country) || "ZZ",
      region: str(r.region),
      city: str(r.city),
      site: str(r.site),
      agent_category: str(r.agent_category),
      agent_name: str(r.agent_name),
      requests: Math.round(num(r.requests)),
      errors: Math.round(num(r.errors)),
    })),
    ip_detail: ipDetailRes
      ? ipDetailRes.rows.map((r) => ({
          site: str(r.site),
          route_group: str(r.route_group),
          method: str(r.method),
          agent_category: str(r.agent_category),
          user_agent: str(r.user_agent),
          country: str(r.country) || "ZZ",
          region: str(r.region),
          city: str(r.city),
          target_key: str(r.target_key),
          status_code: Math.round(num(r.status_code)),
          requests: Math.round(num(r.requests)),
        }))
      : null,
  };
}

export async function queryAnalyticsRoutes(
  env: Env,
  opts: CommonFilters & { category: AgentCategory | null; routeGroup: string | null },
) {
  if (!analyticsConfigured(env)) {
    return { configured: false, empty_dataset: true, routes: [], statuses: [], top_targets: [] };
  }
  const ds = analyticsDataset(env);
  let where = buildBaseWhere(opts);
  if (opts.category) where += ` AND blob4 = ${sqlLiteral(opts.category)}`;
  const targetWhere = opts.routeGroup ? `${where} AND blob2 = ${sqlLiteral(opts.routeGroup)}` : where;

  const [routesRes, statusesRes, targetsRes] = await Promise.all([
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob2 AS route_group,
              SUM(_sample_interval) AS requests,
              COUNT(DISTINCT blob9) AS unique_ips,
              SUM(if(double1 >= 400, _sample_interval, 0)) AS errors,
              SUM(double2 * _sample_interval) AS latency_weighted
       FROM ${ds}
       WHERE ${where}
       GROUP BY route_group
       ORDER BY requests DESC
       LIMIT 50`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT double1 AS status_code, SUM(_sample_interval) AS requests
       FROM ${ds}
       WHERE ${where}
       GROUP BY status_code
       ORDER BY requests DESC
       LIMIT 30`,
    ),
    runAnalyticsSql<Record<string, unknown>>(
      env,
      `SELECT blob2 AS route_group, blob14 AS target_key,
              SUM(_sample_interval) AS requests,
              COUNT(DISTINCT blob9) AS unique_ips
       FROM ${ds}
       WHERE ${targetWhere} AND blob14 != ''
       GROUP BY route_group, target_key
       ORDER BY requests DESC
       LIMIT 50`,
    ),
  ]);

  return {
    configured: true,
    empty_dataset: routesRes.emptyDataset,
    routes: routesRes.rows.map((r) => {
      const requests = Math.round(num(r.requests));
      return {
        route_group: str(r.route_group),
        requests,
        unique_ips: Math.round(num(r.unique_ips)),
        errors: Math.round(num(r.errors)),
        avg_latency_ms: requests > 0 ? Math.round(num(r.latency_weighted) / requests) : 0,
      };
    }),
    statuses: statusesRes.rows.map((r) => ({
      status_code: Math.round(num(r.status_code)),
      requests: Math.round(num(r.requests)),
    })),
    top_targets: targetsRes.rows.map((r) => ({
      route_group: str(r.route_group),
      target_key: str(r.target_key),
      requests: Math.round(num(r.requests)),
      unique_ips: Math.round(num(r.unique_ips)),
    })),
  };
}
