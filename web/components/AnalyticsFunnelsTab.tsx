import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ChevronDown, ChevronRight, SlidersHorizontal } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/primitives";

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
      os_intent_ips?: number;
      desktop_intent_ips?: number;
      cdn_redirect_note: boolean;
    };
    client_reach: {
      total_est_devices: number;
      handheld_devices: number;
      handheld_with_id: number;
      handheld_legacy_no_id: number;
      desktop_est_devices: number;
      desktop_signed_in_est?: number;
      desktop_anon_est?: number;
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
      desktop_windows_retained_est?: number;
      desktop_macos_retained_est?: number;
      retained_devices: number;
      app_active_desktop_est: number;
      desktop_windows_app_est?: number;
      desktop_macos_app_est?: number;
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

interface FunnelStage {
  id: string;
  title: string;
  leftSub: string;
  value: number;
  unit: string;
  color: string;
  highlight?: boolean;
  rightMain: string;
  rightSub: string;
  nextLabel?: string;
  detail: string;
}

function pctStr(part: number, total: number): string {
  if (total <= 0) return "0.0";
  return ((part / total) * 100).toFixed(1);
}

/**
 * Compute smooth, proportional, legible trapezoid widths in [minW, maxW].
 * Uses gentle power compression so large drops remain readable while guaranteeing
 * a visual step-down whenever the numeric value drops.
 */
function computeFunnelWidths(values: number[], maxW: number, minW: number): number[] {
  const peak = Math.max(1, ...values);
  const raw = values.map((v) => {
    if (v <= 0) return minW;
    const ratio = Math.max(0, Math.min(1, v / peak));
    return minW + (maxW - minW) * Math.pow(ratio, 0.42);
  });

  for (let i = 1; i < raw.length; i++) {
    if (values[i]! < values[i - 1]!) {
      raw[i] = Math.min(raw[i]!, raw[i - 1]! - 16);
    } else if (values[i]! === values[i - 1]!) {
      raw[i] = Math.min(raw[i]!, raw[i - 1]!);
    }
    raw[i] = Math.max(minW, raw[i]!);
  }
  return raw;
}

function VisualFunnelSvg({
  stages,
  selectedIdx,
  onSelect,
  ariaLabel,
}: {
  stages: FunnelStage[];
  selectedIdx: number;
  onSelect: (idx: number) => void;
  ariaLabel: string;
}) {
  const W = 580;
  const cx = 286;
  const maxTopW = 236;
  const minW = 98;
  const rowH = 54;
  const gapH = 26;
  const startY = 8;

  const widths = computeFunnelWidths(
    stages.map((s) => s.value),
    maxTopW,
    minW,
  );
  const totalH = startY + stages.length * rowH + Math.max(0, stages.length - 1) * gapH + 10;

  return (
    <svg
      viewBox={`0 0 ${W} ${totalH}`}
      className="block h-auto w-full select-none"
      role="img"
      aria-label={ariaLabel}
    >
      {stages.map((stage, i) => {
        const y1 = startY + i * (rowH + gapH);
        const y2 = y1 + rowH;
        const w1 = widths[i]!;
        const nextW = i < stages.length - 1 ? widths[i + 1]! : Math.max(minW - 12, w1 - 12);
        const w2 = w1 - (w1 - nextW) * 0.45;

        const x1L = cx - w1 / 2;
        const x1R = cx + w1 / 2;
        const x2L = cx - w2 / 2;
        const x2R = cx + w2 / 2;
        const pts = `${x1L.toFixed(1)},${y1} ${x1R.toFixed(1)},${y1} ${x2R.toFixed(1)},${y2} ${x2L.toFixed(1)},${y2}`;

        const midY = y1 + rowH / 2;
        const isSelected = i === selectedIdx;

        let connector: React.ReactNode = null;
        if (i < stages.length - 1) {
          const ny1 = y2 + 2;
          const ny2 = y2 + gapH - 2;
          const nw1 = w2;
          const nw2 = widths[i + 1]!;
          const neckPts = `${(cx - nw1 / 2).toFixed(1)},${ny1} ${(cx + nw1 / 2).toFixed(1)},${ny1} ${(cx + nw2 / 2).toFixed(1)},${ny2} ${(cx - nw2 / 2).toFixed(1)},${ny2}`;
          const pillMidY = y2 + gapH / 2;
          const label = stage.nextLabel ?? "";
          const approxChars = [...label].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 255 ? 1.7 : 1), 0);
          const pillW = Math.min(224, Math.max(108, Math.round(approxChars * 6.4 + 22)));

          connector = (
            <g>
              <polygon points={neckPts} fill="var(--muted)" fillOpacity={0.75} />
              {label && (
                <g>
                  <rect
                    x={(cx - pillW / 2).toFixed(1)}
                    y={(pillMidY - 9.5).toFixed(1)}
                    width={pillW}
                    height={19}
                    rx={9.5}
                    fill="var(--card)"
                    stroke="var(--border)"
                    strokeWidth={1}
                  />
                  <text
                    x={cx}
                    y={(pillMidY + 3.6).toFixed(1)}
                    textAnchor="middle"
                    fontSize={10.5}
                    fontWeight={600}
                    fill="var(--muted-foreground)"
                  >
                    {label}
                  </text>
                </g>
              )}
            </g>
          );
        }

        return (
          <React.Fragment key={stage.id}>
            {connector}
            <g
              role="button"
              tabIndex={0}
              aria-label={`${stage.title}: ${stage.value.toLocaleString()} ${stage.unit}`}
              onMouseEnter={() => onSelect(i)}
              onFocus={() => onSelect(i)}
              onClick={() => onSelect(i)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect(i);
                }
              }}
              className="cursor-pointer transition-opacity duration-150 outline-none"
              style={{ opacity: isSelected ? 1 : 0.9 }}
            >
              <polygon
                points={pts}
                fill={stage.color}
                stroke={isSelected ? "var(--foreground)" : "none"}
                strokeOpacity={isSelected ? 0.45 : 0}
                strokeWidth={isSelected ? 1.8 : 0}
                style={
                  isSelected
                    ? { filter: "brightness(1.06) drop-shadow(0 3px 7px rgba(9, 9, 11, 0.16))" }
                    : undefined
                }
              />

              <text
                x={cx}
                y={(midY + 6).toFixed(1)}
                textAnchor="middle"
                fontSize={19.5}
                fontWeight={800}
                fill="#ffffff"
                className="tnum"
                style={{ textShadow: "0 1px 2px rgba(0, 0, 0, 0.28)" }}
              >
                {stage.value.toLocaleString()}
                {stage.unit ? (
                  <tspan fontSize={11} fontWeight={600} dx={3} fillOpacity={0.92}>
                    {stage.unit}
                  </tspan>
                ) : null}
              </text>

              <text
                x={152}
                y={(midY - 2).toFixed(1)}
                textAnchor="end"
                fontSize={12}
                fontWeight={stage.highlight ? 700 : 600}
                fill="var(--foreground)"
              >
                {stage.title}
              </text>
              <text
                x={152}
                y={(midY + 13).toFixed(1)}
                textAnchor="end"
                fontSize={10.5}
                fill="var(--muted-foreground)"
              >
                {stage.leftSub}
              </text>

              <text
                x={418}
                y={(midY - 2).toFixed(1)}
                textAnchor="start"
                fontSize={11.5}
                fontWeight={600}
                fill="var(--foreground)"
                className="tnum"
              >
                {stage.rightMain}
              </text>
              <text
                x={418}
                y={(midY + 13).toFixed(1)}
                textAnchor="start"
                fontSize={10.5}
                fill="var(--muted-foreground)"
                className="tnum"
              >
                {stage.rightSub}
              </text>
            </g>
          </React.Fragment>
        );
      })}
    </svg>
  );
}

function FunnelDetailFooter({ stages, selectedIdx }: { stages: FunnelStage[]; selectedIdx: number }) {
  return (
    <div className="grid shrink-0 items-center rounded-lg bg-muted/60 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
      {stages.map((stage, i) => (
        <div
          key={stage.id}
          aria-hidden={i !== selectedIdx}
          className={`col-start-1 row-start-1 transition-opacity duration-150 ${
            i === selectedIdx ? "visible opacity-100" : "invisible pointer-events-none select-none opacity-0"
          }`}
        >
          <span className="font-semibold text-foreground">{stage.title}：</span>
          {stage.detail}
        </div>
      ))}
    </div>
  );
}

const NUM_BADGES = ["①", "②", "③", "④", "⑤"];
const numBadge = (idx: number) => NUM_BADGES[idx] ?? `${idx + 1}.`;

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
  const [selectedOsId, setSelectedOsId] = React.useState<string>("os_devices");
  const [selectedDesktopId, setSelectedDesktopId] = React.useState<string>("desktop_devices");
  const [selectedUserId, setSelectedUserId] = React.useState<string>("product_users");
  const [detailsOpen, setDetailsOpen] = React.useState(false);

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
  const reach = inst.client_reach;
  const engaged = inst.engaged_installs;
  const webOnlyRegDelta = Math.max(0, usr.stages.registered_product_users - est.registered_client_users);
  const realUsersTotal = usr.stages.real_product_users;
  const realUsersLow = Math.min(realUsersTotal, est.low + webOnlyRegDelta);
  const realUsersHigh = Math.max(realUsersTotal, est.high + webOnlyRegDelta);

  const handheldTotal = reach.handheld_devices;
  const desktopTotal = reach.desktop_est_devices;
  const desktopSignedIn = typeof reach.desktop_signed_in_est === "number" ? reach.desktop_signed_in_est : 0;
  const desktopAnon =
    typeof reach.desktop_anon_est === "number"
      ? reach.desktop_anon_est
      : Math.max(0, desktopTotal - desktopSignedIn);

  const osIntentIps =
    typeof inst.intent.os_intent_ips === "number"
      ? inst.intent.os_intent_ips
      : Math.max(inst.intent.install_page_ips, inst.intent.direct_os_download_ips);
  const desktopIntentIps =
    typeof inst.intent.desktop_intent_ips === "number"
      ? inst.intent.desktop_intent_ips
      : inst.intent.direct_desktop_download_ips;

  const showOsIntentInFunnel = osIntentIps > 0 && osIntentIps >= handheldTotal;
  const showDesktopIntentInFunnel = desktopIntentIps > 0 && desktopIntentIps >= desktopTotal;

  const desktopAppEst = typeof engaged.app_active_desktop_est === "number" ? engaged.app_active_desktop_est : 0;
  const desktopWinAppEst =
    typeof engaged.desktop_windows_app_est === "number" ? engaged.desktop_windows_app_est : 0;
  const desktopMacAppEst = typeof engaged.desktop_macos_app_est === "number" ? engaged.desktop_macos_app_est : 0;

  const desktopRetEst = typeof engaged.retained_desktop_est === "number" ? engaged.retained_desktop_est : 0;
  const desktopWinRetEst =
    typeof engaged.desktop_windows_retained_est === "number" ? engaged.desktop_windows_retained_est : 0;
  const desktopMacRetEst =
    typeof engaged.desktop_macos_retained_est === "number" ? engaged.desktop_macos_retained_est : 0;

  const winShare = desktopTotal > 0 ? (reach.desktop_windows_est / desktopTotal) * 100 : 0;
  const macShare = desktopTotal > 0 ? (reach.desktop_macos_est / desktopTotal) * 100 : 0;
  const osIdShare = handheldTotal > 0 ? (reach.handheld_with_id / handheldTotal) * 100 : 0;
  const osLegacyShare = handheldTotal > 0 ? (reach.handheld_legacy_no_id / handheldTotal) * 100 : 0;

  const fakeIpPct = Math.max(0, 100 - usr.purity.real_ip_pct);
  const unitDevices = t("analytics.funnels.unit.devices");
  const unitUsers = t("analytics.funnels.unit.users");
  const unitIps = t("analytics.funnels.unit.ips");

  // ── Funnel 1: Handheld (GizletOS) Install Funnel (台) ──
  const osStages: FunnelStage[] = [];
  if (showOsIntentInFunnel) {
    osStages.push({
      id: "os_intent",
      title: `① ${t("analytics.funnels.os.s1Title")}`,
      leftSub: t("analytics.funnels.os.s1Sub"),
      value: osIntentIps,
      unit: unitIps,
      color: "#64748b",
      rightMain: t("analytics.funnels.os.s1RightMain", {
        page: inst.intent.install_page_ips.toLocaleString(),
        dl: inst.intent.direct_os_download_ips.toLocaleString(),
      }),
      rightSub: t("analytics.funnels.install.s1RightSub"),
      nextLabel: t("analytics.funnels.os.s1ToS2", { pct: pctStr(handheldTotal, osIntentIps) }),
      detail: t("analytics.funnels.os.s1Detail", {
        total: osIntentIps.toLocaleString(),
        page: inst.intent.install_page_ips.toLocaleString(),
        dl: inst.intent.direct_os_download_ips.toLocaleString(),
      }),
    });
  }
  const osOff = showOsIntentInFunnel ? 1 : 0;
  const osStage4Val = engaged.multi_day_supported ? engaged.retained_handhelds : engaged.app_installing_handhelds;

  osStages.push(
    {
      id: "os_devices",
      title: `${numBadge(osOff)} ${t("analytics.funnels.os.s2Title")}`,
      leftSub: t("analytics.funnels.os.s2Sub"),
      value: handheldTotal,
      unit: unitDevices,
      color: "#2563eb",
      highlight: true,
      rightMain: t("analytics.funnels.os.s2RightMain", { withId: reach.handheld_with_id.toLocaleString() }),
      rightSub: t("analytics.funnels.os.s2RightSub", {
        legacy: reach.handheld_legacy_no_id.toLocaleString(),
        signin: params.os_signin_penetration_pct.toFixed(0),
      }),
      nextLabel: t("analytics.funnels.os.s2ToS3", { pct: pctStr(engaged.store_engaged_handhelds, handheldTotal) }),
      detail: t("analytics.funnels.os.s2Detail", {
        total: handheldTotal.toLocaleString(),
        withId: reach.handheld_with_id.toLocaleString(),
        legacy: reach.handheld_legacy_no_id.toLocaleString(),
        signin: params.os_signin_penetration_pct.toFixed(1),
      }),
    },
    {
      id: "os_store",
      title: `${numBadge(osOff + 1)} ${t("analytics.funnels.os.s3Title")}`,
      leftSub: t("analytics.funnels.os.s3Sub"),
      value: engaged.store_engaged_handhelds,
      unit: unitDevices,
      color: "#0284c7",
      rightMain: t("analytics.funnels.os.s3RightMain", {
        pct: pctStr(engaged.store_engaged_handhelds, handheldTotal),
      }),
      rightSub: t("analytics.funnels.os.s3RightSub", {
        apps: engaged.app_installing_handhelds.toLocaleString(),
      }),
      nextLabel: engaged.multi_day_supported
        ? engaged.store_engaged_handhelds > 0 && osStage4Val <= engaged.store_engaged_handhelds
          ? t("analytics.funnels.os.s3ToS4MultiDay", {
              pct: pctStr(osStage4Val, engaged.store_engaged_handhelds),
            })
          : t("analytics.funnels.os.s3ToS4MultiDayAlt")
        : engaged.store_engaged_handhelds > 0 && osStage4Val <= engaged.store_engaged_handhelds
          ? t("analytics.funnels.os.s3ToS4Day", {
              pct: pctStr(osStage4Val, engaged.store_engaged_handhelds),
            })
          : t("analytics.funnels.os.s3ToS4DayAlt"),
      detail: t("analytics.funnels.os.s3Detail", {
        store: engaged.store_engaged_handhelds.toLocaleString(),
        apps: engaged.app_installing_handhelds.toLocaleString(),
      }),
    },
    {
      id: "os_retained",
      title: `${numBadge(osOff + 2)} ${
        engaged.multi_day_supported ? t("analytics.funnels.os.s4TitleMultiDay") : t("analytics.funnels.os.s4Title24h")
      }`,
      leftSub: engaged.multi_day_supported
        ? t("analytics.funnels.os.s4SubMultiDay")
        : t("analytics.funnels.os.s4Sub24h"),
      value: osStage4Val,
      unit: unitDevices,
      color: "#0f766e",
      rightMain: engaged.multi_day_supported
        ? t("analytics.funnels.os.s4RightMainMultiDay", { pct: pctStr(osStage4Val, handheldTotal) })
        : t("analytics.funnels.os.s4RightMain24h", { pct: pctStr(osStage4Val, handheldTotal) }),
      rightSub: engaged.multi_day_supported
        ? t("analytics.funnels.os.s4RightSubMultiDay")
        : t("analytics.funnels.os.s4RightSub24h"),
      detail: engaged.multi_day_supported
        ? t("analytics.funnels.os.s4DetailMultiDay", {
            retained: engaged.retained_handhelds.toLocaleString(),
            pct: pctStr(engaged.retained_handhelds, handheldTotal),
          })
        : t("analytics.funnels.os.s4Detail24h", {
            apps: engaged.app_installing_handhelds.toLocaleString(),
          }),
    },
  );

  // ── Funnel 2: Desktop (Windows + macOS) Install Funnel (台) ──
  const desktopStages: FunnelStage[] = [];
  if (showDesktopIntentInFunnel) {
    desktopStages.push({
      id: "desktop_intent",
      title: `① ${t("analytics.funnels.desktop.s1Title")}`,
      leftSub: t("analytics.funnels.desktop.s1Sub"),
      value: desktopIntentIps,
      unit: unitIps,
      color: "#64748b",
      rightMain: t("analytics.funnels.desktop.s1RightMain", {
        dl: inst.intent.direct_desktop_download_ips.toLocaleString(),
      }),
      rightSub: t("analytics.funnels.install.s1RightSub"),
      nextLabel: t("analytics.funnels.desktop.s1ToS2", { pct: pctStr(desktopTotal, desktopIntentIps) }),
      detail: t("analytics.funnels.desktop.s1Detail", {
        total: desktopIntentIps.toLocaleString(),
      }),
    });
  }
  const deskOff = showDesktopIntentInFunnel ? 1 : 0;
  const deskStage4Val = engaged.multi_day_supported ? desktopRetEst : desktopSignedIn;

  desktopStages.push(
    {
      id: "desktop_devices",
      title: `${numBadge(deskOff)} ${t("analytics.funnels.desktop.s2Title")}`,
      leftSub: t("analytics.funnels.desktop.s2Sub"),
      value: desktopTotal,
      unit: unitDevices,
      color: "#4f46e5",
      highlight: true,
      rightMain: t("analytics.funnels.desktop.s2RightMain", {
        win: reach.desktop_windows_est.toLocaleString(),
        mac: reach.desktop_macos_est.toLocaleString(),
      }),
      rightSub: t("analytics.funnels.desktop.s2RightSub", {
        signedIn: desktopSignedIn.toLocaleString(),
        anon: desktopAnon.toLocaleString(),
      }),
      nextLabel: t("analytics.funnels.desktop.s2ToS3", { pct: pctStr(desktopAppEst, desktopTotal) }),
      detail: t("analytics.funnels.desktop.s2Detail", {
        total: desktopTotal.toLocaleString(),
        win: reach.desktop_windows_est.toLocaleString(),
        mac: reach.desktop_macos_est.toLocaleString(),
        signedIn: desktopSignedIn.toLocaleString(),
        anon: desktopAnon.toLocaleString(),
        drift: params.ip_drift.overall.toFixed(2),
      }),
    },
    {
      id: "desktop_active",
      title: `${numBadge(deskOff + 1)} ${t("analytics.funnels.desktop.s3Title")}`,
      leftSub: t("analytics.funnels.desktop.s3Sub"),
      value: desktopAppEst,
      unit: unitDevices,
      color: "#0284c7",
      rightMain: t("analytics.funnels.desktop.s3RightMain", { pct: pctStr(desktopAppEst, desktopTotal) }),
      rightSub: t("analytics.funnels.desktop.s3RightSub", {
        win: desktopWinAppEst.toLocaleString(),
        mac: desktopMacAppEst.toLocaleString(),
      }),
      nextLabel: engaged.multi_day_supported
        ? desktopAppEst > 0 && deskStage4Val <= desktopAppEst
          ? t("analytics.funnels.desktop.s3ToS4MultiDay", { pct: pctStr(deskStage4Val, desktopAppEst) })
          : t("analytics.funnels.desktop.s3ToS4MultiDayAlt")
        : desktopAppEst > 0 && deskStage4Val <= desktopAppEst
          ? t("analytics.funnels.desktop.s3ToS4Day", { pct: pctStr(deskStage4Val, desktopAppEst) })
          : t("analytics.funnels.desktop.s3ToS4DayAlt"),
      detail: t("analytics.funnels.desktop.s3Detail", {
        total: desktopAppEst.toLocaleString(),
        win: desktopWinAppEst.toLocaleString(),
        mac: desktopMacAppEst.toLocaleString(),
      }),
    },
    {
      id: "desktop_retained",
      title: `${numBadge(deskOff + 2)} ${
        engaged.multi_day_supported
          ? t("analytics.funnels.desktop.s4TitleMultiDay")
          : t("analytics.funnels.desktop.s4Title24h")
      }`,
      leftSub: engaged.multi_day_supported
        ? t("analytics.funnels.desktop.s4SubMultiDay")
        : t("analytics.funnels.desktop.s4Sub24h"),
      value: deskStage4Val,
      unit: unitDevices,
      color: "#0f766e",
      rightMain: engaged.multi_day_supported
        ? t("analytics.funnels.desktop.s4RightMainMultiDay", { pct: pctStr(deskStage4Val, desktopTotal) })
        : t("analytics.funnels.desktop.s4RightMain24h", { pct: pctStr(deskStage4Val, desktopTotal) }),
      rightSub: engaged.multi_day_supported
        ? t("analytics.funnels.desktop.s4RightSubMultiDay", {
            win: desktopWinRetEst.toLocaleString(),
            mac: desktopMacRetEst.toLocaleString(),
          })
        : t("analytics.funnels.desktop.s4RightSub24h"),
      detail: engaged.multi_day_supported
        ? t("analytics.funnels.desktop.s4DetailMultiDay", {
            total: desktopRetEst.toLocaleString(),
            win: desktopWinRetEst.toLocaleString(),
            mac: desktopMacRetEst.toLocaleString(),
          })
        : t("analytics.funnels.desktop.s4Detail24h", {
            signedIn: desktopSignedIn.toLocaleString(),
          }),
    },
  );

  // ── Funnel 3: Real & Unregistered User Funnel (人) ──
  const userStages: FunnelStage[] = [
    {
      id: "real_visitors",
      title: `① ${t("analytics.funnels.user.s1Title")}`,
      leftSub: t("analytics.funnels.user.s1Sub"),
      value: usr.stages.real_reach_ips,
      unit: unitIps,
      color: "#475569",
      rightMain: t("analytics.funnels.user.s1RightMain", { pct: usr.purity.real_ip_pct.toFixed(1) }),
      rightSub: t("analytics.funnels.user.s1RightSub"),
      nextLabel:
        usr.stages.real_reach_ips > 0 && usr.stages.real_product_users <= usr.stages.real_reach_ips
          ? t("analytics.funnels.user.s1ToS2", {
              pct: pctStr(usr.stages.real_product_users, usr.stages.real_reach_ips),
            })
          : t("analytics.funnels.user.s1ToS2Alt"),
      detail: t("analytics.funnels.user.s1Detail", {
        real: usr.stages.real_reach_ips.toLocaleString(),
        total: usr.purity.total_ips.toLocaleString(),
        filtered: usr.purity.pure_non_real_ips.toLocaleString(),
        browser: usr.stages.browser_ips.toLocaleString(),
      }),
    },
    {
      id: "product_users",
      title: `② ${t("analytics.funnels.user.s2Title")}`,
      leftSub: t("analytics.funnels.user.s2Sub"),
      value: usr.stages.real_product_users,
      unit: unitUsers,
      color: "#2563eb",
      highlight: true,
      rightMain: t("analytics.funnels.user.s2RightMain", {
        unreg: usr.stages.unregistered_product_users.toLocaleString(),
        pct: usr.stages.unregistered_share_pct.toFixed(1),
      }),
      rightSub: t("analytics.funnels.user.s2RightSub", {
        reg: usr.stages.registered_product_users.toLocaleString(),
        low: realUsersLow.toLocaleString(),
        high: realUsersHigh.toLocaleString(),
      }),
      nextLabel: engaged.multi_day_supported
        ? t("analytics.funnels.user.s2ToS3MultiDay", {
            pct: pctStr(usr.stages.retained_product_users, usr.stages.real_product_users),
          })
        : t("analytics.funnels.user.s2ToS3Day", {
            pct: pctStr(usr.stages.retained_product_users, usr.stages.real_product_users),
          }),
      detail: t("analytics.funnels.user.s2Detail", {
        total: usr.stages.real_product_users.toLocaleString(),
        low: realUsersLow.toLocaleString(),
        high: realUsersHigh.toLocaleString(),
        os: handheldTotal.toLocaleString(),
        desk: desktopTotal.toLocaleString(),
        unregPct: usr.stages.unregistered_share_pct.toFixed(1),
        unreg: usr.stages.unregistered_product_users.toLocaleString(),
        reg: usr.stages.registered_product_users.toLocaleString(),
      }),
    },
    {
      id: "retained_users",
      title: `③ ${
        engaged.multi_day_supported
          ? t("analytics.funnels.user.s3TitleMultiDay")
          : t("analytics.funnels.user.s3Title24h")
      }`,
      leftSub: engaged.multi_day_supported
        ? t("analytics.funnels.user.s3SubMultiDay")
        : t("analytics.funnels.user.s3Sub24h"),
      value: usr.stages.retained_product_users,
      unit: unitUsers,
      color: "#7c3aed",
      rightMain: t("analytics.funnels.user.s3RightMain", {
        unreg: usr.stages.retained_unregistered_users.toLocaleString(),
      }),
      rightSub: t("analytics.funnels.user.s3RightSub", {
        reg: usr.stages.retained_registered_users.toLocaleString(),
      }),
      nextLabel:
        usr.stages.retained_product_users > 0 &&
        usr.stages.registered_active_users <= usr.stages.retained_product_users
          ? t("analytics.funnels.user.s3ToS4Pct", {
              pct: pctStr(usr.stages.registered_active_users, usr.stages.retained_product_users),
            })
          : t("analytics.funnels.user.s3ToS4Alt"),
      detail: t("analytics.funnels.user.s3Detail", {
        total: usr.stages.retained_product_users.toLocaleString(),
        unreg: usr.stages.retained_unregistered_users.toLocaleString(),
        reg: usr.stages.retained_registered_users.toLocaleString(),
      }),
    },
    {
      id: "registered_active",
      title: `④ ${t("analytics.funnels.user.s4Title")}`,
      leftSub: t("analytics.funnels.user.s4Sub"),
      value: usr.stages.registered_active_users,
      unit: unitUsers,
      color: "#059669",
      rightMain: t("analytics.funnels.user.s4RightMainTotal", {
        total: usr.all_time_pg.registered_users.toLocaleString(),
      }),
      rightSub: t("analytics.funnels.user.s4RightSub", {
        newUsers: usr.stages.new_registered_users.toLocaleString(),
      }),
      nextLabel:
        usr.stages.registered_active_users > 0 &&
        usr.stages.engaged_users_in_window <= usr.stages.registered_active_users
          ? t("analytics.funnels.user.s4ToS5Pct", {
              pct: pctStr(usr.stages.engaged_users_in_window, usr.stages.registered_active_users),
            })
          : t("analytics.funnels.user.s4ToS5Alt"),
      detail: t("analytics.funnels.user.s4Detail", {
        active: usr.stages.registered_active_users.toLocaleString(),
        newUsers: usr.stages.new_registered_users.toLocaleString(),
        allTime: usr.all_time_pg.registered_users.toLocaleString(),
        linkedOs: usr.all_time_pg.linked_handheld_users.toLocaleString(),
      }),
    },
    {
      id: "deep_ecosystem",
      title: `⑤ ${t("analytics.funnels.user.s5Title")}`,
      leftSub: t("analytics.funnels.user.s5Sub"),
      value: usr.stages.engaged_users_in_window,
      unit: unitUsers,
      color: "#d97706",
      rightMain:
        usr.stages.registered_active_users > 0 &&
        usr.stages.engaged_users_in_window <= usr.stages.registered_active_users
          ? t("analytics.funnels.user.s5RightMainPct", {
              pct: pctStr(usr.stages.engaged_users_in_window, usr.stages.registered_active_users),
            })
          : t("analytics.funnels.user.s5RightMainAllTime", {
              allTime: usr.all_time_pg.engaged_or_creator_users.toLocaleString(),
            }),
      rightSub: t("analytics.funnels.user.s5RightSub"),
      detail: t("analytics.funnels.user.s5Detail", {
        window: usr.stages.engaged_users_in_window.toLocaleString(),
        allTime: usr.all_time_pg.engaged_or_creator_users.toLocaleString(),
        cloud: usr.all_time_pg.cloud_save_users.toLocaleString(),
        community: usr.all_time_pg.community_users.toLocaleString(),
        creators: usr.all_time_pg.creator_users.toLocaleString(),
      }),
    },
  ];

  const osIdx = Math.max(
    0,
    osStages.findIndex((s) => s.id === selectedOsId),
  );
  const desktopIdx = Math.max(
    0,
    desktopStages.findIndex((s) => s.id === selectedDesktopId),
  );
  const userIdx = Math.max(
    0,
    userStages.findIndex((s) => s.id === selectedUserId),
  );

  const maxCatReq = Math.max(1, ...usr.purity.categories.map((c) => c.requests));

  return (
    <div className="flex flex-col gap-4">
      {/* Compact Scope & Staff Exclusion Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/70 px-3.5 py-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge variant="info" dot>
            {t("analytics.funnels.zeroTelemetryBadge")}
          </Badge>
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
              (
              {t("analytics.funnels.excludedStaffCount", {
                users: usr.purity.excluded_staff_users,
                devices: usr.purity.excluded_staff_devices,
              })}
              )
            </span>
          )}
        </label>
      </div>

      {/* 1. Four Crisp Headline Numbers: Handheld (台) | Desktop (台) | Real Users (人) | Real Traffic (%) */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
        {/* KPI 1: Handheld Installs (GizletOS / 台) */}
        <Card className="border-blue-500/40 bg-gradient-to-b from-blue-500/[0.06] to-card dark:border-blue-400/35 dark:from-blue-500/[0.1]">
          <CardContent className="flex flex-col gap-2 p-4">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-muted-foreground">{t("analytics.funnels.kpi.handheldTitle")}</span>
              <span className="font-mono text-[11px] font-semibold text-blue-600 dark:text-blue-400">GizletOS</span>
            </div>
            <div className="flex items-baseline gap-1.5">
              <span className="tnum text-3xl font-bold tracking-tight">{handheldTotal.toLocaleString()}</span>
              <span className="text-xs font-medium text-muted-foreground">{unitDevices}</span>
            </div>
            <div className="truncate text-xs text-muted-foreground tnum">
              {engaged.multi_day_supported
                ? t("analytics.funnels.kpi.handheldSubMultiDay", {
                    withId: reach.handheld_with_id.toLocaleString(),
                    retained: engaged.retained_handhelds.toLocaleString(),
                  })
                : t("analytics.funnels.kpi.handheldSub24h", {
                    withId: reach.handheld_with_id.toLocaleString(),
                    store: engaged.store_engaged_handhelds.toLocaleString(),
                  })}
            </div>
            <div className="mt-0.5 flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-muted">
              <div className="h-full rounded-full bg-blue-600" style={{ width: `${osIdShare}%` }} />
              <div className="h-full rounded-full bg-sky-400" style={{ width: `${osLegacyShare}%` }} />
            </div>
          </CardContent>
        </Card>

        {/* KPI 2: Desktop Installs (Win + Mac / 台) */}
        <Card className="border-indigo-500/35 bg-gradient-to-b from-indigo-500/[0.05] to-card dark:border-indigo-400/30 dark:from-indigo-500/[0.09]">
          <CardContent className="flex flex-col gap-2 p-4">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-muted-foreground">{t("analytics.funnels.kpi.desktopTitle")}</span>
              <span className="font-mono text-[11px] font-semibold text-indigo-600 dark:text-indigo-400">
                Win + Mac
              </span>
            </div>
            <div className="flex items-baseline gap-1.5">
              <span className="tnum text-3xl font-bold tracking-tight">{desktopTotal.toLocaleString()}</span>
              <span className="text-xs font-medium text-muted-foreground">{unitDevices}</span>
            </div>
            <div className="truncate text-xs text-muted-foreground tnum">
              {t("analytics.funnels.kpi.desktopSub", {
                win: reach.desktop_windows_est.toLocaleString(),
                mac: reach.desktop_macos_est.toLocaleString(),
              })}
            </div>
            <div className="mt-0.5 flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-muted">
              <div className="h-full rounded-full bg-sky-500" style={{ width: `${winShare}%` }} />
              <div className="h-full rounded-full bg-indigo-500" style={{ width: `${macShare}%` }} />
            </div>
          </CardContent>
        </Card>

        {/* KPI 3: Real Unique Users (People / 人) */}
        <Card>
          <CardContent className="flex flex-col gap-2 p-4">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-muted-foreground">{t("analytics.funnels.kpi.uniqueUsers")}</span>
              <span className="font-mono text-[11px] text-muted-foreground">
                {t("analytics.funnels.kpi.usersRange", {
                  low: realUsersLow.toLocaleString(),
                  high: realUsersHigh.toLocaleString(),
                })}
              </span>
            </div>
            <div className="flex items-baseline gap-1.5">
              <span className="tnum text-3xl font-bold tracking-tight">{realUsersTotal.toLocaleString()}</span>
              <span className="text-xs font-medium text-muted-foreground">{unitUsers}</span>
            </div>
            <div className="truncate text-xs text-muted-foreground tnum">
              {t("analytics.funnels.kpi.usersSplitSub", {
                unreg: usr.stages.unregistered_product_users.toLocaleString(),
                pct: usr.stages.unregistered_share_pct.toFixed(0),
                reg: usr.stages.registered_product_users.toLocaleString(),
              })}
            </div>
            <div className="mt-0.5 flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-violet-600"
                style={{ width: `${Math.min(100, Math.max(0, usr.stages.unregistered_share_pct))}%` }}
              />
              <div
                className="h-full rounded-full bg-emerald-500"
                style={{ width: `${Math.min(100, Math.max(0, 100 - usr.stages.unregistered_share_pct))}%` }}
              />
            </div>
          </CardContent>
        </Card>

        {/* KPI 4: Real vs Automated Traffic Share */}
        <Card>
          <CardContent className="flex flex-col gap-2 p-4">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-muted-foreground">{t("analytics.funnels.kpi.realTrafficTitle")}</span>
            </div>
            <div className="flex items-baseline gap-1.5">
              <span className="tnum text-3xl font-bold tracking-tight">{usr.purity.real_ip_pct.toFixed(1)}%</span>
            </div>
            <div className="truncate text-xs text-muted-foreground tnum">
              {t("analytics.funnels.kpi.realTrafficSub", {
                fake: usr.purity.pure_non_real_ips.toLocaleString(),
              })}
            </div>
            <div className="mt-0.5 flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-emerald-500"
                style={{ width: `${Math.min(100, Math.max(0, usr.purity.real_ip_pct))}%` }}
              />
              <div
                className="h-full rounded-full bg-amber-500"
                style={{ width: `${Math.min(100, Math.max(0, fakeIpPct))}%` }}
              />
            </div>
          </CardContent>
        </Card>
      </div>

      {/* 2. Row 1: Two Separate Install Funnels — Handheld (台) & Desktop (台) */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {/* Funnel 1: Handheld Installs (GizletOS / 台) */}
        <Card className="flex flex-col">
          <CardHeader className="pb-2">
            <div className="min-w-0">
              <CardTitle>{t("analytics.funnels.os.title")}</CardTitle>
              <CardDescription>{t("analytics.funnels.os.desc")}</CardDescription>
            </div>
          </CardHeader>

          {!showOsIntentInFunnel && (
            <div className="mx-4 mb-1 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border bg-muted/40 px-3 py-2 text-xs">
              <span className="text-muted-foreground">
                {t("analytics.funnels.os.intentStrip", {
                  total: osIntentIps.toLocaleString(),
                  page: inst.intent.install_page_ips.toLocaleString(),
                  dl: inst.intent.direct_os_download_ips.toLocaleString(),
                })}
              </span>
              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                {t("analytics.funnels.install.s1RightSub")}
              </span>
            </div>
          )}

          <CardContent className="flex flex-1 flex-col justify-between gap-3 pt-2">
            <div className="overflow-hidden">
              <VisualFunnelSvg
                stages={osStages}
                selectedIdx={osIdx}
                onSelect={(idx) => setSelectedOsId(osStages[idx]!.id)}
                ariaLabel={t("analytics.funnels.os.title")}
              />
            </div>
            <FunnelDetailFooter stages={osStages} selectedIdx={osIdx} />
          </CardContent>
        </Card>

        {/* Funnel 2: Desktop Installs (Windows + macOS / 台) */}
        <Card className="flex flex-col">
          <CardHeader className="pb-2">
            <div className="min-w-0">
              <CardTitle>{t("analytics.funnels.desktop.title")}</CardTitle>
              <CardDescription>{t("analytics.funnels.desktop.desc")}</CardDescription>
            </div>
          </CardHeader>

          {!showDesktopIntentInFunnel && (
            <div className="mx-4 mb-1 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border bg-muted/40 px-3 py-2 text-xs">
              <span className="text-muted-foreground">
                {t("analytics.funnels.desktop.intentStrip", {
                  total: desktopIntentIps.toLocaleString(),
                })}
              </span>
              <span className="text-[11px] text-amber-700 dark:text-amber-400">
                {t("analytics.funnels.install.s1RightSub")}
              </span>
            </div>
          )}

          <CardContent className="flex flex-1 flex-col justify-between gap-3 pt-2">
            <div className="overflow-hidden">
              <VisualFunnelSvg
                stages={desktopStages}
                selectedIdx={desktopIdx}
                onSelect={(idx) => setSelectedDesktopId(desktopStages[idx]!.id)}
                ariaLabel={t("analytics.funnels.desktop.title")}
              />
            </div>
            <FunnelDetailFooter stages={desktopStages} selectedIdx={desktopIdx} />
          </CardContent>
        </Card>
      </div>

      {/* 3. Row 2: Funnel 3 (Real Users / 人) + Dedicated Calibration Parameters */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Funnel 3: Real & Unregistered User Funnel */}
        <Card className="flex flex-col xl:col-span-7">
          <CardHeader className="pb-2">
            <div className="min-w-0">
              <CardTitle>{t("analytics.funnels.user.title")}</CardTitle>
              <CardDescription>{t("analytics.funnels.user.desc")}</CardDescription>
            </div>
          </CardHeader>

          <div className="mx-4 mb-1 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border bg-muted/40 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
              <span>{t("analytics.funnels.user.gateTotal", { total: usr.purity.total_ips.toLocaleString() })}</span>
              <span>→</span>
              <span className="inline-flex items-center rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-400 tnum">
                {t("analytics.funnels.user.gateStripped", {
                  fake: usr.purity.pure_non_real_ips.toLocaleString(),
                  pct: fakeIpPct.toFixed(1),
                })}
              </span>
            </div>
            <span className="tnum font-semibold text-emerald-600 dark:text-emerald-400">
              {t("analytics.funnels.user.gateReal", { real: usr.purity.real_ips.toLocaleString() })}
            </span>
          </div>

          <CardContent className="flex flex-1 flex-col justify-between gap-3 pt-2">
            <div className="overflow-hidden">
              <VisualFunnelSvg
                stages={userStages}
                selectedIdx={userIdx}
                onSelect={(idx) => setSelectedUserId(userStages[idx]!.id)}
                ariaLabel={t("analytics.funnels.user.title")}
              />
            </div>
            <FunnelDetailFooter stages={userStages} selectedIdx={userIdx} />
          </CardContent>
        </Card>

        {/* Calibration Parameters (2x2 clean grid + PG truth & dedup recap) */}
        <Card className="flex flex-col overflow-hidden xl:col-span-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <SlidersHorizontal className="h-3.5 w-3.5 text-muted-foreground" />
              {t("analytics.funnels.params.title")}
            </h3>
            <span className="text-[11px] text-muted-foreground">{t("analytics.funnels.params.subtitle")}</span>
          </div>

          <div className="grid flex-1 grid-cols-1 divide-y divide-border sm:grid-cols-2 sm:divide-y-0">
            <div
              className="flex flex-col justify-center gap-1.5 p-4 transition-colors hover:bg-muted/40 sm:border-b sm:border-r sm:border-border"
              title={t("analytics.funnels.params.ipDriftHint")}
            >
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{t("analytics.funnels.params.ipDriftLabel")}</span>
                <span className="font-mono text-[11px]">k</span>
              </div>
              <div className="tnum font-mono text-2xl font-bold tracking-tight text-foreground">
                {params.ip_drift.overall.toFixed(2)}×
              </div>
              <div className="tnum text-[11px] text-muted-foreground">
                {t("analytics.funnels.params.ipDriftShort", {
                  cn: params.ip_drift.cn.toFixed(2),
                  nonCn: params.ip_drift.non_cn.toFixed(2),
                })}
              </div>
            </div>

            <div
              className="flex flex-col justify-center gap-1.5 p-4 transition-colors hover:bg-muted/40 sm:border-b sm:border-border"
              title={t("analytics.funnels.params.unregShareHint")}
            >
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{t("analytics.funnels.params.unregShareLabel")}</span>
              </div>
              <div className="tnum font-mono text-2xl font-bold tracking-tight text-foreground">
                {params.unregistered_share_pct.toFixed(1)}%
              </div>
              <div className="tnum text-[11px] text-muted-foreground">
                {t("analytics.funnels.params.unregShareShort", {
                  osSignin: params.os_signin_penetration_pct.toFixed(1),
                })}
              </div>
            </div>

            <div
              className="flex flex-col justify-center gap-1.5 p-4 transition-colors hover:bg-muted/40 sm:border-r sm:border-border"
              title={t("analytics.funnels.params.sameDayMergeHint", { max: params.low_cardinality_ip_max })}
            >
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{t("analytics.funnels.params.sameDayMergeLabel")}</span>
              </div>
              <div className="tnum font-mono text-2xl font-bold tracking-tight text-foreground">
                {params.same_day_ip_merge_pct.toFixed(1)}%
              </div>
              <div className="tnum text-[11px] text-muted-foreground">
                {t("analytics.funnels.params.sameDayMergeShort", {
                  highFanout: params.high_fanout_ip_days.toLocaleString(),
                  overlap: params.cross_platform_overlap_pct.toFixed(0),
                })}
              </div>
            </div>

            <div
              className="flex flex-col justify-center gap-1.5 p-4 transition-colors hover:bg-muted/40"
              title={t("analytics.funnels.params.nonRealHint")}
            >
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{t("analytics.funnels.params.nonRealLabel")}</span>
              </div>
              <div className="tnum font-mono text-2xl font-bold tracking-tight text-foreground">
                {fakeIpPct.toFixed(1)}%
              </div>
              <div className="tnum text-[11px] text-muted-foreground">
                {t("analytics.funnels.params.nonRealShort", {
                  fakeIps: usr.purity.pure_non_real_ips.toLocaleString(),
                  reqPct: params.non_real_traffic_pct.toFixed(1),
                })}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-1.5 border-t border-border bg-muted/40 px-4 py-3 text-xs text-muted-foreground">
            <div className="tnum">
              <span className="font-semibold text-foreground">{t("analytics.funnels.params.dedupSummaryLabel")}：</span>
              {t("analytics.funnels.params.dedupSummary", {
                os: handheldTotal.toLocaleString(),
                desk: desktopTotal.toLocaleString(),
                users: est.recommended.toLocaleString(),
                low: est.low.toLocaleString(),
                high: est.high.toLocaleString(),
              })}
            </div>
            <div className="tnum">
              <span className="font-semibold text-foreground">{t("analytics.funnels.params.pgSummaryLabel")}：</span>
              {t("analytics.funnels.params.pgSummary", {
                total: usr.all_time_pg.registered_users.toLocaleString(),
                active: usr.stages.registered_active_users.toLocaleString(),
                os: usr.all_time_pg.linked_handheld_users.toLocaleString(),
                desk: usr.all_time_pg.desktop_signed_in_users.toLocaleString(),
              })}
            </div>
          </div>
        </Card>
      </div>

      {/* 4. Optional Collapsible Trend & Traffic Purity Drawer (Collapsed by Default) */}
      <Card className="overflow-hidden">
        <button
          type="button"
          onClick={() => setDetailsOpen((v) => !v)}
          aria-expanded={detailsOpen}
          className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-xs font-semibold text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
        >
          <span className="flex items-center gap-1.5">
            {detailsOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            {t("analytics.funnels.drawer.toggle")}
          </span>
          <span className="font-mono text-[11px] font-normal">
            {detailsOpen ? t("analytics.funnels.drawer.collapse") : t("analytics.funnels.drawer.expand")}
          </span>
        </button>

        {detailsOpen && (
          <div className="grid grid-cols-1 gap-5 border-t border-border p-4 xl:grid-cols-5">
            <div className="xl:col-span-3">
              <div className="mb-2 text-xs font-semibold text-foreground">{t("analytics.funnels.trend.title")}</div>
              <div className="h-56">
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
                      <YAxis
                        width={38}
                        tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                        allowDecimals={false}
                      />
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
                        strokeWidth={1.5}
                      />
                      <Area
                        type="monotone"
                        dataKey="registered_handhelds"
                        name={t("analytics.funnels.trend.regHandhelds")}
                        stroke="#059669"
                        fillOpacity={0}
                        strokeWidth={1.5}
                      />
                      <Area
                        type="monotone"
                        dataKey="desktop_ips"
                        name={t("analytics.funnels.trend.desktopIps")}
                        stroke="#0284c7"
                        fillOpacity={0}
                        strokeWidth={1.3}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                )}
              </div>
            </div>

            <div className="xl:col-span-2">
              <div className="mb-2.5 text-xs font-semibold text-foreground">
                {t("analytics.funnels.purityTable.title")}
              </div>
              {usr.purity.categories.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">{t("analytics.emptyDataset")}</div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {usr.purity.categories.map((c) => {
                    const widthPct = Math.max(3, (c.requests / maxCatReq) * 100);
                    return (
                      <div key={c.category} className="grid grid-cols-[minmax(0,116px)_1fr_auto] items-center gap-2.5 text-xs">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">{tEnum("agentCat", c.category)}</span>
                          <span
                            className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                              c.kind === "real"
                                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                                : "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                            }`}
                          >
                            {c.kind === "real"
                              ? t("analytics.funnels.purityTable.real")
                              : t("analytics.funnels.purityTable.nonReal")}
                          </span>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-muted">
                          <div
                            className={`h-full rounded-full ${c.kind === "real" ? "bg-emerald-500" : "bg-amber-500"}`}
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>
                        <div className="tnum shrink-0 text-right text-[11px] text-muted-foreground">
                          {c.unique_ips.toLocaleString()} IP · {pctStr(c.requests, usr.purity.total_requests)}%
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
