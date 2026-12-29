import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Filter, Gauge, ShieldCheck, SlidersHorizontal, Users } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch, Table, Td, Th } from "@/components/ui/primitives";

type AnalyticsRange = "24h" | "7d" | "30d" | "90d";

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
      cdn_redirect_note: boolean;
    };
    client_reach: {
      total_est_devices: number;
      handheld_devices: number;
      handheld_with_id: number;
      handheld_legacy_no_id: number;
      desktop_est_devices: number;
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

function pctStr(part: number, total: number): string {
  if (total <= 0) return "0.0";
  return ((part / total) * 100).toFixed(1);
}

function barWidth(value: number, max: number): number {
  if (max <= 0 || value <= 0) return 0;
  return Math.max(4, Math.min(100, (value / max) * 100));
}

function FunnelStepRow({
  step,
  title,
  value,
  max,
  barClass,
  badge,
  badgeVariant = "default",
  detail,
  highlight = false,
}: {
  step: string;
  title: string;
  value: number;
  max: number;
  barClass: string;
  badge?: string;
  badgeVariant?: "default" | "info" | "success" | "warning" | "violet" | "destructive";
  detail: React.ReactNode;
  highlight?: boolean;
}) {
  const width = barWidth(value, max);
  return (
    <div
      className={`rounded-lg border p-3 transition-colors ${
        highlight
          ? "border-blue-500/40 bg-blue-500/5 dark:border-blue-400/35 dark:bg-blue-950/25"
          : "border-border bg-card/60"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-muted font-mono text-[10px] font-semibold text-foreground">
            {step}
          </span>
          <span className="truncate text-xs font-semibold text-foreground">{title}</span>
          {badge && (
            <Badge variant={badgeVariant} className="shrink-0">
              {badge}
            </Badge>
          )}
        </div>
        <span className="tnum shrink-0 font-mono text-base font-bold tracking-tight text-foreground">
          {value.toLocaleString()}
        </span>
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted">
        <div className={`h-full rounded-full transition-all ${barClass}`} style={{ width: `${width}%` }} />
      </div>
      <div className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">{detail}</div>
    </div>
  );
}

function ParameterTile({
  label,
  value,
  badge,
  badgeVariant = "default",
  sub,
}: {
  label: string;
  value: string;
  badge?: string;
  badgeVariant?: "default" | "info" | "success" | "warning" | "violet" | "destructive";
  sub: string;
}) {
  return (
    <div className="flex flex-col justify-between gap-1.5 rounded-lg border border-border bg-card/60 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        {badge && (
          <Badge variant={badgeVariant} className="shrink-0 font-mono">
            {badge}
          </Badge>
        )}
      </div>
      <div className="tnum font-mono text-xl font-bold tracking-tight text-foreground">{value}</div>
      <div className="text-[11px] leading-relaxed text-muted-foreground">{sub}</div>
    </div>
  );
}

export function AnalyticsFunnelsTab({
  range,
  site,
  refreshSignal,
}: {
  range: AnalyticsRange;
  site: string;
  refreshSignal: number;
}) {
  const { t, tEnum } = useI18n();
  const [excludeStaff, setExcludeStaff] = React.useState(true);

  const funnelsQuery = useQuery({
    queryKey: ["analytics-funnels", range, site, excludeStaff, refreshSignal],
    queryFn: () =>
      apiFetch<AnalyticsFunnelsResponse>(
        `/api/v1/analytics/funnels?range=${range}&site=${encodeURIComponent(site)}&exclude_staff=${excludeStaff ? "1" : "0"}`,
      ),
  });

  const data = funnelsQuery.data;
  const inst = data?.install_funnel;
  const usr = data?.user_funnel;
  const params = data?.parameters;

  if (funnelsQuery.isError) {
    return (
      <Card className="border-destructive/40 bg-destructive/5">
        <CardContent className="p-4 text-xs text-destructive">
          {t("analytics.loadError", {
            message: funnelsQuery.error instanceof Error ? funnelsQuery.error.message : "unknown error",
          })}
        </CardContent>
      </Card>
    );
  }

  if (funnelsQuery.isLoading || !data || !inst || !usr || !params) {
    return (
      <Card>
        <CardContent className="grid h-48 place-items-center text-xs text-muted-foreground">
          {t("common.loading")}
        </CardContent>
      </Card>
    );
  }

  const est = inst.unique_users_estimate;
  const installFunnelMax = Math.max(
    1,
    inst.intent.install_page_ips + inst.intent.direct_download_ips,
    inst.client_reach.total_est_devices,
    inst.engaged_installs.store_engaged_handhelds,
    est.recommended,
  );
  const userFunnelMax = Math.max(
    1,
    usr.stages.real_reach_ips,
    usr.stages.real_product_users,
    usr.stages.retained_product_users,
    usr.stages.registered_active_users,
    usr.stages.engaged_users_in_window,
  );

  const regShare = est.recommended > 0 ? (est.registered_client_users / est.recommended) * 100 : 0;
  const anonHandheldShare = est.recommended > 0 ? (est.unregistered_handheld_users / est.recommended) * 100 : 0;
  const anonDesktopShare = est.recommended > 0 ? (est.unregistered_desktop_only_users / est.recommended) * 100 : 0;

  return (
    <div className="flex flex-col gap-4">
      {/* Scope & Methodology Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/70 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge variant="info" dot>
            {t("analytics.funnels.zeroTelemetryBadge")}
          </Badge>
          <span className="text-muted-foreground">{t("analytics.funnels.methodologyNote")}</span>
          {data.site_scoped_pg_note && (
            <Badge variant="warning">{t("analytics.funnels.siteScopedPgNote", { site: data.site })}</Badge>
          )}
          {data.truncated && <Badge variant="warning">{t("analytics.funnels.truncatedNote")}</Badge>}
        </div>
        <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
          <Switch
            checked={excludeStaff}
            onCheckedChange={setExcludeStaff}
            aria-label={t("analytics.funnels.excludeStaff")}
          />
          <span className="font-medium">{t("analytics.funnels.excludeStaff")}</span>
          {excludeStaff && (usr.purity.excluded_staff_users > 0 || usr.purity.excluded_staff_devices > 0) && (
            <span className="font-mono text-[11px] text-muted-foreground">
              ({t("analytics.funnels.excludedStaffCount", {
                users: usr.purity.excluded_staff_users,
                devices: usr.purity.excluded_staff_devices,
              })})
            </span>
          )}
        </label>
      </div>

      {/* Top 3 Hero Estimation Cards */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Hero 1: Predicted Unique Installed Users */}
        <Card className="border-blue-500/35">
          <CardContent className="flex flex-col gap-2.5 p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                <Users className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                {t("analytics.funnels.hero.uniqueUsers")}
              </span>
              <Badge variant="info" className="font-mono">
                {t("analytics.funnels.hero.rangeInterval", {
                  low: est.low.toLocaleString(),
                  high: est.high.toLocaleString(),
                })}
              </Badge>
            </div>
            <div className="flex items-baseline gap-2">
              <span className="tnum text-3xl font-bold tracking-tight">{est.recommended.toLocaleString()}</span>
              <span className="text-xs text-muted-foreground">{t("analytics.funnels.hero.recommendedTag")}</span>
            </div>
            <div className="flex h-2 overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-emerald-500" style={{ width: `${regShare}%` }} />
              <div className="h-full bg-blue-500" style={{ width: `${anonHandheldShare}%` }} />
              <div className="h-full bg-indigo-500" style={{ width: `${anonDesktopShare}%` }} />
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-emerald-500" />
                {t("analytics.funnels.hero.registeredPart", { n: est.registered_client_users.toLocaleString() })}
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-blue-500" />
                {t("analytics.funnels.hero.anonHandheldPart", { n: est.unregistered_handheld_users.toLocaleString() })}
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-indigo-500" />
                {t("analytics.funnels.hero.anonDesktopPart", { n: est.unregistered_desktop_only_users.toLocaleString() })}
              </span>
            </div>
          </CardContent>
        </Card>

        {/* Hero 2: Unregistered vs Registered Split */}
        <Card>
          <CardContent className="flex flex-col gap-2.5 p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                {t("analytics.funnels.hero.unregisteredTitle")}
              </span>
              <Badge variant="violet" className="font-mono">
                {t("analytics.funnels.hero.noAccountRequired")}
              </Badge>
            </div>
            <div className="flex items-baseline gap-2">
              <span className="tnum text-3xl font-bold tracking-tight">
                {usr.stages.unregistered_share_pct.toFixed(1)}%
              </span>
              <span className="text-xs text-muted-foreground">
                {t("analytics.funnels.hero.unregisteredCount", {
                  unreg: usr.stages.unregistered_product_users.toLocaleString(),
                  reg: usr.stages.registered_product_users.toLocaleString(),
                })}
              </span>
            </div>
            <div className="flex h-2 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full bg-violet-500"
                style={{ width: `${Math.min(100, Math.max(0, usr.stages.unregistered_share_pct))}%` }}
              />
              <div
                className="h-full bg-emerald-500"
                style={{ width: `${Math.min(100, Math.max(0, 100 - usr.stages.unregistered_share_pct))}%` }}
              />
            </div>
            <div className="text-[11px] leading-relaxed text-muted-foreground">
              {t("analytics.funnels.hero.allTimeRegisteredSub", {
                total: usr.all_time_pg.registered_users.toLocaleString(),
                linked: usr.all_time_pg.linked_handheld_users.toLocaleString(),
              })}
            </div>
          </CardContent>
        </Card>

        {/* Hero 3: Real vs Non-Real / Automated Traffic Purity */}
        <Card>
          <CardContent className="flex flex-col gap-2.5 p-4">
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                <Filter className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                {t("analytics.funnels.hero.purityTitle")}
              </span>
              <Badge variant={usr.purity.real_request_pct >= 60 ? "success" : "warning"} className="font-mono">
                {t("analytics.funnels.hero.nonRealBadge", { pct: params.non_real_traffic_pct.toFixed(1) })}
              </Badge>
            </div>
            <div className="flex items-baseline gap-2">
              <span className="tnum text-3xl font-bold tracking-tight">
                {usr.purity.real_request_pct.toFixed(1)}%
              </span>
              <span className="text-xs text-muted-foreground">
                {t("analytics.funnels.hero.realIpsShare", {
                  real: usr.purity.real_ips.toLocaleString(),
                  total: usr.purity.total_ips.toLocaleString(),
                })}
              </span>
            </div>
            <div className="flex h-2 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full bg-emerald-500"
                style={{ width: `${Math.min(100, Math.max(0, usr.purity.real_request_pct))}%` }}
              />
              <div
                className="h-full bg-amber-500"
                style={{ width: `${Math.min(100, Math.max(0, 100 - usr.purity.real_request_pct))}%` }}
              />
            </div>
            <div className="text-[11px] leading-relaxed text-muted-foreground">
              {t("analytics.funnels.hero.puritySub", {
                realReqs: usr.purity.real_requests.toLocaleString(),
                nonRealReqs: usr.purity.non_real_requests.toLocaleString(),
              })}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Main Side-by-Side Funnels */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {/* Funnel 1: Install Estimation Funnel */}
        <Card>
          <CardHeader className="flex-nowrap items-start justify-between gap-3">
            <div className="min-w-0">
              <CardTitle>{t("analytics.funnels.install.title")}</CardTitle>
              <CardDescription>{t("analytics.funnels.install.desc")}</CardDescription>
            </div>
            <Badge variant="info" className="shrink-0 font-mono">
              OS + Desktop
            </Badge>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <FunnelStepRow
              step="1"
              title={t("analytics.funnels.install.step1Title")}
              value={inst.intent.install_page_ips + inst.intent.direct_download_ips}
              max={installFunnelMax}
              barClass="bg-slate-500"
              badge={t("analytics.funnels.install.step1Badge")}
              detail={
                <>
                  {t("analytics.funnels.install.step1Detail", {
                    pageIps: inst.intent.install_page_ips.toLocaleString(),
                    dlIps: inst.intent.direct_download_ips.toLocaleString(),
                    osDl: inst.intent.direct_os_download_ips.toLocaleString(),
                    deskDl: inst.intent.direct_desktop_download_ips.toLocaleString(),
                  })}{" "}
                  <span className="text-amber-700 dark:text-amber-400">
                    ({t("analytics.funnels.install.cdnNote")})
                  </span>
                </>
              }
            />

            <FunnelStepRow
              step="2"
              title={t("analytics.funnels.install.step2Title")}
              value={inst.client_reach.total_est_devices}
              max={installFunnelMax}
              barClass="bg-sky-500"
              badge={t("analytics.funnels.install.step2Badge", {
                os: inst.client_reach.handheld_devices.toLocaleString(),
                desk: inst.client_reach.desktop_est_devices.toLocaleString(),
              })}
              badgeVariant="info"
              detail={t("analytics.funnels.install.step2Detail", {
                withId: inst.client_reach.handheld_with_id.toLocaleString(),
                legacy: inst.client_reach.handheld_legacy_no_id.toLocaleString(),
                win: inst.client_reach.desktop_windows_est.toLocaleString(),
                mac: inst.client_reach.desktop_macos_est.toLocaleString(),
                rawIps: inst.client_reach.desktop_raw_unique_ips.toLocaleString(),
                peakIps: inst.client_reach.desktop_peak_daily_ips.toLocaleString(),
              })}
            />

            <FunnelStepRow
              step="3"
              title={t("analytics.funnels.install.step3Title")}
              value={
                inst.engaged_installs.multi_day_supported
                  ? inst.engaged_installs.retained_handhelds
                  : inst.engaged_installs.store_engaged_handhelds
              }
              max={installFunnelMax}
              barClass="bg-teal-500"
              badge={
                inst.engaged_installs.multi_day_supported
                  ? t("analytics.funnels.install.step3BadgeRetained", { pct: params.retention_2d_pct.toFixed(1) })
                  : t("analytics.funnels.install.step3BadgeStore", { pct: params.store_engagement_pct.toFixed(1) })
              }
              badgeVariant="success"
              detail={
                inst.engaged_installs.multi_day_supported
                  ? t("analytics.funnels.install.step3DetailMultiDay", {
                      retained: inst.engaged_installs.retained_handhelds.toLocaleString(),
                      store: inst.engaged_installs.store_engaged_handhelds.toLocaleString(),
                      apps: inst.engaged_installs.app_installing_handhelds.toLocaleString(),
                    })
                  : t("analytics.funnels.install.step3Detail24h", {
                      store: inst.engaged_installs.store_engaged_handhelds.toLocaleString(),
                      apps: inst.engaged_installs.app_installing_handhelds.toLocaleString(),
                    })
              }
            />

            <FunnelStepRow
              step="4"
              title={t("analytics.funnels.install.step4Title")}
              value={est.recommended}
              max={installFunnelMax}
              barClass="bg-blue-600"
              badge={`${est.low.toLocaleString()} – ${est.high.toLocaleString()}`}
              badgeVariant="info"
              highlight
              detail={
                <div className="space-y-1">
                  <div>
                    {t("analytics.funnels.install.step4Formula", {
                      reg: est.registered_client_users.toLocaleString(),
                      anonOs: est.unregistered_handheld_users.toLocaleString(),
                      anonDesk: est.unregistered_desktop_only_users.toLocaleString(),
                    })}
                  </div>
                  <div>
                    {t("analytics.funnels.install.step4DedupDetail", {
                      rawAnon: est.unregistered_handheld_raw_devices.toLocaleString(),
                      absorbed: est.unregistered_handheld_absorbed.toLocaleString(),
                      merged: est.unregistered_handheld_merged_away.toLocaleString(),
                      low: est.low.toLocaleString(),
                      high: est.high.toLocaleString(),
                    })}
                  </div>
                </div>
              }
            />
          </CardContent>
        </Card>

        {/* Funnel 2: Real & Unregistered User Funnel */}
        <Card>
          <CardHeader className="flex-nowrap items-start justify-between gap-3">
            <div className="min-w-0">
              <CardTitle>{t("analytics.funnels.user.title")}</CardTitle>
              <CardDescription>{t("analytics.funnels.user.desc")}</CardDescription>
            </div>
            <Badge variant="violet" className="shrink-0">
              {t("analytics.funnels.user.badge")}
            </Badge>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <FunnelStepRow
              step="1"
              title={t("analytics.funnels.user.step1Title")}
              value={usr.stages.real_reach_ips}
              max={userFunnelMax}
              barClass="bg-emerald-500"
              badge={t("analytics.funnels.user.step1Badge", { pct: usr.purity.real_ip_pct.toFixed(1) })}
              badgeVariant="success"
              detail={t("analytics.funnels.user.step1Detail", {
                browser: usr.stages.browser_ips.toLocaleString(),
                explore: usr.stages.explore_ips.toLocaleString(),
                play: usr.stages.web_play_ips.toLocaleString(),
                filtered: usr.purity.pure_non_real_ips.toLocaleString(),
              })}
            />

            <FunnelStepRow
              step="2"
              title={t("analytics.funnels.user.step2Title")}
              value={usr.stages.real_product_users}
              max={userFunnelMax}
              barClass="bg-blue-600"
              badge={t("analytics.funnels.user.step2Badge", {
                pct: pctStr(usr.stages.real_product_users, usr.stages.real_reach_ips),
              })}
              badgeVariant="info"
              highlight
              detail={t("analytics.funnels.user.step2Detail", {
                unreg: usr.stages.unregistered_product_users.toLocaleString(),
                unregPct: usr.stages.unregistered_share_pct.toFixed(1),
                reg: usr.stages.registered_product_users.toLocaleString(),
              })}
            />

            <FunnelStepRow
              step="3"
              title={t("analytics.funnels.user.step3Title")}
              value={usr.stages.retained_product_users}
              max={userFunnelMax}
              barClass="bg-teal-500"
              badge={t("analytics.funnels.user.step3Badge", {
                pct: pctStr(usr.stages.retained_product_users, usr.stages.real_product_users),
              })}
              badgeVariant="success"
              detail={t("analytics.funnels.user.step3Detail", {
                unreg: usr.stages.retained_unregistered_users.toLocaleString(),
                reg: usr.stages.retained_registered_users.toLocaleString(),
              })}
            />

            <FunnelStepRow
              step="4"
              title={t("analytics.funnels.user.step4Title")}
              value={usr.stages.registered_active_users}
              max={userFunnelMax}
              barClass="bg-violet-600"
              badge={t("analytics.funnels.user.step4Badge", {
                newUsers: usr.stages.new_registered_users.toLocaleString(),
              })}
              badgeVariant="violet"
              detail={t("analytics.funnels.user.step4Detail", {
                allTime: usr.all_time_pg.registered_users.toLocaleString(),
                linkedOs: usr.all_time_pg.linked_handheld_users.toLocaleString(),
                linkedDesk: usr.all_time_pg.desktop_signed_in_users.toLocaleString(),
              })}
            />

            <FunnelStepRow
              step="5"
              title={t("analytics.funnels.user.step5Title")}
              value={usr.stages.engaged_users_in_window}
              max={userFunnelMax}
              barClass="bg-amber-500"
              badge={t("analytics.funnels.user.step5Badge", {
                allTime: usr.all_time_pg.engaged_or_creator_users.toLocaleString(),
              })}
              badgeVariant="warning"
              detail={t("analytics.funnels.user.step5Detail", {
                cloud: usr.all_time_pg.cloud_save_users.toLocaleString(),
                community: usr.all_time_pg.community_users.toLocaleString(),
                creators: usr.all_time_pg.creator_users.toLocaleString(),
              })}
            />
          </CardContent>
        </Card>
      </div>

      {/* Dedicated Estimation Parameters Panel */}
      <Card>
        <CardHeader>
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2">
              <SlidersHorizontal className="h-4 w-4 text-muted-foreground" />
              {t("analytics.funnels.params.title")}
            </CardTitle>
            <CardDescription>{t("analytics.funnels.params.desc")}</CardDescription>
          </div>
          <Badge className="shrink-0 font-mono">
            <Gauge className="h-3 w-3" />
            {t("analytics.funnels.params.liveCalibrated")}
          </Badge>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <ParameterTile
              label={t("analytics.funnels.params.ipDriftLabel")}
              value={`${params.ip_drift.overall.toFixed(2)}×`}
              badge={`n=${params.ip_drift.sample_overall}`}
              badgeVariant="info"
              sub={t("analytics.funnels.params.ipDriftSub", {
                cn: params.ip_drift.cn.toFixed(2),
                cnN: params.ip_drift.sample_cn,
                nonCn: params.ip_drift.non_cn.toFixed(2),
                nonCnN: params.ip_drift.sample_non_cn,
              })}
            />

            <ParameterTile
              label={t("analytics.funnels.params.unregShareLabel")}
              value={`${params.unregistered_share_pct.toFixed(1)}%`}
              badge={t("analytics.funnels.params.osSigninBadge", {
                pct: params.os_signin_penetration_pct.toFixed(1),
              })}
              badgeVariant="violet"
              sub={t("analytics.funnels.params.unregShareSub")}
            />

            <ParameterTile
              label={t("analytics.funnels.params.sameDayMergeLabel")}
              value={`${params.same_day_ip_merge_pct.toFixed(1)}%`}
              badge={`≤ ${params.low_cardinality_ip_max} / IP·d`}
              badgeVariant="default"
              sub={t("analytics.funnels.params.sameDayMergeSub", {
                max: params.low_cardinality_ip_max,
                highFanout: params.high_fanout_ip_days.toLocaleString(),
              })}
            />

            <ParameterTile
              label={t("analytics.funnels.params.crossOverlapLabel")}
              value={`${params.cross_platform_overlap_pct.toFixed(1)}%`}
              badge={`n=${params.cross_platform_sample_ip_days}`}
              badgeVariant="info"
              sub={t("analytics.funnels.params.crossOverlapSub")}
            />

            <ParameterTile
              label={t("analytics.funnels.params.devicesPerUserLabel")}
              value={`${params.avg_devices_per_signed_in_user.toFixed(2)}`}
              badge={t("analytics.funnels.params.pgLinkedBadge", {
                dev: usr.all_time_pg.linked_handheld_devices.toLocaleString(),
                usr: usr.all_time_pg.linked_handheld_users.toLocaleString(),
              })}
              badgeVariant="success"
              sub={t("analytics.funnels.params.devicesPerUserSub")}
            />

            <ParameterTile
              label={t("analytics.funnels.params.retentionLabel")}
              value={
                inst.engaged_installs.multi_day_supported
                  ? `${params.retention_2d_pct.toFixed(1)}%`
                  : `${params.store_engagement_pct.toFixed(1)}%`
              }
              badge={t("analytics.funnels.params.storeEngageBadge", {
                pct: params.store_engagement_pct.toFixed(1),
              })}
              badgeVariant="warning"
              sub={t("analytics.funnels.params.retentionSub", {
                nonRealPct: params.non_real_traffic_pct.toFixed(1),
              })}
            />
          </div>
        </CardContent>
      </Card>

      {/* Daily Trend + Real vs Non-Real Category Breakdown */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
        <Card className="xl:col-span-3">
          <CardHeader>
            <div className="min-w-0">
              <CardTitle>{t("analytics.funnels.trend.title")}</CardTitle>
              <CardDescription>{t("analytics.funnels.trend.desc")}</CardDescription>
            </div>
          </CardHeader>
          <CardContent className="h-64 pt-4">
            {data.daily_trend.length === 0 ? (
              <div className="grid h-full place-items-center text-xs text-muted-foreground">
                {t("analytics.emptyDataset")}
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={data.daily_trend} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="estUsersGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#2563eb" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="#2563eb" stopOpacity={0.01} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                  <XAxis
                    dataKey="day"
                    tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                    tickFormatter={(v: string) => v.slice(5)}
                  />
                  <YAxis width={40} tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} allowDecimals={false} />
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
                    dataKey="est_active_users"
                    name={t("analytics.funnels.trend.estUsers")}
                    stroke="#2563eb"
                    fill="url(#estUsersGrad)"
                    strokeWidth={1.9}
                  />
                  <Area
                    type="monotone"
                    dataKey="anonymous_handhelds"
                    name={t("analytics.funnels.trend.anonHandhelds")}
                    stroke="#7c3aed"
                    fillOpacity={0}
                    strokeWidth={1.6}
                  />
                  <Area
                    type="monotone"
                    dataKey="registered_handhelds"
                    name={t("analytics.funnels.trend.regHandhelds")}
                    stroke="#059669"
                    fillOpacity={0}
                    strokeWidth={1.6}
                  />
                  <Area
                    type="monotone"
                    dataKey="desktop_ips"
                    name={t("analytics.funnels.trend.desktopIps")}
                    stroke="#0284c7"
                    fillOpacity={0}
                    strokeWidth={1.4}
                  />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        <Card className="xl:col-span-2">
          <CardHeader>
            <div className="min-w-0">
              <CardTitle>{t("analytics.funnels.purityTable.title")}</CardTitle>
              <CardDescription>{t("analytics.funnels.purityTable.desc")}</CardDescription>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            {usr.purity.categories.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-muted-foreground">{t("analytics.emptyDataset")}</div>
            ) : (
              <Table embedded>
                <thead>
                  <tr>
                    <Th>{t("analytics.col.category")}</Th>
                    <Th>{t("analytics.funnels.purityTable.kind")}</Th>
                    <Th className="whitespace-nowrap text-right">{t("analytics.col.uniqueIps")}</Th>
                    <Th className="whitespace-nowrap text-right">{t("analytics.col.requests")}</Th>
                  </tr>
                </thead>
                <tbody>
                  {usr.purity.categories.map((c) => (
                    <tr key={c.category} className="hover:bg-muted/50">
                      <Td className="whitespace-nowrap font-medium">{tEnum("agentCat", c.category)}</Td>
                      <Td className="whitespace-nowrap">
                        <Badge variant={c.kind === "real" ? "success" : "warning"}>
                          {c.kind === "real"
                            ? t("analytics.funnels.purityTable.real")
                            : t("analytics.funnels.purityTable.nonReal")}
                        </Badge>
                      </Td>
                      <Td className="tnum whitespace-nowrap text-right">{c.unique_ips.toLocaleString()}</Td>
                      <Td className="tnum whitespace-nowrap text-right font-semibold">
                        {c.requests.toLocaleString()}{" "}
                        <span className="font-normal text-muted-foreground">
                          ({pctStr(c.requests, usr.purity.total_requests)}%)
                        </span>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
