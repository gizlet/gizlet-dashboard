export interface ProbeHostHourDto {
  hour: string;
  status: "ok" | "partial" | "down" | "empty";
  latency_ms: number | null;
  blocked_regions?: string[];
  degraded_regions?: string[];
}

export interface ProbeRegionSummaryDto {
  region: string;
  country: string;
  ok: number;
  total: number;
  reachability_pct: number;
  status: "ok" | "degraded" | "blocked";
  avg_latency_ms: number | null;
}

export interface ProbeHostSummaryDto {
  host: string;
  uptime_pct: number | null;
  avg_latency_ms: number | null;
  hours: ProbeHostHourDto[];
  regions?: ProbeRegionSummaryDto[];
}

export interface RegionalProbeSeriesDto {
  host: string;
  country: string;
  region?: string;
  uptime_pct: number | null;
  avg_latency_ms: number | null;
  hours: { hour: string; status: "ok" | "partial" | "down" | "empty"; latency_ms: number | null }[];
}

export function formatProbeHostLabel(host: string, compact = false): string {
  if (host === "gizlet.cc#ip") {
    return compact ? "gizlet.cc (IP)" : "gizlet.cc (IP HTTPS)";
  }
  return host;
}
