import * as React from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { shelfBadgeVariant, type GizletShelf } from "@/lib/catalog";
import { useI18n } from "@/lib/i18n";
import { formatProbeHostLabel, type ProbeHostSummaryDto } from "@/lib/probes";
import { formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Td, Th } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";

interface OverviewResponse {
  range: "7d" | "30d" | "90d";
  gizlets: {
    total: number;
    listed: number;
    published: number;
    runtimes: number;
    unpublished: number;
    blocked: number;
    total_downloads: number;
    awaiting_review: number;
  } | null;
  accounts: {
    users: number;
    active_devices: number;
    active_devices_by_client?: { os: number; desktop: number; publish: number; other: number };
    cloud_profiles: number;
  } | null;
  http_activity?: {
    configured: boolean;
    requests_7d: number;
    unique_ips_7d: number;
    active_handhelds_7d: number;
  } | null;
  blog: {
    total: number;
    published: number;
    drafts: number;
    changed: number;
    recent: { id: number; slug: string; title: string; category: string; state: string; updated_at: string }[];
  } | null;
  trend: { day: string; downloads: number; events: number }[];
  registrations: { day: string; users: number }[] | null;
  publishes: { day: string; new_apps: number; releases: number }[] | null;
  awaiting: {
    repo: string;
    name: string;
    names?: Record<string, string>;
    owner: string;
    kind: string;
    shelf?: GizletShelf;
    platform: string | null;
    source: string;
    version: string | null;
    warnings: string[];
    updated_at: string;
  }[];
  probes: ProbeHostSummaryDto[];
}

export function OverviewPage({ session }: { session: SessionInfo }) {
  const [range, setRange] = React.useState<"7d" | "30d" | "90d">("30d");
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { toast } = useToast();
  const { locale, t, tEnum, localizedName } = useI18n();

  const { data, isLoading } = useQuery({
    queryKey: ["overview", range],
    queryFn: () => apiFetch<OverviewResponse>(`/api/v1/overview?range=${range}`),
  });

  const approveMutation = useMutation({
    mutationFn: (repo: string) =>
      apiFetch(`/api/v1/gizlets/${repo}/visibility`, {
        method: "POST",
        body: { visibility: "listed", reason: "Approved from Overview queue" },
      }),
    onSuccess: (_res, repo) => {
      toast(t("overview.toast.approved", { repo }));
      void qc.invalidateQueries({ queryKey: ["overview"] });
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
      void qc.invalidateQueries({ queryKey: ["featured"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("overview.toast.approveFailed"), "error"),
  });

  const editorOnly = !session.abilities.gizlets && session.abilities.blog;
  const rangeLabel = t(`overview.range.${range}`);
  const totalRegistrations = React.useMemo(
    () => (data?.registrations ?? []).reduce((sum, pt) => sum + pt.users, 0),
    [data?.registrations],
  );
  const totalNewApps = React.useMemo(
    () => (data?.publishes ?? []).reduce((sum, pt) => sum + pt.new_apps, 0),
    [data?.publishes],
  );
  const totalReleases = React.useMemo(
    () => (data?.publishes ?? []).reduce((sum, pt) => sum + pt.releases, 0),
    [data?.publishes],
  );

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1 className="text-lg font-bold leading-snug tracking-tight">{t("overview.title")}</h1>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("overview.subtitlePrefix")}
            <code>gizlet</code>
            {t("overview.subtitleMid1")}
            <code>STATUS_DB</code>
            {t("overview.subtitleMid2")}
            <code>{session.roles.map((r) => tEnum("role", r)).join(", ")}</code>
            {t("overview.subtitleSuffix")}
          </p>
        </div>
        <div className="inline-flex shrink-0 rounded-md border border-border bg-muted p-0.5">
          {(["7d", "30d", "90d"] as const).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRange(r)}
              className={`h-7 cursor-pointer whitespace-nowrap rounded-sm px-2.5 text-xs font-medium transition-colors ${
                range === r ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {t(`overview.range.${r}`)}
            </button>
          ))}
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {data?.gizlets && (
          <>
            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span className="truncate">{t("overview.kpi.indexedGizlets")}</span>
                  <Badge variant="success" className="shrink-0">
                    {t("overview.kpi.listed", { n: data.gizlets.listed })}
                  </Badge>
                </div>
                <div className="tnum mt-2 text-2xl font-bold tracking-tight">{data.gizlets.total.toLocaleString()}</div>
                <div className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                  {t("overview.kpi.gizletsSub", {
                    published: data.gizlets.published,
                    runtimes: data.gizlets.runtimes,
                    blocked: data.gizlets.blocked,
                  })}
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span className="truncate">{t("overview.kpi.awaitingReview")}</span>
                  <Badge variant={data.gizlets.awaiting_review ? "warning" : "success"} className="shrink-0">
                    {t("overview.kpi.queue", { n: data.gizlets.awaiting_review })}
                  </Badge>
                </div>
                <div className="tnum mt-2 text-2xl font-bold tracking-tight">{data.gizlets.awaiting_review}</div>
                <div className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">{t("overview.kpi.awaitingSub")}</div>
              </CardContent>
            </Card>
          </>
        )}
        {data?.accounts && (
          <Card>
            <CardContent className="p-4">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="truncate">{t("overview.kpi.registeredAccounts")}</span>
                <Badge variant="info" className="shrink-0">
                  {t("overview.kpi.activeDev", { n: data.accounts.active_devices })}
                </Badge>
              </div>
              <div className="tnum mt-2 text-2xl font-bold tracking-tight">{data.accounts.users.toLocaleString()}</div>
              <div className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                {data.accounts.active_devices_by_client
                  ? t("overview.kpi.devicesBreakdown", {
                      os: data.accounts.active_devices_by_client.os,
                      desktop: data.accounts.active_devices_by_client.desktop,
                      publish: data.accounts.active_devices_by_client.publish,
                    })
                  : t("overview.kpi.cloudProfiles", { n: data.accounts.cloud_profiles })}
              </div>
            </CardContent>
          </Card>
        )}
        {data?.http_activity && data.http_activity.configured && (
          <Card
            className="cursor-pointer transition-colors hover:border-foreground/30"
            onClick={() => navigate("/analytics")}
          >
            <CardContent className="p-4">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="truncate">{t("overview.kpi.httpActivity")}</span>
                <Badge variant="success" className="shrink-0">
                  {t("overview.kpi.httpHandhelds", { n: data.http_activity.active_handhelds_7d })}
                </Badge>
              </div>
              <div className="tnum mt-2 text-2xl font-bold tracking-tight">
                {data.http_activity.requests_7d.toLocaleString()}
              </div>
              <div className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                {t("overview.kpi.httpSub", { ips: data.http_activity.unique_ips_7d.toLocaleString() })}
              </div>
            </CardContent>
          </Card>
        )}
        {data?.blog && (
          <Card>
            <CardContent className="p-4">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="truncate">{t("overview.kpi.blogPosts")}</span>
                <Badge variant="violet" className="shrink-0">
                  {t("overview.kpi.live", { n: data.blog.published })}
                </Badge>
              </div>
              <div className="tnum mt-2 text-2xl font-bold tracking-tight">{data.blog.total}</div>
              <div className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                {t("overview.kpi.blogSub", { drafts: data.blog.drafts, changed: data.blog.changed })}
              </div>
            </CardContent>
          </Card>
        )}
      </div>

      {/* Chart + Probes */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {session.abilities.gizlets && (
          <Card className="xl:col-span-2">
            <CardHeader>
              <div className="min-w-0">
                <CardTitle>{t("overview.chart.title", { range: rangeLabel })}</CardTitle>
                <CardDescription>{t("overview.chart.desc")}</CardDescription>
              </div>
              <Badge className="shrink-0 font-mono">DB.fame_events</Badge>
            </CardHeader>
            <CardContent className="h-60 pt-4">
              {isLoading ? (
                <div className="grid h-full place-items-center text-xs text-muted-foreground">
                  {t("overview.chart.loading")}
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={data?.trend ?? []} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <defs>
                      <linearGradient id="eventsGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="currentColor" stopOpacity={0.22} />
                        <stop offset="95%" stopColor="currentColor" stopOpacity={0.01} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                    <XAxis dataKey="day" tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} tickFormatter={(v: string) => v.slice(5)} />
                    <YAxis width={36} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} allowDecimals={false} />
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
                      dataKey="events"
                      name={t("overview.chart.fameEvents")}
                      stroke="var(--foreground)"
                      fill="url(#eventsGrad)"
                      strokeWidth={1.8}
                    />
                    <Area
                      type="monotone"
                      dataKey="downloads"
                      name={t("overview.chart.downloads")}
                      stroke="#2563eb"
                      fillOpacity={0}
                      strokeWidth={1.6}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </CardContent>
          </Card>
        )}

        <Card className={session.abilities.gizlets ? "" : "xl:col-span-3"}>
          <CardHeader>
            <div className="min-w-0">
              <CardTitle>{t("overview.probes.title")}</CardTitle>
              <CardDescription>{t("overview.probes.desc")}</CardDescription>
            </div>
            <Badge variant="success" className="shrink-0">
              {t("overview.probes.directCf")}
            </Badge>
          </CardHeader>
          <CardContent className="flex flex-col gap-3.5">
            {(data?.probes ?? []).map((p) => {
              const regions = p.regions ?? [];
              const blockedRegions = regions.filter((r) => r.status === "blocked");
              const degradedRegions = regions.filter((r) => r.status === "degraded");
              const allRegionsTooltip = regions
                .map(
                  (r) =>
                    `${tEnum("probeRegionFull", r.region)}: ${r.reachability_pct}% (${r.ok}/${r.total})${r.avg_latency_ms !== null ? ` · ${r.avg_latency_ms}ms` : ""}`,
                )
                .join("\n");
              return (
                <div key={p.host}>
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                    <span className="truncate font-mono font-semibold">{formatProbeHostLabel(p.host)}</span>
                    <span className="tnum shrink-0 text-[11px] text-muted-foreground">
                      {p.uptime_pct !== null ? `${p.uptime_pct}%` : t("common.noData")}
                      {p.avg_latency_ms !== null ? ` · ${p.avg_latency_ms}ms` : ""}
                    </span>
                  </div>
                  <div className="grid h-5 grid-cols-24 gap-0.5">
                    {p.hours.map((h) => {
                      const parts = [
                        `${h.hour.slice(0, 16)}Z`,
                        `${tEnum("probe", h.status)}${h.latency_ms ? ` (${h.latency_ms}ms)` : ""}`,
                      ];
                      if (h.blocked_regions && h.blocked_regions.length > 0) {
                        parts.push(
                          t("overview.probes.tooltipBlocked", {
                            regions: h.blocked_regions.map((id) => tEnum("probeRegion", id)).join(", "),
                          }),
                        );
                      }
                      if (h.degraded_regions && h.degraded_regions.length > 0) {
                        parts.push(
                          t("overview.probes.tooltipDegraded", {
                            regions: h.degraded_regions.map((id) => tEnum("probeRegion", id)).join(", "),
                          }),
                        );
                      }
                      return (
                        <span
                          key={h.hour}
                          title={parts.join(" · ")}
                          className={`rounded-[2px] ${
                            h.status === "ok"
                              ? "bg-emerald-500/90"
                              : h.status === "partial"
                                ? "bg-amber-500/90"
                                : h.status === "down"
                                  ? "bg-red-500/90"
                                  : "bg-muted"
                          }`}
                        />
                      );
                    })}
                  </div>
                  {regions.length > 0 && (
                    <div
                      title={allRegionsTooltip}
                      className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px] leading-tight text-muted-foreground"
                    >
                      <span>{t("overview.probes.accessLabel")}</span>
                      {blockedRegions.length === 0 && degradedRegions.length === 0 ? (
                        <span>{t("overview.probes.allRegionsOk", { n: regions.length })}</span>
                      ) : (
                        <>
                          {blockedRegions.map((r) => (
                            <span
                              key={r.region}
                              title={`${tEnum("probeRegionFull", r.region)} · ${r.reachability_pct}% (${r.ok}/${r.total})`}
                              className="rounded border border-border bg-muted/60 px-1.5 py-0.5 text-muted-foreground"
                            >
                              {t("overview.probes.regionBlocked", { region: tEnum("probeRegion", r.region) })}
                            </span>
                          ))}
                          {degradedRegions.map((r) => (
                            <span
                              key={r.region}
                              title={`${tEnum("probeRegionFull", r.region)} · ${r.reachability_pct}% (${r.ok}/${r.total})${r.avg_latency_ms !== null ? ` · ${r.avg_latency_ms}ms` : ""}`}
                              className="rounded border border-border bg-muted/60 px-1.5 py-0.5 text-muted-foreground"
                            >
                              {t("overview.probes.regionDegraded", {
                                region: tEnum("probeRegion", r.region),
                                pct: r.reachability_pct,
                              })}
                            </span>
                          ))}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            <div className="border-t border-border pt-3 text-[11px] leading-relaxed text-muted-foreground">
              {t("overview.probes.notePrefix")}
              <code>dashboard.gizlet.io</code>
              {t("overview.probes.noteMid")}
              <code>gizlet.cc</code>
              {t("overview.probes.noteSuffix")}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* User Registrations & App Publishes Curves */}
      {(session.abilities.users || session.abilities.gizlets) && (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {session.abilities.users && (
            <Card className={session.abilities.gizlets ? "" : "xl:col-span-2"}>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("overview.regChart.title", { range: rangeLabel })}</CardTitle>
                  <CardDescription>{t("overview.regChart.desc")}</CardDescription>
                </div>
                <Badge variant="success" dot className="tnum shrink-0 font-mono">
                  {t("overview.regChart.total", { n: totalRegistrations.toLocaleString() })}
                </Badge>
              </CardHeader>
              <CardContent className="h-60 pt-4">
                {isLoading ? (
                  <div className="grid h-full place-items-center text-xs text-muted-foreground">
                    {t("overview.chart.loading")}
                  </div>
                ) : (
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={data?.registrations ?? []} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                      <defs>
                        <linearGradient id="regUsersGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#059669" stopOpacity={0.24} />
                          <stop offset="95%" stopColor="#059669" stopOpacity={0.01} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                      <XAxis
                        dataKey="day"
                        tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                        tickFormatter={(v: string) => v.slice(5)}
                      />
                      <YAxis width={36} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} allowDecimals={false} />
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
                        dataKey="users"
                        name={t("overview.regChart.users")}
                        stroke="#059669"
                        fill="url(#regUsersGrad)"
                        strokeWidth={1.8}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                )}
              </CardContent>
            </Card>
          )}

          {session.abilities.gizlets && (
            <Card className={session.abilities.users ? "" : "xl:col-span-2"}>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("overview.pubChart.title", { range: rangeLabel })}</CardTitle>
                  <CardDescription>{t("overview.pubChart.desc")}</CardDescription>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="info" dot className="tnum shrink-0 font-mono">
                    {t("overview.pubChart.newAppsTotal", { n: totalNewApps.toLocaleString() })}
                  </Badge>
                  <Badge variant="violet" dot className="tnum shrink-0 font-mono">
                    {t("overview.pubChart.releasesTotal", { n: totalReleases.toLocaleString() })}
                  </Badge>
                </div>
              </CardHeader>
              <CardContent className="h-60 pt-4">
                {isLoading ? (
                  <div className="grid h-full place-items-center text-xs text-muted-foreground">
                    {t("overview.chart.loading")}
                  </div>
                ) : (
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={data?.publishes ?? []} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                      <defs>
                        <linearGradient id="pubReleasesGrad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#7c3aed" stopOpacity={0.22} />
                          <stop offset="95%" stopColor="#7c3aed" stopOpacity={0.01} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                      <XAxis
                        dataKey="day"
                        tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                        tickFormatter={(v: string) => v.slice(5)}
                      />
                      <YAxis width={36} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} allowDecimals={false} />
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
                        dataKey="releases"
                        name={t("overview.pubChart.releases")}
                        stroke="#7c3aed"
                        fill="url(#pubReleasesGrad)"
                        strokeWidth={1.8}
                      />
                      <Area
                        type="monotone"
                        dataKey="new_apps"
                        name={t("overview.pubChart.newApps")}
                        stroke="#2563eb"
                        fillOpacity={0}
                        strokeWidth={1.8}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                )}
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* Role-scoped action queue */}
      {editorOnly ? (
        <Card>
          <CardHeader>
            <div className="min-w-0">
              <CardTitle>{t("overview.recentBlog.title")}</CardTitle>
              <CardDescription>{t("overview.recentBlog.desc")}</CardDescription>
            </div>
            <Button variant="default" size="sm" className="shrink-0" onClick={() => navigate("/blog")}>
              {t("overview.recentBlog.openCms")}
            </Button>
          </CardHeader>
          <CardContent className="p-0">
            <Table embedded>
              <thead>
                <tr>
                  <Th>{t("overview.recentBlog.col.post")}</Th>
                  <Th>{t("overview.recentBlog.col.category")}</Th>
                  <Th>{t("overview.recentBlog.col.state")}</Th>
                  <Th>{t("common.updated")}</Th>
                </tr>
              </thead>
              <tbody>
                {(data?.blog?.recent ?? []).map((p) => (
                  <tr
                    key={p.id}
                    onClick={() => navigate(`/blog?post=${p.id}`)}
                    className="cursor-pointer hover:bg-muted/60"
                  >
                    <Td>
                      <div className="font-medium">{p.title}</div>
                      <div className="font-mono text-[11px] text-muted-foreground">/blog/{p.slug}</div>
                    </Td>
                    <Td>
                      <Badge>{tEnum("blogCat", p.category)}</Badge>
                    </Td>
                    <Td>
                      <Badge variant={p.state === "published" ? "success" : p.state === "changed" ? "warning" : "info"}>
                        {tEnum("blogState", p.state)}
                      </Badge>
                    </Td>
                    <Td className="whitespace-nowrap text-muted-foreground">{formatRelative(p.updated_at, locale)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </CardContent>
        </Card>
      ) : (
        session.abilities.gizlets && (
          <Card>
            <CardHeader>
              <div className="min-w-0">
                <CardTitle>{t("overview.awaiting.title")}</CardTitle>
                <CardDescription>{t("overview.awaiting.desc")}</CardDescription>
              </div>
              <Button variant="outline" size="sm" className="shrink-0" onClick={() => navigate("/gizlets")}>
                {t("overview.awaiting.allGizlets")}
              </Button>
            </CardHeader>
            <CardContent className="p-0">
              {(data?.awaiting ?? []).length === 0 ? (
                <div className="px-4 py-8 text-center text-xs text-muted-foreground">{t("overview.awaiting.empty")}</div>
              ) : (
                <Table embedded>
                  <thead>
                    <tr>
                      <Th>{t("overview.awaiting.col.gizlet")}</Th>
                      <Th>{t("overview.awaiting.col.source")}</Th>
                      <Th>{t("overview.awaiting.col.version")}</Th>
                      <Th>{t("overview.awaiting.col.warnings")}</Th>
                      <Th className="text-right">{t("common.actions")}</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {(data?.awaiting ?? []).map((g) => (
                      <tr key={g.repo} className="hover:bg-muted/60">
                        <Td>
                          <div className="font-medium">{localizedName(g.names, g.name)}</div>
                          <div className="font-mono text-[11px] text-muted-foreground">{g.repo}</div>
                        </Td>
                        <Td>
                          <div className="flex flex-wrap items-center gap-1">
                            {g.shelf && <Badge variant={shelfBadgeVariant(g.shelf)}>{tEnum("shelf", g.shelf)}</Badge>}
                            <Badge>{tEnum("source", g.source)}</Badge>
                          </div>
                        </Td>
                        <Td className="whitespace-nowrap font-mono">{g.version ? `v${g.version}` : "—"}</Td>
                        <Td>
                          {g.warnings.length ? (
                            <Badge variant="warning">{g.warnings.join(", ")}</Badge>
                          ) : (
                            <Badge variant="success">{t("overview.awaiting.zeroWarnings")}</Badge>
                          )}
                        </Td>
                        <Td className="whitespace-nowrap text-right">
                          <div className="inline-flex gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => navigate(`/gizlets?inspect=${encodeURIComponent(g.repo)}`)}
                            >
                              {t("overview.awaiting.inspect")}
                            </Button>
                            <Button
                              size="sm"
                              variant="default"
                              disabled={approveMutation.isPending}
                              onClick={() => approveMutation.mutate(g.repo)}
                            >
                              {t("overview.awaiting.approve")}
                            </Button>
                          </div>
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </CardContent>
          </Card>
        )
      )}
    </div>
  );
}
