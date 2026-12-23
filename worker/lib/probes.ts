export const MONITORED_PROBE_HOSTS = ["gizlet.io", "gizlet.cc", "gizlet.cc#ip"] as const;
export type MonitoredProbeHost = (typeof MONITORED_PROBE_HOSTS)[number];

export const KNOWN_PROBE_REGIONS = [
  "cn-bj",
  "cn-sh",
  "cn-gz",
  "cn-cd",
  "cn-wh",
  "cn-fz",
  "jp",
  "us",
] as const;

export type ProbeStatus = "ok" | "partial" | "down" | "empty";
export type ServerBucketVerdict = "ok" | "partial" | "down";
export type RegionReachabilityStatus = "ok" | "degraded" | "blocked";

export interface RawProbeRow {
  bucket: number;
  host: string;
  country: string;
  region?: string | null;
  city: string;
  http_status: number | null;
  latency_ms: number | null;
}

export interface ProbeHostHour {
  hour: string;
  status: ProbeStatus;
  latency_ms: number | null;
  blocked_regions: string[];
  degraded_regions: string[];
}

export interface ProbeRegionSummary {
  region: string;
  country: string;
  ok: number;
  total: number;
  reachability_pct: number;
  status: RegionReachabilityStatus;
  avg_latency_ms: number | null;
}

export interface ProbeHostSummary {
  host: string;
  uptime_pct: number | null;
  avg_latency_ms: number | null;
  hours: ProbeHostHour[];
  regions: ProbeRegionSummary[];
}

export interface RegionalProbeSeries {
  host: string;
  country: string;
  region: string;
  uptime_pct: number | null;
  avg_latency_ms: number | null;
  hours: { hour: string; status: ProbeStatus; latency_ms: number | null }[];
}

const REGION_ORDER = new Map<string, number>(KNOWN_PROBE_REGIONS.map((id, index) => [id, index]));

const LEGACY_CN_CITY_TO_REGION: Record<string, string> = {
  beijing: "cn-bj",
  shanghai: "cn-sh",
  guangzhou: "cn-gz",
  chengdu: "cn-cd",
  wuhan: "cn-wh",
  fuzhou: "cn-fz",
};

const REGION_DEGRADED_THRESHOLD_PCT = 95;

function compareRegionIds(a: string, b: string): number {
  const ia = REGION_ORDER.get(a);
  const ib = REGION_ORDER.get(b);
  if (ia !== undefined && ib !== undefined) return ia - ib;
  if (ia !== undefined) return -1;
  if (ib !== undefined) return 1;
  return a.localeCompare(b);
}

export function normalizeProbeRegion(row: Pick<RawProbeRow, "region" | "country" | "city">): string {
  const explicit = row.region?.trim().toLowerCase();
  if (explicit) return explicit;
  const country = row.country.trim().toUpperCase();
  if (country === "JP") return "jp";
  if (country === "US") return "us";
  if (country === "CN") {
    const mapped = LEGACY_CN_CITY_TO_REGION[row.city.trim().toLowerCase()];
    if (mapped) return mapped;
    return "cn";
  }
  return country.toLowerCase() || "unknown";
}

function countryForRegion(region: string, fallbackCountry: string): string {
  if (region === "jp") return "JP";
  if (region === "us") return "US";
  if (region === "cn" || region.startsWith("cn-")) return "CN";
  return fallbackCountry.trim().toUpperCase() || "UNKNOWN";
}

/**
 * Evaluate whether the origin/edge service itself is healthy in a single probe bucket.
 *
 * Regional mainland China network blocks / timeouts (`http_status === null` with `country === 'CN'`)
 * do NOT mark the server as down or partial when the server answers `200 OK` with zero HTTP errors.
 * Conversely, authenticated TLS non-200 HTTP responses (e.g. 503/502/301) or failures across
 * unblocked baseline probes (`JP`/`US`) with zero `200` responses reflect actual server health issues.
 */
export function evaluateBucketServerHealth(rows: readonly RawProbeRow[]): ServerBucketVerdict | null {
  if (rows.length === 0) return null;

  let ok = 0;
  let httpErr = 0;
  let baselineTotal = 0;
  let baselineOk = 0;

  for (const row of rows) {
    const isBaseline = row.country.trim().toUpperCase() !== "CN";
    if (isBaseline) baselineTotal++;
    if (row.http_status === 200) {
      ok++;
      if (isBaseline) baselineOk++;
    } else if (row.http_status !== null) {
      httpErr++;
    }
  }

  // Only CN network timeouts/resets with no overseas baseline and no HTTP response from our server:
  // inconclusive for server liveness (e.g., Globalping only recorded an isolated CN probe).
  if (ok === 0 && httpErr === 0 && baselineTotal === 0) {
    return null;
  }

  // Zero 200s across the bucket while either the server returned non-200 HTTP errors
  // or overseas baseline probes also failed to connect => server is down.
  if (ok === 0) {
    return "down";
  }

  // Server returned non-200 HTTP errors to some probes in the same bucket,
  // or every overseas baseline probe failed while only CN succeeded => server degraded.
  if (httpErr > 0 || (baselineTotal > 0 && baselineOk === 0)) {
    return "partial";
  }

  // Server answered 200 OK with zero HTTP errors (and baseline succeeded whenever sampled).
  return "ok";
}

/**
 * Query raw status_probes rows for the last 24h window across monitored hosts.
 * Falls back cleanly if a local test D1 schema predates the `region` column.
 */
export async function queryStatusProbes(db: D1Database, sinceBucket: number): Promise<RawProbeRow[]> {
  const placeholders = MONITORED_PROBE_HOSTS.map(() => "?").join(", ");
  try {
    const res = await db
      .prepare(
        `SELECT bucket, host, country, region, city, http_status, latency_ms
           FROM status_probes
          WHERE bucket >= ?
            AND host IN (${placeholders})
          ORDER BY bucket ASC`,
      )
      .bind(sinceBucket, ...MONITORED_PROBE_HOSTS)
      .all<RawProbeRow>();
    return res.results;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes("no such column") || !msg.toLowerCase().includes("region")) {
      return [];
    }
    try {
      const res = await db
        .prepare(
          `SELECT bucket, host, country, '' AS region, city, http_status, latency_ms
             FROM status_probes
            WHERE bucket >= ?
              AND host IN (${placeholders})
            ORDER BY bucket ASC`,
        )
        .bind(sinceBucket, ...MONITORED_PROBE_HOSTS)
        .all<RawProbeRow>();
      return res.results;
    } catch {
      return [];
    }
  }
}

/**
 * Summarize 24h server health and separate regional reachability tags for each monitored host.
 */
export function summarizeHostProbes(
  rows: readonly RawProbeRow[],
  probeSince: number,
  hosts: readonly string[] = MONITORED_PROBE_HOSTS,
): ProbeHostSummary[] {
  const windowEnd = probeSince + 24 * 3600;
  const rowsByHost = new Map<string, RawProbeRow[]>();
  for (const row of rows) {
    if (row.bucket < probeSince || row.bucket >= windowEnd) continue;
    const list = rowsByHost.get(row.host);
    if (list) list.push(row);
    else rowsByHost.set(row.host, [row]);
  }

  return hosts.map((host) => {
    const hostRows = rowsByHost.get(host) ?? [];
    const byBucket = new Map<number, RawProbeRow[]>();
    for (const row of hostRows) {
      const list = byBucket.get(row.bucket);
      if (list) list.push(row);
      else byBucket.set(row.bucket, [row]);
    }

    const bucketVerdicts = new Map<number, ServerBucketVerdict | null>();
    let hostHasAnyUpBucket = false;
    for (const [bucket, bRows] of byBucket) {
      const verdict = evaluateBucketServerHealth(bRows);
      bucketVerdicts.set(bucket, verdict);
      if (verdict === "ok") hostHasAnyUpBucket = true;
    }

    // Group buckets by hour index [0..23]
    const bucketsByHour = Array.from({ length: 24 }, () => [] as number[]);
    for (const bucket of byBucket.keys()) {
      const idx = Math.floor((bucket - probeSince) / 3600);
      if (idx >= 0 && idx < 24) bucketsByHour[idx]!.push(bucket);
    }

    let totalVerdictBuckets = 0;
    let okVerdictBuckets = 0;
    let totalLatSum = 0;
    let totalLatCount = 0;

    // 24h regional reachability accumulated over non-server-outage buckets
    const regionTotals = new Map<
      string,
      { country: string; ok: number; total: number; latSum: number; latCount: number }
    >();

    const hours: ProbeHostHour[] = Array.from({ length: 24 }, (_, idx) => {
      const hourSec = probeSince + idx * 3600;
      const hourIso = new Date(hourSec * 1000).toISOString();
      const hourBuckets = bucketsByHour[idx]!;

      let hrOk = 0;
      let hrPartial = 0;
      let hrDown = 0;
      let hrLatSum = 0;
      let hrLatCount = 0;
      const hrRegionStats = new Map<string, { ok: number; total: number }>();

      for (const bucket of hourBuckets) {
        const bRows = byBucket.get(bucket)!;
        const verdict = bucketVerdicts.get(bucket) ?? null;

        if (verdict !== null) {
          totalVerdictBuckets++;
          if (verdict === "ok") {
            hrOk++;
            okVerdictBuckets++;
          } else if (verdict === "partial") {
            hrPartial++;
          } else {
            hrDown++;
          }
        }

        // Accumulate latency from successful 200 responses only
        for (const r of bRows) {
          if (r.http_status === 200 && typeof r.latency_ms === "number" && Number.isFinite(r.latency_ms)) {
            hrLatSum += r.latency_ms;
            hrLatCount++;
            totalLatSum += r.latency_ms;
            totalLatCount++;
          }
        }

        // Regional reachability only counts buckets where the server itself wasn't failing
        const includeForReachability = verdict === "ok" || (verdict === null && hostHasAnyUpBucket);
        if (includeForReachability) {
          for (const r of bRows) {
            const regionId = normalizeProbeRegion(r);
            const isOk = r.http_status === 200;

            const hrStat = hrRegionStats.get(regionId) ?? { ok: 0, total: 0 };
            hrStat.total++;
            if (isOk) hrStat.ok++;
            hrRegionStats.set(regionId, hrStat);

            const regStat = regionTotals.get(regionId) ?? {
              country: countryForRegion(regionId, r.country),
              ok: 0,
              total: 0,
              latSum: 0,
              latCount: 0,
            };
            regStat.total++;
            if (isOk) {
              regStat.ok++;
              if (typeof r.latency_ms === "number" && Number.isFinite(r.latency_ms)) {
                regStat.latSum += r.latency_ms;
                regStat.latCount++;
              }
            }
            regionTotals.set(regionId, regStat);
          }
        }
      }

      const hrVerdicts = hrOk + hrPartial + hrDown;
      const status: ProbeStatus =
        hrVerdicts === 0
          ? "empty"
          : hrOk === hrVerdicts
            ? "ok"
            : hrDown === hrVerdicts
              ? "down"
              : "partial";

      const blockedRegions: string[] = [];
      const degradedRegions: string[] = [];
      for (const [regionId, stat] of hrRegionStats) {
        if (stat.ok === 0) blockedRegions.push(regionId);
        else if (stat.ok < stat.total) degradedRegions.push(regionId);
      }
      blockedRegions.sort(compareRegionIds);
      degradedRegions.sort(compareRegionIds);

      return {
        hour: hourIso,
        status,
        latency_ms: hrLatCount > 0 ? Math.round(hrLatSum / hrLatCount) : null,
        blocked_regions: blockedRegions,
        degraded_regions: degradedRegions,
      };
    });

    const regions: ProbeRegionSummary[] = [...regionTotals.entries()]
      .sort(([a], [b]) => compareRegionIds(a, b))
      .map(([region, stat]) => {
        const pct = Math.round((stat.ok / stat.total) * 1000) / 10;
        const status: RegionReachabilityStatus =
          stat.ok === 0 ? "blocked" : pct < REGION_DEGRADED_THRESHOLD_PCT ? "degraded" : "ok";
        return {
          region,
          country: stat.country,
          ok: stat.ok,
          total: stat.total,
          reachability_pct: pct,
          status,
          avg_latency_ms: stat.latCount > 0 ? Math.round(stat.latSum / stat.latCount) : null,
        };
      });

    return {
      host,
      uptime_pct:
        totalVerdictBuckets > 0 ? Math.round((okVerdictBuckets / totalVerdictBuckets) * 1000) / 10 : null,
      avg_latency_ms: totalLatCount > 0 ? Math.round(totalLatSum / totalLatCount) : null,
      hours,
      regions,
    };
  });
}

/**
 * Summarize 24h per-(host, region) reachability series for the Ops Health view.
 */
export function summarizeRegionalProbes(
  rows: readonly RawProbeRow[],
  probeSince: number,
  hosts: readonly string[] = MONITORED_PROBE_HOSTS,
): RegionalProbeSeries[] {
  const windowEnd = probeSince + 24 * 3600;
  const byHostRegion = new Map<string, Map<string, { country: string; rows: RawProbeRow[] }>>();

  for (const row of rows) {
    if (row.bucket < probeSince || row.bucket >= windowEnd) continue;
    const region = normalizeProbeRegion(row);
    let hostMap = byHostRegion.get(row.host);
    if (!hostMap) {
      hostMap = new Map();
      byHostRegion.set(row.host, hostMap);
    }
    const existing = hostMap.get(region);
    if (existing) {
      existing.rows.push(row);
    } else {
      hostMap.set(region, { country: countryForRegion(region, row.country), rows: [row] });
    }
  }

  const series: RegionalProbeSeries[] = [];
  for (const host of hosts) {
    const hostMap = byHostRegion.get(host);
    if (!hostMap || hostMap.size === 0) continue;

    const regionIds = [...hostMap.keys()].sort(compareRegionIds);
    for (const region of regionIds) {
      const entry = hostMap.get(region)!;
      const byHour = Array.from({ length: 24 }, () => ({ ok: 0, total: 0, latSum: 0, latCount: 0 }));

      let total = 0;
      let ok = 0;
      let latSum = 0;
      let latCount = 0;

      for (const r of entry.rows) {
        const idx = Math.floor((r.bucket - probeSince) / 3600);
        if (idx < 0 || idx >= 24) continue;
        const h = byHour[idx]!;
        h.total++;
        total++;
        if (r.http_status === 200) {
          h.ok++;
          ok++;
          if (typeof r.latency_ms === "number" && Number.isFinite(r.latency_ms)) {
            h.latSum += r.latency_ms;
            h.latCount++;
            latSum += r.latency_ms;
            latCount++;
          }
        }
      }

      const hours = byHour.map((h, idx) => {
        const hourIso = new Date((probeSince + idx * 3600) * 1000).toISOString();
        if (h.total === 0) return { hour: hourIso, status: "empty" as const, latency_ms: null };
        const status: ProbeStatus = h.ok === h.total ? "ok" : h.ok > 0 ? "partial" : "down";
        return {
          hour: hourIso,
          status,
          latency_ms: h.latCount > 0 ? Math.round(h.latSum / h.latCount) : null,
        };
      });

      series.push({
        host,
        country: entry.country,
        region,
        uptime_pct: total > 0 ? Math.round((ok / total) * 1000) / 10 : null,
        avg_latency_ms: latCount > 0 ? Math.round(latSum / latCount) : null,
        hours,
      });
    }
  }

  return series;
}
