import * as React from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw, Search, X } from "lucide-react";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { apiFetch } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { AnalyticsFunnelsTab } from "@/components/AnalyticsFunnelsTab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, NativeSelect } from "@/components/ui/input";
import { Switch, Table, Tabs, TabsContent, TabsList, TabsTrigger, Td, Th } from "@/components/ui/primitives";

type AnalyticsRange = "24h" | "7d" | "30d" | "90d";

interface SummaryResponse {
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

interface AgentsResponse {
  configured: boolean;
  empty_dataset: boolean;
  categories: { category: string; requests: number; unique_ips: number }[];
  names: { category: string; name: string; requests: number; unique_ips: number }[];
  handheld_models: { device_model: string; client_version: string; devices: number; requests: number }[];
  desktop_versions: { category: string; client_version: string; arch: string; unique_ips: number; requests: number }[];
  top_user_agents: { category: string; name: string; user_agent: string; requests: number; unique_ips: number }[];
}

interface GeoResponse {
  configured: boolean;
  empty_dataset: boolean;
  countries: { country: string; requests: number; unique_ips: number }[];
  regions: { country: string; region: string; city: string; requests: number; unique_ips: number }[];
  top_ips: {
    client_ip: string;
    country: string;
    region: string;
    city: string;
    site: string;
    agent_category: string;
    agent_name: string;
    requests: number;
    errors: number;
  }[];
  ip_detail:
    | {
        site: string;
        route_group: string;
        method: string;
        agent_category: string;
        user_agent: string;
        country: string;
        region: string;
        city: string;
        target_key: string;
        status_code: number;
        requests: number;
      }[]
    | null;
}

interface RoutesResponse {
  configured: boolean;
  empty_dataset: boolean;
  routes: { route_group: string; requests: number; unique_ips: number; errors: number; avg_latency_ms: number }[];
  statuses: { status_code: number; requests: number }[];
  top_targets: { route_group: string; target_key: string; requests: number; unique_ips: number }[];
}

const CAT_COLORS: Record<string, string> = {
  gizlet_os: "bg-blue-600",
  gizlet_windows: "bg-sky-500",
  gizlet_macos: "bg-indigo-500",
  gizlet_script: "bg-amber-500",
  browser: "bg-emerald-500",
  ai_agent: "bg-violet-600",
  search_bot: "bg-orange-500",
  cli: "bg-slate-500",
  probe: "bg-zinc-400",
  other: "bg-neutral-400",
};

const CAT_BADGE: Record<string, "default" | "info" | "success" | "warning" | "violet" | "destructive"> = {
  gizlet_os: "info",
  gizlet_windows: "info",
  gizlet_macos: "info",
  gizlet_script: "warning",
  browser: "success",
  ai_agent: "violet",
  search_bot: "warning",
  cli: "default",
  probe: "default",
  other: "default",
};

function pct(part: number, total: number): string {
  if (total <= 0) return "0.0";
  return ((part / total) * 100).toFixed(1);
}

function formatBucket(bucket: string, range: AnalyticsRange): string {
  if (range === "24h") return bucket.slice(11, 16);
  return bucket.slice(5, 10);
}

type AnalyticsTab = "funnels" | "activity" | "agents" | "geo" | "routes";
const VALID_TABS = new Set<AnalyticsTab>(["funnels", "activity", "agents", "geo", "routes"]);

export function AnalyticsPage() {
  const { t, tEnum } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const [range, setRange] = React.useState<AnalyticsRange>("7d");
  const [site, setSite] = React.useState<string>("all");
  const [includeProbes, setIncludeProbes] = React.useState(false);
  const [refreshTick, setRefreshTick] = React.useState(0);

  const rawTab = searchParams.get("tab") as AnalyticsTab | null;
  const tab: AnalyticsTab = rawTab && VALID_TABS.has(rawTab) ? rawTab : "funnels";
  const setTab = (next: AnalyticsTab) => {
    setSearchParams(
      (prev) => {
        const copy = new URLSearchParams(prev);
        if (next === "funnels") copy.delete("tab");
        else copy.set("tab", next);
        return copy;
      },
      { replace: true },
    );
  };

  // Sub-filters
  const [countryFilter, setCountryFilter] = React.useState<string>("");
  const [ipDraft, setIpDraft] = React.useState<string>("");
  const [ipInspect, setIpInspect] = React.useState<string>("");
  const [routeCategory, setRouteCategory] = React.useState<string>("");
  const [routeGroupFilter, setRouteGroupFilter] = React.useState<string>("");

  const baseQuery = `range=${range}&site=${encodeURIComponent(site)}&include_probes=${includeProbes ? "1" : "0"}`;

  const summaryQuery = useQuery({
    queryKey: ["analytics-summary", range, site, includeProbes],
    queryFn: () => apiFetch<SummaryResponse>(`/api/v1/analytics/summary?${baseQuery}`),
  });

  const agentsQuery = useQuery({
    queryKey: ["analytics-agents", range, site, includeProbes],
    queryFn: () => apiFetch<AgentsResponse>(`/api/v1/analytics/agents?${baseQuery}`),
    enabled: tab === "agents",
  });

  const geoQuery = useQuery({
    queryKey: ["analytics-geo", range, site, includeProbes, countryFilter, ipInspect],
    queryFn: () => {
      const extra = [
        countryFilter ? `&country=${encodeURIComponent(countryFilter)}` : "",
        ipInspect ? `&ip=${encodeURIComponent(ipInspect)}` : "",
      ].join("");
      return apiFetch<GeoResponse>(`/api/v1/analytics/geo?${baseQuery}${extra}`);
    },
    enabled: tab === "geo",
  });

  const routesQuery = useQuery({
    queryKey: ["analytics-routes", range, site, includeProbes, routeCategory, routeGroupFilter],
    queryFn: () => {
      const extra = [
        routeCategory ? `&category=${encodeURIComponent(routeCategory)}` : "",
        routeGroupFilter ? `&route_group=${encodeURIComponent(routeGroupFilter)}` : "",
      ].join("");
      return apiFetch<RoutesResponse>(`/api/v1/analytics/routes?${baseQuery}${extra}`);
    },
    enabled: tab === "routes",
  });

  const summary = summaryQuery.data;
  const totals = summary?.totals;
  const desktopTotal = (totals?.desktop_windows ?? 0) + (totals?.desktop_macos ?? 0);

  const refetchActive = () => {
    void summaryQuery.refetch();
    if (tab === "funnels") setRefreshTick((n) => n + 1);
    if (tab === "agents") void agentsQuery.refetch();
    if (tab === "geo") void geoQuery.refetch();
    if (tab === "routes") void routesQuery.refetch();
  };

  const siteOptions = React.useMemo(() => {
    const known = new Set(["gizlet.io", "gizlet.cc"]);
    for (const s of summary?.sites ?? []) {
      if (s.site && s.site !== "unknown") known.add(s.site);
    }
    return [...known];
  }, [summary?.sites]);

  const totalCategoryReqs = React.useMemo(
    () => (agentsQuery.data?.categories ?? []).reduce((acc, c) => acc + c.requests, 0),
    [agentsQuery.data?.categories],
  );

  return (
    <div className="flex flex-col gap-6">
      {/* Header & Global Controls */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1 className="text-lg font-bold leading-snug tracking-tight">{t("analytics.title")}</h1>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("analytics.subtitle")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            aria-label={t("analytics.col.site")}
            value={site}
            onChange={(e) => setSite(e.target.value)}
            className="w-36"
          >
            <option value="all">{t("analytics.site.all")}</option>
            {siteOptions.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </NativeSelect>

          <div className="inline-flex shrink-0 rounded-md border border-border bg-muted p-0.5">
            {(["24h", "7d", "30d", "90d"] as const).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setRange(r)}
                className={`h-7 cursor-pointer whitespace-nowrap rounded-sm px-2.5 text-xs font-medium transition-colors ${
                  range === r ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t(`analytics.range.${r}`)}
              </button>
            ))}
          </div>

          <label className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-md border border-border bg-card px-2.5 text-xs text-muted-foreground">
            <Switch checked={includeProbes} onCheckedChange={setIncludeProbes} />
            <span>{t("analytics.includeProbes")}</span>
          </label>

          <Button variant="outline" size="sm" onClick={refetchActive} disabled={summaryQuery.isFetching}>
            <RefreshCw className={`h-3.5 w-3.5 ${summaryQuery.isFetching ? "animate-spin" : ""}`} />
            {t("analytics.refresh")}
          </Button>
        </div>
      </div>

      {/* Config / Error Banners */}
      {summaryQuery.isError && (
        <Card className="border-destructive/40 bg-destructive/5">
          <CardContent className="p-4 text-xs text-destructive">
            {t("analytics.loadError", {
              message: summaryQuery.error instanceof Error ? summaryQuery.error.message : "unknown error",
            })}
          </CardContent>
        </Card>
      )}

      {summary && !summary.configured && (
        <Card className="border-amber-500/40 bg-amber-500/5">
          <CardContent className="p-4 text-xs text-amber-700 dark:text-amber-300">
            {t("analytics.notConfigured")}
          </CardContent>
        </Card>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="truncate">{t("analytics.kpi.handhelds")}</span>
              <Badge variant="success" className="shrink-0">
                {t("analytics.kpi.handheldsBadge")}
              </Badge>
            </div>
            <div className="tnum mt-2 text-2xl font-bold tracking-tight">
              {(totals?.active_handhelds ?? 0).toLocaleString()}
            </div>
            <div className="mt-1.5 text-[11px] text-muted-foreground">{t("analytics.kpi.handheldsSub")}</div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="truncate">{t("analytics.kpi.desktop")}</span>
              <Badge variant="info" className="shrink-0">
                Mac + Win
              </Badge>
            </div>
            <div className="tnum mt-2 text-2xl font-bold tracking-tight">{desktopTotal.toLocaleString()}</div>
            <div className="mt-1.5 text-[11px] text-muted-foreground">
              {t("analytics.kpi.desktopSub", {
                win: (totals?.desktop_windows ?? 0).toLocaleString(),
                mac: (totals?.desktop_macos ?? 0).toLocaleString(),
              })}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="truncate">{t("analytics.kpi.uniqueIps")}</span>
              <Badge className="shrink-0 font-mono">UV</Badge>
            </div>
            <div className="tnum mt-2 text-2xl font-bold tracking-tight">
              {(totals?.unique_ips ?? 0).toLocaleString()}
            </div>
            <div className="mt-1.5 text-[11px] text-muted-foreground">
              {t("analytics.kpi.mirrorShare", { pct: pct(totals?.mirror_requests ?? 0, totals?.requests ?? 0) })}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="truncate">{t("analytics.kpi.requests")}</span>
              <Badge variant="violet" className="shrink-0">
                {t("analytics.kpi.aiShare", { pct: pct(totals?.ai_requests ?? 0, totals?.requests ?? 0) })}
              </Badge>
            </div>
            <div className="tnum mt-2 text-2xl font-bold tracking-tight">
              {(totals?.requests ?? 0).toLocaleString()}
            </div>
            <div className="mt-1.5 text-[11px] text-muted-foreground">
              {t("analytics.kpi.requestsSub", {
                errPct: pct(totals?.error_requests ?? 0, totals?.requests ?? 0),
                ms: totals?.avg_latency_ms ?? 0,
              })}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Main Analytics Tabs */}
      <Tabs value={tab} onValueChange={(v) => setTab(v as AnalyticsTab)} className="flex flex-col gap-4">
        <TabsList className="w-fit flex-wrap">
          <TabsTrigger value="funnels">{t("analytics.tab.funnels")}</TabsTrigger>
          <TabsTrigger value="activity">{t("analytics.tab.activity")}</TabsTrigger>
          <TabsTrigger value="agents">{t("analytics.tab.agents")}</TabsTrigger>
          <TabsTrigger value="geo">{t("analytics.tab.geo")}</TabsTrigger>
          <TabsTrigger value="routes">{t("analytics.tab.routes")}</TabsTrigger>
        </TabsList>

        {/* Tab 0: Install & User Funnels */}
        <TabsContent value="funnels" className="flex flex-col gap-4">
          <AnalyticsFunnelsTab range={range} site={site} refreshSignal={refreshTick} />
        </TabsContent>

        {/* Tab 1: Activity & Sites */}
        <TabsContent value="activity" className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
            <Card className="xl:col-span-2">
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("analytics.trend.title")}</CardTitle>
                  <CardDescription>{t("analytics.trend.desc")}</CardDescription>
                </div>
                <Badge className="shrink-0 font-mono">gizlet_http_v1</Badge>
              </CardHeader>
              <CardContent className="h-72 pt-4">
                {summaryQuery.isLoading ? (
                  <div className="grid h-full place-items-center text-xs text-muted-foreground">
                    {t("common.loading")}
                  </div>
                ) : (summary?.trend ?? []).length === 0 ? (
                  <div className="grid h-full place-items-center text-xs text-muted-foreground">
                    {t("analytics.emptyDataset")}
                  </div>
                ) : (
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={summary?.trend ?? []} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                      <defs>
                        <linearGradient id="reqGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#2563eb" stopOpacity={0.22} />
                          <stop offset="95%" stopColor="#2563eb" stopOpacity={0.01} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                      <XAxis
                        dataKey="bucket"
                        tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                        tickFormatter={(v: string) => formatBucket(v, range)}
                      />
                      <YAxis width={44} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} allowDecimals={false} />
                      <Tooltip
                        contentStyle={{
                          backgroundColor: "var(--popover)",
                          border: "1px solid var(--border)",
                          borderRadius: "6px",
                          fontSize: "11px",
                        }}
                      />
                      <Area
                        type="monotone"
                        dataKey="requests"
                        name={t("analytics.trend.requests")}
                        stroke="#2563eb"
                        fill="url(#reqGrad)"
                        strokeWidth={1.8}
                      />
                      <Area
                        type="monotone"
                        dataKey="unique_ips"
                        name={t("analytics.trend.uniqueIps")}
                        stroke="#0d9488"
                        fillOpacity={0}
                        strokeWidth={1.7}
                      />
                      <Area
                        type="monotone"
                        dataKey="active_handhelds"
                        name={t("analytics.trend.handhelds")}
                        stroke="#7c3aed"
                        fillOpacity={0}
                        strokeWidth={1.7}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("analytics.sites.title")}</CardTitle>
                  <CardDescription>{t("analytics.sites.desc")}</CardDescription>
                </div>
              </CardHeader>
              <CardContent className="p-0">
                {(summary?.sites ?? []).length === 0 ? (
                  <div className="px-4 py-8 text-center text-xs text-muted-foreground">
                    {t("analytics.emptyDataset")}
                  </div>
                ) : (
                  <Table embedded>
                    <thead>
                      <tr>
                        <Th>{t("analytics.col.site")}</Th>
                        <Th className="text-right">{t("analytics.col.uniqueIps")}</Th>
                        <Th className="text-right">{t("analytics.col.requests")}</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {(summary?.sites ?? []).map((s) => (
                        <tr
                          key={s.site}
                          className="cursor-pointer hover:bg-muted/60"
                          onClick={() => setSite(site === s.site ? "all" : s.site)}
                        >
                          <Td className="font-mono font-semibold">{s.site}</Td>
                          <Td className="tnum text-right">{s.unique_ips.toLocaleString()}</Td>
                          <Td className="tnum text-right">{s.requests.toLocaleString()}</Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* Tab 2: Agents & Models */}
        <TabsContent value="agents" className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <Card>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("analytics.agents.categoriesTitle")}</CardTitle>
                  <CardDescription>{t("analytics.agents.categoriesDesc")}</CardDescription>
                </div>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                {agentsQuery.isLoading ? (
                  <div className="py-6 text-center text-xs text-muted-foreground">{t("common.loading")}</div>
                ) : (agentsQuery.data?.categories ?? []).length === 0 ? (
                  <div className="py-6 text-center text-xs text-muted-foreground">{t("analytics.emptyDataset")}</div>
                ) : (
                  (agentsQuery.data?.categories ?? []).map((c) => {
                    const share = totalCategoryReqs > 0 ? (c.requests / totalCategoryReqs) * 100 : 0;
                    return (
                      <div key={c.category} className="space-y-1">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="flex items-center gap-2 font-medium">
                            <Badge variant={CAT_BADGE[c.category] ?? "default"}>
                              {tEnum("agentCat", c.category)}
                            </Badge>
                            <span className="font-mono text-[11px] text-muted-foreground">{c.category}</span>
                          </span>
                          <span className="tnum text-muted-foreground">
                            {c.requests.toLocaleString()} ({share.toFixed(1)}%) · {c.unique_ips.toLocaleString()} IP
                          </span>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-muted">
                          <div
                            className={`h-full rounded-full ${CAT_COLORS[c.category] ?? "bg-primary"}`}
                            style={{ width: `${Math.max(1, Math.min(100, share))}%` }}
                          />
                        </div>
                      </div>
                    );
                  })
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("analytics.agents.modelsTitle")}</CardTitle>
                  <CardDescription>{t("analytics.agents.modelsDesc")}</CardDescription>
                </div>
              </CardHeader>
              <CardContent className="p-0">
                {(agentsQuery.data?.handheld_models ?? []).length === 0 ? (
                  <div className="px-4 py-8 text-center text-xs text-muted-foreground">
                    {agentsQuery.isLoading ? t("common.loading") : t("analytics.emptyDataset")}
                  </div>
                ) : (
                  <Table embedded>
                    <thead>
                      <tr>
                        <Th>{t("analytics.col.model")}</Th>
                        <Th>{t("analytics.col.version")}</Th>
                        <Th className="text-right">{t("analytics.col.devices")}</Th>
                        <Th className="text-right">{t("analytics.col.requests")}</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {(agentsQuery.data?.handheld_models ?? []).map((m, idx) => (
                        <tr key={`${m.device_model}-${m.client_version}-${idx}`} className="hover:bg-muted/50">
                          <Td className="font-medium">{m.device_model}</Td>
                          <Td className="font-mono text-xs">{m.client_version}</Td>
                          <Td className="tnum text-right font-semibold">{m.devices.toLocaleString()}</Td>
                          <Td className="tnum text-right text-muted-foreground">{m.requests.toLocaleString()}</Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <div className="min-w-0">
                <CardTitle>{t("analytics.agents.desktopTitle")}</CardTitle>
                <CardDescription>{t("analytics.agents.desktopDesc")}</CardDescription>
              </div>
            </CardHeader>
            <CardContent className="p-0">
              {(agentsQuery.data?.desktop_versions ?? []).length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                  {agentsQuery.isLoading ? t("common.loading") : t("analytics.emptyDataset")}
                </div>
              ) : (
                <Table embedded>
                  <thead>
                    <tr>
                      <Th>{t("analytics.col.category")}</Th>
                      <Th>{t("analytics.col.version")}</Th>
                      <Th>{t("analytics.col.arch")}</Th>
                      <Th className="text-right">{t("analytics.col.uniqueIps")}</Th>
                      <Th className="text-right">{t("analytics.col.requests")}</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {(agentsQuery.data?.desktop_versions ?? []).map((d, idx) => (
                      <tr key={`${d.category}-${d.client_version}-${d.arch}-${idx}`} className="hover:bg-muted/50">
                        <Td>
                          <Badge variant="info">{tEnum("agentCat", d.category)}</Badge>
                        </Td>
                        <Td className="font-mono">{d.client_version}</Td>
                        <Td className="font-mono text-xs text-muted-foreground">{d.arch}</Td>
                        <Td className="tnum text-right font-semibold">{d.unique_ips.toLocaleString()}</Td>
                        <Td className="tnum text-right text-muted-foreground">{d.requests.toLocaleString()}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <div className="min-w-0">
                <CardTitle>{t("analytics.agents.topUaTitle")}</CardTitle>
                <CardDescription>{t("analytics.agents.topUaDesc")}</CardDescription>
              </div>
            </CardHeader>
            <CardContent className="p-0">
              {(agentsQuery.data?.top_user_agents ?? []).length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                  {agentsQuery.isLoading ? t("common.loading") : t("analytics.emptyDataset")}
                </div>
              ) : (
                <Table embedded>
                  <thead>
                    <tr>
                      <Th>{t("analytics.col.category")}</Th>
                      <Th>{t("analytics.col.userAgent")}</Th>
                      <Th className="text-right">{t("analytics.col.uniqueIps")}</Th>
                      <Th className="text-right">{t("analytics.col.requests")}</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {(agentsQuery.data?.top_user_agents ?? []).map((u, idx) => (
                      <tr key={`${u.category}-${idx}`} className="hover:bg-muted/50">
                        <Td className="whitespace-nowrap">
                          <Badge variant={CAT_BADGE[u.category] ?? "default"}>{tEnum("agentCat", u.category)}</Badge>
                        </Td>
                        <Td className="max-w-xl break-all font-mono text-[11px]">{u.user_agent || "(empty)"}</Td>
                        <Td className="tnum text-right">{u.unique_ips.toLocaleString()}</Td>
                        <Td className="tnum text-right font-semibold">{u.requests.toLocaleString()}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Tab 3: Region & IP */}
        <TabsContent value="geo" className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <Card>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("analytics.geo.countriesTitle")}</CardTitle>
                  <CardDescription>{t("analytics.geo.countriesDesc")}</CardDescription>
                </div>
                {countryFilter && (
                  <Button variant="outline" size="sm" onClick={() => setCountryFilter("")}>
                    <X className="h-3.5 w-3.5" />
                    {t("analytics.geo.clearCountry")}
                  </Button>
                )}
              </CardHeader>
              <CardContent className="p-0">
                {(geoQuery.data?.countries ?? []).length === 0 ? (
                  <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                    {geoQuery.isLoading ? t("common.loading") : t("analytics.emptyDataset")}
                  </div>
                ) : (
                  <Table embedded>
                    <thead>
                      <tr>
                        <Th>{t("analytics.col.country")}</Th>
                        <Th className="text-right">{t("analytics.col.uniqueIps")}</Th>
                        <Th className="text-right">{t("analytics.col.requests")}</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {(geoQuery.data?.countries ?? []).map((c) => (
                        <tr
                          key={c.country}
                          onClick={() => setCountryFilter(countryFilter === c.country ? "" : c.country)}
                          className={`cursor-pointer hover:bg-muted/60 ${
                            countryFilter === c.country ? "bg-accent/70" : ""
                          }`}
                        >
                          <Td className="font-mono font-semibold">{c.country}</Td>
                          <Td className="tnum text-right">{c.unique_ips.toLocaleString()}</Td>
                          <Td className="tnum text-right">{c.requests.toLocaleString()}</Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("analytics.geo.regionsTitle")}</CardTitle>
                  <CardDescription>
                    {countryFilter
                      ? t("analytics.geo.regionsFiltered", { country: countryFilter })
                      : t("analytics.geo.countriesDesc")}
                  </CardDescription>
                </div>
              </CardHeader>
              <CardContent className="p-0">
                {(geoQuery.data?.regions ?? []).length === 0 ? (
                  <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                    {geoQuery.isLoading ? t("common.loading") : t("analytics.emptyDataset")}
                  </div>
                ) : (
                  <Table embedded>
                    <thead>
                      <tr>
                        <Th>{t("analytics.col.regionCity")}</Th>
                        <Th className="text-right">{t("analytics.col.uniqueIps")}</Th>
                        <Th className="text-right">{t("analytics.col.requests")}</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {(geoQuery.data?.regions ?? []).map((r, idx) => (
                        <tr key={`${r.country}-${r.region}-${r.city}-${idx}`} className="hover:bg-muted/50">
                          <Td>
                            <span className="font-mono text-xs text-muted-foreground">{r.country}</span>{" "}
                            <span className="font-medium">
                              {[r.region, r.city].filter(Boolean).join(" / ") || "—"}
                            </span>
                          </Td>
                          <Td className="tnum text-right">{r.unique_ips.toLocaleString()}</Td>
                          <Td className="tnum text-right">{r.requests.toLocaleString()}</Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <div className="min-w-0">
                <CardTitle>{t("analytics.geo.topIpsTitle")}</CardTitle>
                <CardDescription>{t("analytics.geo.topIpsDesc")}</CardDescription>
              </div>
              <form
                className="flex items-center gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  setIpInspect(ipDraft.trim());
                }}
              >
                <Input
                  value={ipDraft}
                  onChange={(e) => setIpDraft(e.target.value)}
                  placeholder={t("analytics.geo.ipPlaceholder")}
                  className="h-8 w-48 font-mono text-xs"
                />
                <Button type="submit" size="sm" variant="outline">
                  <Search className="h-3.5 w-3.5" />
                  {t("analytics.geo.inspectIp")}
                </Button>
                {ipInspect && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setIpDraft("");
                      setIpInspect("");
                    }}
                  >
                    {t("analytics.geo.clearIp")}
                  </Button>
                )}
              </form>
            </CardHeader>
            <CardContent className="p-0">
              {(geoQuery.data?.top_ips ?? []).length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                  {geoQuery.isLoading ? t("common.loading") : t("analytics.emptyDataset")}
                </div>
              ) : (
                <Table embedded>
                  <thead>
                    <tr>
                      <Th>{t("analytics.col.ip")}</Th>
                      <Th>{t("analytics.col.regionCity")}</Th>
                      <Th>{t("analytics.col.site")}</Th>
                      <Th>{t("analytics.col.agent")}</Th>
                      <Th className="text-right">{t("analytics.col.requests")}</Th>
                      <Th className="text-right">{t("analytics.col.errors")}</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {(geoQuery.data?.top_ips ?? []).map((row, idx) => (
                      <tr
                        key={`${row.client_ip}-${row.site}-${row.agent_category}-${idx}`}
                        onClick={() => {
                          setIpDraft(row.client_ip);
                          setIpInspect(row.client_ip);
                        }}
                        className={`cursor-pointer hover:bg-muted/60 ${
                          ipInspect === row.client_ip ? "bg-accent/70" : ""
                        }`}
                      >
                        <Td className="font-mono text-xs font-semibold">{row.client_ip}</Td>
                        <Td className="text-xs">
                          <span className="font-mono text-muted-foreground">{row.country}</span>{" "}
                          {[row.region, row.city].filter(Boolean).join(" / ")}
                        </Td>
                        <Td className="font-mono text-xs">{row.site}</Td>
                        <Td>
                          <Badge variant={CAT_BADGE[row.agent_category] ?? "default"}>
                            {row.agent_name || tEnum("agentCat", row.agent_category)}
                          </Badge>
                        </Td>
                        <Td className="tnum text-right font-semibold">{row.requests.toLocaleString()}</Td>
                        <Td className={`tnum text-right ${row.errors > 0 ? "font-semibold text-destructive" : "text-muted-foreground"}`}>
                          {row.errors.toLocaleString()}
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </CardContent>
          </Card>

          {ipInspect && (
            <Card>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("analytics.geo.ipDetailTitle", { ip: ipInspect })}</CardTitle>
                  <CardDescription>{t("analytics.geo.ipDetailDesc")}</CardDescription>
                </div>
              </CardHeader>
              <CardContent className="p-0">
                {(geoQuery.data?.ip_detail ?? []).length === 0 ? (
                  <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                    {geoQuery.isLoading ? t("common.loading") : t("analytics.emptyDataset")}
                  </div>
                ) : (
                  <Table embedded>
                    <thead>
                      <tr>
                        <Th>{t("analytics.col.route")}</Th>
                        <Th>{t("analytics.col.method")}</Th>
                        <Th>{t("analytics.col.statusCode")}</Th>
                        <Th>{t("analytics.col.target")}</Th>
                        <Th>{t("analytics.col.userAgent")}</Th>
                        <Th className="text-right">{t("analytics.col.requests")}</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {(geoQuery.data?.ip_detail ?? []).map((d, idx) => (
                        <tr key={`${d.route_group}-${d.status_code}-${idx}`} className="hover:bg-muted/50">
                          <Td className="font-mono text-xs font-semibold">{d.route_group}</Td>
                          <Td className="font-mono text-xs">{d.method}</Td>
                          <Td>
                            <Badge variant={d.status_code >= 500 ? "destructive" : d.status_code >= 400 ? "warning" : "success"}>
                              {d.status_code}
                            </Badge>
                          </Td>
                          <Td className="max-w-xs truncate font-mono text-[11px]">{d.target_key || "—"}</Td>
                          <Td className="max-w-xs truncate font-mono text-[11px] text-muted-foreground">
                            {d.user_agent || "(empty)"}
                          </Td>
                          <Td className="tnum text-right font-semibold">{d.requests.toLocaleString()}</Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </CardContent>
            </Card>
          )}
        </TabsContent>

        {/* Tab 4: Routes & Status */}
        <TabsContent value="routes" className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect
              aria-label={t("analytics.col.category")}
              value={routeCategory}
              onChange={(e) => setRouteCategory(e.target.value)}
              className="w-48"
            >
              <option value="">{t("analytics.routes.allCategories")}</option>
              {["gizlet_os", "gizlet_windows", "gizlet_macos", "gizlet_script", "browser", "ai_agent", "search_bot", "cli", "other"].map(
                (cat) => (
                  <option key={cat} value={cat}>
                    {tEnum("agentCat", cat)}
                  </option>
                ),
              )}
            </NativeSelect>
            {routeGroupFilter && (
              <Button variant="outline" size="sm" onClick={() => setRouteGroupFilter("")}>
                <X className="h-3.5 w-3.5" />
                {t("analytics.routes.clearRoute")}: {routeGroupFilter}
              </Button>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
            <Card className="xl:col-span-2">
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("analytics.routes.title")}</CardTitle>
                  <CardDescription>{t("analytics.routes.desc")}</CardDescription>
                </div>
              </CardHeader>
              <CardContent className="p-0">
                {(routesQuery.data?.routes ?? []).length === 0 ? (
                  <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                    {routesQuery.isLoading ? t("common.loading") : t("analytics.emptyDataset")}
                  </div>
                ) : (
                  <Table embedded>
                    <thead>
                      <tr>
                        <Th>{t("analytics.col.route")}</Th>
                        <Th className="text-right">{t("analytics.col.requests")}</Th>
                        <Th className="text-right">{t("analytics.col.uniqueIps")}</Th>
                        <Th className="text-right">{t("analytics.col.errors")}</Th>
                        <Th className="text-right">{t("analytics.col.avgLatency")}</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {(routesQuery.data?.routes ?? []).map((r) => (
                        <tr
                          key={r.route_group}
                          onClick={() => setRouteGroupFilter(routeGroupFilter === r.route_group ? "" : r.route_group)}
                          className={`cursor-pointer hover:bg-muted/60 ${
                            routeGroupFilter === r.route_group ? "bg-accent/70" : ""
                          }`}
                        >
                          <Td className="font-mono text-xs font-semibold">{r.route_group}</Td>
                          <Td className="tnum text-right font-semibold">{r.requests.toLocaleString()}</Td>
                          <Td className="tnum text-right">{r.unique_ips.toLocaleString()}</Td>
                          <Td className={`tnum text-right ${r.errors > 0 ? "text-destructive" : "text-muted-foreground"}`}>
                            {r.errors.toLocaleString()} ({pct(r.errors, r.requests)}%)
                          </Td>
                          <Td className="tnum text-right text-muted-foreground">{r.avg_latency_ms}ms</Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("analytics.routes.statusTitle")}</CardTitle>
                </div>
              </CardHeader>
              <CardContent className="p-0">
                {(routesQuery.data?.statuses ?? []).length === 0 ? (
                  <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                    {routesQuery.isLoading ? t("common.loading") : t("analytics.emptyDataset")}
                  </div>
                ) : (
                  <Table embedded>
                    <thead>
                      <tr>
                        <Th>{t("analytics.col.statusCode")}</Th>
                        <Th className="text-right">{t("analytics.col.requests")}</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {(routesQuery.data?.statuses ?? []).map((s) => (
                        <tr key={s.status_code} className="hover:bg-muted/50">
                          <Td>
                            <Badge variant={s.status_code >= 500 ? "destructive" : s.status_code >= 400 ? "warning" : "success"}>
                              {s.status_code}
                            </Badge>
                          </Td>
                          <Td className="tnum text-right font-semibold">{s.requests.toLocaleString()}</Td>
                        </tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <div className="min-w-0">
                <CardTitle>{t("analytics.routes.targetsTitle")}</CardTitle>
                <CardDescription>
                  {routeGroupFilter
                    ? t("analytics.routes.targetsFiltered", { group: routeGroupFilter })
                    : t("analytics.routes.desc")}
                </CardDescription>
              </div>
            </CardHeader>
            <CardContent className="p-0">
              {(routesQuery.data?.top_targets ?? []).length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-muted-foreground">
                  {routesQuery.isLoading ? t("common.loading") : t("analytics.emptyDataset")}
                </div>
              ) : (
                <Table embedded>
                  <thead>
                    <tr>
                      <Th>{t("analytics.col.route")}</Th>
                      <Th>{t("analytics.col.target")}</Th>
                      <Th className="text-right">{t("analytics.col.uniqueIps")}</Th>
                      <Th className="text-right">{t("analytics.col.requests")}</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {(routesQuery.data?.top_targets ?? []).map((row, idx) => (
                      <tr key={`${row.route_group}-${row.target_key}-${idx}`} className="hover:bg-muted/50">
                        <Td className="font-mono text-xs">{row.route_group}</Td>
                        <Td className="font-mono text-xs font-medium">{row.target_key}</Td>
                        <Td className="tnum text-right">{row.unique_ips.toLocaleString()}</Td>
                        <Td className="tnum text-right font-semibold">{row.requests.toLocaleString()}</Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
