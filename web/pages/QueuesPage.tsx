import * as React from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, ChevronRight, Cpu, ExternalLink, RefreshCw, ShieldCheck, Sparkles, UploadCloud, Workflow } from "lucide-react";
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, NativeSelect } from "@/components/ui/input";
import { Table, Tabs, TabsContent, TabsList, TabsTrigger, Td, Th } from "@/components/ui/primitives";
import { QualityJobsPanel, QualityOverviewPanel } from "@/pages/QualityPage";

type QueueId = "mirror" | "scan" | "firefly" | "deep_ai" | "device_perf";
type QueueTab = "overview" | QueueId | "quality";

interface QueueTaskItem {
  id: string;
  repo: string;
  tag: string;
  file: string | null;
  status: string;
  stage: string | null;
  attempts: number;
  worker_id: string | null;
  error: string | null;
  updated_at: string;
  available_at: string | null;
  lease_expires_at: string | null;
  stuck: boolean;
}

interface QueueStatus {
  id: QueueId;
  mode: "push" | "pull";
  queue_name: string;
  queued: number;
  running: number;
  retry: number;
  backlog: number;
  stuck: number;
  failed_24h: number;
  completed_24h: number;
  oldest_queued_at: string | null;
  active_jobs: QueueTaskItem[];
}

interface QueueThroughputPoint {
  hour: string;
  mirror: number;
  scan: number;
  firefly: number;
  deep_ai: number;
  device_perf: number;
  failed: number;
}

interface QueuesResponse {
  generated_at: string;
  queues: QueueStatus[];
  throughput_24h?: QueueThroughputPoint[];
}

interface MirrorRecord {
  repo: string;
  tag: string;
  revision: number;
  status: string;
  source: string;
  error: string | null;
  warnings: string[];
  mirrored: boolean;
  scan: string | null;
  updated_at: string;
  stuck: boolean;
}

interface ScanFinding {
  package_file?: string;
  engine?: string;
  rule?: string;
  severity?: string;
  inner_path?: string;
}

interface ScanReport {
  engine?: string;
  defs_version?: string;
  duration_ms?: number;
  files_scanned?: number;
  squashfs_unpacked?: number;
  scanned_at?: string;
  cached?: boolean;
  findings?: ScanFinding[];
}

interface ScanRecord {
  id: string;
  seq: number;
  repo: string;
  tag: string;
  revision: number;
  mode: string;
  status: string;
  stage: string | null;
  attempts: number;
  worker_id: string | null;
  defs_version: string | null;
  error: string | null;
  report: ScanReport | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
  available_at: string | null;
  lease_expires_at: string | null;
  stuck: boolean;
}

const QUEUE_ICONS: Record<QueueId, React.ComponentType<{ className?: string }>> = {
  mirror: UploadCloud,
  scan: ShieldCheck,
  firefly: Sparkles,
  deep_ai: Workflow,
  device_perf: Cpu,
};

const QUEUE_COLORS: Record<QueueId, string> = {
  mirror: "#3b82f6",
  scan: "#10b981",
  firefly: "#8b5cf6",
  deep_ai: "#f59e0b",
  device_perf: "#06b6d4",
};

const FAILED_COLOR = "#ef4444";

function formatLocalHour(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16);
  return `${String(d.getHours()).padStart(2, "0")}:00`;
}

function formatLocalHourLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:00`;
}

function queueHealth(q: QueueStatus): { key: "stuck" | "backlog" | "active" | "idle"; variant: "destructive" | "warning" | "info" | "success" } {
  if (q.stuck > 0) return { key: "stuck", variant: "destructive" };
  if (q.backlog > 0) return { key: "backlog", variant: "warning" };
  if (q.queued > 0 || q.running > 0 || q.retry > 0) return { key: "active", variant: "info" };
  return { key: "idle", variant: "success" };
}

function taskTone(status: string, stuck?: boolean): "destructive" | "warning" | "info" | "success" | "default" {
  if (stuck || status === "quarantined" || status === "infected" || status === "failed") return "destructive";
  if (status === "complete" || status === "ready") return "success";
  if (status === "retry" || status === "pending" || status === "queued") return "warning";
  if (["running", "mirroring", "checking", "scanning"].includes(status)) return "info";
  return "default";
}

function scanBadgeTone(scan: string | null): "success" | "warning" | "destructive" | "outline" {
  if (scan === "clean") return "success";
  if (scan === "review") return "warning";
  if (scan === "infected") return "destructive";
  return "outline";
}

function formatDurationMs(ms?: number) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function QueuesPage({ session }: { session: SessionInfo }) {
  const { locale, t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();

  const allowedTabs = React.useMemo<QueueTab[]>(() => {
    const list: QueueTab[] = ["overview"];
    if (session.abilities.releases_read) list.push("mirror", "scan");
    if (session.abilities.quality) list.push("firefly", "deep_ai", "device_perf", "quality");
    return list;
  }, [session.abilities.releases_read, session.abilities.quality]);

  const rawTab = searchParams.get("tab") ?? "overview";
  const activeTab: QueueTab = (allowedTabs as string[]).includes(rawTab) ? (rawTab as QueueTab) : "overview";

  const selectTab = React.useCallback(
    (tab: QueueTab) => {
      const next = new URLSearchParams(searchParams);
      if (tab === "overview") next.delete("tab");
      else next.set("tab", tab);
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  const query = useQuery({
    queryKey: ["ops-queues"],
    queryFn: () => apiFetch<QueuesResponse>("/api/v1/ops/queues"),
    refetchInterval: (state) => {
      const hasActive = state.state.data?.queues.some((q) => q.queued > 0 || q.running > 0 || q.retry > 0 || q.backlog > 0);
      return hasActive ? 5_000 : 15_000;
    },
  });

  const hasData = Boolean(query.data);
  const queues = query.data?.queues ?? [];
  const visibleQueues = React.useMemo(
    () => queues.filter((q) => (allowedTabs as string[]).includes(q.id)),
    [queues, allowedTabs],
  );
  const queueById = React.useMemo(() => new Map(queues.map((q) => [q.id, q])), [queues]);
  const totals = React.useMemo(
    () =>
      visibleQueues.reduce(
        (acc, q) => ({
          queued: acc.queued + q.queued,
          running: acc.running + q.running,
          retry: acc.retry + q.retry,
          backlog: acc.backlog + q.backlog,
          stuck: acc.stuck + q.stuck,
          completed_24h: acc.completed_24h + q.completed_24h,
          failed_24h: acc.failed_24h + q.failed_24h,
        }),
        { queued: 0, running: 0, retry: 0, backlog: 0, stuck: 0, completed_24h: 0, failed_24h: 0 },
      ),
    [visibleQueues],
  );

  const visibleQueueIds = React.useMemo(() => visibleQueues.map((q) => q.id), [visibleQueues]);
  const throughputData = React.useMemo(() => query.data?.throughput_24h ?? [], [query.data?.throughput_24h]);
  const hasFailedInChart = React.useMemo(
    () => throughputData.some((pt) => pt.failed > 0),
    [throughputData],
  );
  const hasHourlyActivity = React.useMemo(
    () => throughputData.some((pt) => pt.failed > 0 || visibleQueueIds.some((id) => pt[id] > 0)),
    [throughputData, visibleQueueIds],
  );
  const volumeData = React.useMemo(
    () =>
      visibleQueues.map((q) => ({
        id: q.id,
        label: t(`queues.tab.${q.id}`),
        completed: q.completed_24h,
        failed: q.failed_24h,
        color: QUEUE_COLORS[q.id],
      })),
    [visibleQueues, t],
  );
  const hasVolumeFailures = React.useMemo(() => volumeData.some((d) => d.failed > 0), [volumeData]);
  const maxQueueVolume = React.useMemo(
    () => Math.max(1, ...visibleQueues.map((q) => q.completed_24h + q.failed_24h)),
    [visibleQueues],
  );

  const activeTasks = React.useMemo(() => {
    const list: (QueueTaskItem & { queue_id: QueueId; queue_name: string })[] = [];
    for (const q of visibleQueues) {
      for (const task of q.active_jobs) {
        list.push({ ...task, queue_id: q.id, queue_name: q.queue_name });
      }
    }
    return list;
  }, [visibleQueues]);

  const inFlightTotal = totals.queued + totals.running + totals.retry;
  const hasAlert = totals.stuck > 0 || totals.backlog > 0 || totals.failed_24h > 0;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1 className="text-lg font-bold leading-snug tracking-tight">{t("queues.title")}</h1>
          <p className="max-w-3xl text-xs leading-relaxed text-muted-foreground">{t("queues.subtitleUnified")}</p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="font-mono">
            {query.data?.generated_at ? formatRelative(query.data.generated_at, locale) : "—"}
          </Badge>
          <Button variant="outline" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}>
            <RefreshCw className="h-3.5 w-3.5" /> {t("queues.refresh")}
          </Button>
        </div>
      </div>

      {query.isError && (
        <Card className="border-destructive/50 bg-destructive/5">
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs">
            <div className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                {hasData ? t("queues.errorStale") : t("queues.errorInitial")}
                {query.error instanceof Error && query.error.message ? ` (${query.error.message})` : ""}
              </span>
            </div>
            <Button variant="outline" size="sm" onClick={() => void query.refetch()} disabled={query.isFetching}>
              <RefreshCw className="h-3.5 w-3.5" /> {t("queues.refresh")}
            </Button>
          </CardContent>
        </Card>
      )}

      <Tabs value={activeTab} onValueChange={(v) => selectTab(v as QueueTab)} className="flex flex-col gap-4">
        <TabsList>
          {allowedTabs.map((tab) => {
            const q = tab === "overview" || tab === "quality" ? undefined : queueById.get(tab);
            const pendingCount = q ? q.queued + q.running + q.retry : 0;
            const hasAlert = Boolean(q && (q.stuck > 0 || q.backlog > 0));
            return (
              <TabsTrigger key={tab} value={tab} className="gap-1.5">
                <span>{t(`queues.tab.${tab}`)}</span>
                {pendingCount > 0 && (
                  <Badge
                    variant={hasAlert ? "destructive" : "warning"}
                    className="h-4 min-w-4 justify-center px-1 py-0 font-mono text-[10px]"
                  >
                    {pendingCount}
                  </Badge>
                )}
              </TabsTrigger>
            );
          })}
        </TabsList>

        <TabsContent value="overview" className="flex flex-col gap-5">
          {!hasData && query.isError ? null : (
            <>
              <div
                className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-xs ${
                  hasAlert
                    ? totals.stuck > 0 || totals.failed_24h > 0
                      ? "border-destructive/40 bg-destructive/5"
                      : "border-amber-500/40 bg-amber-500/5"
                    : inFlightTotal > 0
                      ? "border-blue-500/40 bg-blue-500/5"
                      : "border-emerald-500/30 bg-emerald-500/5"
                }`}
              >
                <div className="flex items-center gap-2 font-medium">
                  {hasAlert ? (
                    <AlertTriangle
                      className={`h-4 w-4 shrink-0 ${
                        totals.stuck > 0 || totals.failed_24h > 0 ? "text-destructive" : "text-amber-600 dark:text-amber-400"
                      }`}
                    />
                  ) : (
                    <CheckCircle2
                      className={`h-4 w-4 shrink-0 ${inFlightTotal > 0 ? "text-blue-600 dark:text-blue-400" : "text-emerald-600 dark:text-emerald-400"}`}
                    />
                  )}
                  <span>
                    {hasAlert
                      ? t("queues.overview.alertSummary", { count: visibleQueues.length })
                      : inFlightTotal > 0
                        ? t("queues.overview.activeSummary", { count: visibleQueues.length, active: inFlightTotal })
                        : t("queues.overview.allIdle", { count: visibleQueues.length })}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                  <Badge variant="success" className="tnum">
                    {t("queues.overview.completed24h", { n: totals.completed_24h })}
                  </Badge>
                  {totals.queued > 0 && (
                    <Badge variant="warning" className="tnum">
                      {t("queues.overview.queuedChip", { n: totals.queued })}
                    </Badge>
                  )}
                  {totals.running > 0 && (
                    <Badge variant="info" className="tnum">
                      {t("queues.overview.runningChip", { n: totals.running })}
                    </Badge>
                  )}
                  {totals.retry > 0 && (
                    <Badge variant="warning" className="tnum">
                      {t("queues.overview.retryChip", { n: totals.retry })}
                    </Badge>
                  )}
                  {totals.backlog > 0 && (
                    <Badge variant="warning" className="tnum">
                      {t("queues.overview.backlogChip", { n: totals.backlog })}
                    </Badge>
                  )}
                  {totals.stuck > 0 && (
                    <Badge variant="destructive" className="tnum">
                      {t("queues.overview.stuckChip", { n: totals.stuck })}
                    </Badge>
                  )}
                  {totals.failed_24h > 0 && (
                    <Badge variant="destructive" className="tnum">
                      {t("queues.overview.failed24h", { n: totals.failed_24h })}
                    </Badge>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
                <Card className="xl:col-span-2">
                  <CardHeader className="pb-2">
                    <div className="min-w-0">
                      <CardTitle>{t("queues.overview.hourlyTitle")}</CardTitle>
                      <CardDescription>{t("queues.overview.hourlyDesc")}</CardDescription>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                      {visibleQueueIds.map((id) => (
                        <span key={id} className="inline-flex items-center gap-1.5">
                          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: QUEUE_COLORS[id] }} />
                          <span>{t(`queues.tab.${id}`)}</span>
                        </span>
                      ))}
                      {hasFailedInChart && (
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: FAILED_COLOR }} />
                          <span>{t("queues.overview.failedSeries")}</span>
                        </span>
                      )}
                    </div>
                  </CardHeader>
                  <CardContent className="h-64 pt-2">
                    {query.isLoading ? (
                      <div className="grid h-full place-items-center text-xs text-muted-foreground">{t("queues.loading")}</div>
                    ) : !hasHourlyActivity ? (
                      <div className="grid h-full place-items-center text-xs text-muted-foreground">
                        {t("queues.overview.noThroughput")}
                      </div>
                    ) : (
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={throughputData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" vertical={false} />
                          <XAxis
                            dataKey="hour"
                            tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                            tickFormatter={formatLocalHour}
                            minTickGap={24}
                            axisLine={false}
                            tickLine={false}
                          />
                          <YAxis
                            width={32}
                            tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                            allowDecimals={false}
                            axisLine={false}
                            tickLine={false}
                          />
                          <Tooltip
                            cursor={{ fill: "var(--muted)", opacity: 0.45 }}
                            labelFormatter={(label) => formatLocalHourLabel(String(label))}
                            contentStyle={{
                              backgroundColor: "var(--popover)",
                              border: "1px solid var(--border)",
                              borderRadius: "6px",
                              fontSize: "11px",
                            }}
                            labelStyle={{ color: "var(--popover-foreground)", fontWeight: 600, marginBottom: 4 }}
                            itemStyle={{ color: "var(--popover-foreground)" }}
                          />
                          {visibleQueueIds.map((id) => (
                            <Bar
                              key={id}
                              dataKey={id}
                              stackId="throughput"
                              name={t(`queues.name.${id}`)}
                              fill={QUEUE_COLORS[id]}
                              maxBarSize={26}
                            />
                          ))}
                          {hasFailedInChart && (
                            <Bar
                              dataKey="failed"
                              stackId="throughput"
                              name={t("queues.overview.failedSeries")}
                              fill={FAILED_COLOR}
                              maxBarSize={26}
                            />
                          )}
                        </BarChart>
                      </ResponsiveContainer>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <div className="min-w-0">
                      <CardTitle>{t("queues.overview.volumeTitle")}</CardTitle>
                      <CardDescription>{t("queues.overview.volumeDesc")}</CardDescription>
                    </div>
                  </CardHeader>
                  <CardContent className="h-64 pt-2">
                    {query.isLoading ? (
                      <div className="grid h-full place-items-center text-xs text-muted-foreground">{t("queues.loading")}</div>
                    ) : (
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart
                          data={volumeData}
                          layout="vertical"
                          margin={{ top: 8, right: 16, left: 4, bottom: 0 }}
                        >
                          <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" horizontal={false} />
                          <XAxis
                            type="number"
                            tick={{ fontSize: 10, fill: "var(--muted-foreground)" }}
                            allowDecimals={false}
                            axisLine={false}
                            tickLine={false}
                          />
                          <YAxis
                            type="category"
                            dataKey="label"
                            width={78}
                            tick={{ fontSize: 11, fill: "var(--foreground)" }}
                            axisLine={false}
                            tickLine={false}
                          />
                          <Tooltip
                            cursor={{ fill: "var(--muted)", opacity: 0.45 }}
                            contentStyle={{
                              backgroundColor: "var(--popover)",
                              border: "1px solid var(--border)",
                              borderRadius: "6px",
                              fontSize: "11px",
                            }}
                            labelStyle={{ color: "var(--popover-foreground)", fontWeight: 600, marginBottom: 4 }}
                            itemStyle={{ color: "var(--popover-foreground)" }}
                          />
                          <Bar
                            dataKey="completed"
                            stackId="vol"
                            name={t("queues.overview.completedSeries")}
                            maxBarSize={22}
                            radius={hasVolumeFailures ? [0, 0, 0, 0] : [0, 4, 4, 0]}
                            className="cursor-pointer"
                            onClick={(entry) => {
                              const target = entry?.payload?.id as QueueId | undefined;
                              if (target) selectTab(target);
                            }}
                          >
                            {volumeData.map((entry) => (
                              <Cell key={entry.id} fill={entry.color} />
                            ))}
                          </Bar>
                          {hasVolumeFailures && (
                            <Bar
                              dataKey="failed"
                              stackId="vol"
                              name={t("queues.overview.failedSeries")}
                              fill={FAILED_COLOR}
                              maxBarSize={22}
                              radius={[0, 4, 4, 0]}
                              className="cursor-pointer"
                              onClick={(entry) => {
                                const target = entry?.payload?.id as QueueId | undefined;
                                if (target) selectTab(target);
                              }}
                            />
                          )}
                        </BarChart>
                      </ResponsiveContainer>
                    )}
                  </CardContent>
                </Card>
              </div>

              <Card>
                <CardHeader className="pb-2">
                  <div>
                    <CardTitle>{t("queues.overview.listTitle")}</CardTitle>
                    <CardDescription>{t("queues.overview.listDesc")}</CardDescription>
                  </div>
                </CardHeader>
                <CardContent className="p-0">
                  <Table embedded>
                    <thead>
                      <tr>
                        <Th>{t("queues.col.queue")}</Th>
                        <Th>{t("queues.col.status")}</Th>
                        <Th>{t("queues.overview.col.inFlight")}</Th>
                        <Th>{t("queues.overview.col.volume24h")}</Th>
                        <Th>{t("queues.overview.col.wait")}</Th>
                        <Th className="w-8" />
                      </tr>
                    </thead>
                    <tbody>
                      {query.isLoading ? (
                        <tr>
                          <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                            {t("queues.loading")}
                          </Td>
                        </tr>
                      ) : (
                        visibleQueues.map((q) => {
                          const Icon = QUEUE_ICONS[q.id];
                          const health = queueHealth(q);
                          const volTotal = q.completed_24h + q.failed_24h;
                          const completedPct = (q.completed_24h / maxQueueVolume) * 100;
                          const failedPct = (q.failed_24h / maxQueueVolume) * 100;
                          const hasInFlight = q.queued > 0 || q.running > 0 || q.retry > 0 || q.backlog > 0 || q.stuck > 0;
                          return (
                            <tr
                              key={q.id}
                              className="cursor-pointer transition-colors hover:bg-muted/50"
                              onClick={() => selectTab(q.id)}
                            >
                              <Td>
                                <div className="flex items-center gap-2.5">
                                  <span
                                    className="grid h-7 w-7 shrink-0 place-items-center rounded-md"
                                    style={{ backgroundColor: `${QUEUE_COLORS[q.id]}1a`, color: QUEUE_COLORS[q.id] }}
                                  >
                                    <Icon className="h-3.5 w-3.5" />
                                  </span>
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5">
                                      <span className="truncate font-medium">{t(`queues.name.${q.id}`)}</span>
                                      <span className="rounded bg-muted px-1 py-0.5 font-mono text-[9px] uppercase text-muted-foreground">
                                        {q.mode}
                                      </span>
                                    </div>
                                    <div className="truncate font-mono text-[11px] text-muted-foreground">{q.queue_name}</div>
                                  </div>
                                </div>
                              </Td>
                              <Td>
                                <Badge variant={health.variant} dot>
                                  {t(`queues.health.${health.key}`)}
                                </Badge>
                              </Td>
                              <Td>
                                {!hasInFlight ? (
                                  <span className="text-xs text-muted-foreground">—</span>
                                ) : (
                                  <div className="flex flex-wrap items-center gap-1 font-mono text-[10px]">
                                    {q.queued > 0 && <Badge variant="warning">{t("queues.overview.queuedChip", { n: q.queued })}</Badge>}
                                    {q.running > 0 && <Badge variant="info">{t("queues.overview.runningChip", { n: q.running })}</Badge>}
                                    {q.retry > 0 && <Badge variant="warning">{t("queues.overview.retryChip", { n: q.retry })}</Badge>}
                                    {q.backlog > 0 && <Badge variant="warning">{t("queues.overview.backlogChip", { n: q.backlog })}</Badge>}
                                    {q.stuck > 0 && <Badge variant="destructive">{t("queues.overview.stuckChip", { n: q.stuck })}</Badge>}
                                  </div>
                                )}
                              </Td>
                              <Td className="min-w-[160px]">
                                {volTotal === 0 ? (
                                  <span className="text-xs text-muted-foreground">—</span>
                                ) : (
                                  <div className="flex items-center gap-2.5">
                                    <div className="flex h-2 w-24 shrink-0 overflow-hidden rounded-full bg-muted">
                                      {q.completed_24h > 0 && (
                                        <div
                                          className="h-full"
                                          style={{ width: `${Math.max(4, completedPct)}%`, backgroundColor: QUEUE_COLORS[q.id] }}
                                        />
                                      )}
                                      {q.failed_24h > 0 && (
                                        <div
                                          className="h-full"
                                          style={{ width: `${Math.max(4, failedPct)}%`, backgroundColor: FAILED_COLOR }}
                                        />
                                      )}
                                    </div>
                                    <span className="tnum whitespace-nowrap font-mono text-xs">
                                      <span>{q.completed_24h}</span>
                                      {q.failed_24h > 0 && (
                                        <span className="ml-1.5 text-destructive">· ✗ {q.failed_24h}</span>
                                      )}
                                    </span>
                                  </div>
                                )}
                              </Td>
                              <Td className="whitespace-nowrap font-mono text-[11px] text-muted-foreground">
                                {q.oldest_queued_at ? formatRelative(q.oldest_queued_at, locale) : "—"}
                              </Td>
                              <Td className="text-right text-muted-foreground">
                                <ChevronRight className="ml-auto h-4 w-4" />
                              </Td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </Table>
                </CardContent>
              </Card>

              {activeTasks.length > 0 && (
                <Card>
                  <CardHeader>
                    <div>
                      <CardTitle>{t("queues.activeTitle")}</CardTitle>
                      <CardDescription>{t("queues.openTabHint")}</CardDescription>
                    </div>
                  </CardHeader>
                  <CardContent className="p-0">
                    <Table embedded>
                      <thead>
                        <tr>
                          <Th>{t("queues.col.queue")}</Th>
                          <Th>{t("queues.col.target")}</Th>
                          <Th>{t("queues.col.status")}</Th>
                          <Th>{t("queues.col.worker")}</Th>
                          <Th>{t("queues.col.attempts")}</Th>
                          <Th>{t("queues.col.updated")}</Th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeTasks.map((task) => (
                          <tr
                            key={`${task.queue_id}:${task.id}`}
                            className="cursor-pointer hover:bg-muted/40"
                            onClick={() => selectTab(task.queue_id)}
                          >
                            <Td>
                              <div className="font-medium">{t(`queues.name.${task.queue_id}`)}</div>
                              <div className="font-mono text-[11px] text-muted-foreground">{task.queue_name}</div>
                            </Td>
                            <Td>
                              <div className="font-mono text-xs">{task.repo}@{task.tag}</div>
                              {task.file && <div className="font-mono text-[11px] text-muted-foreground">{task.file}</div>}
                            </Td>
                            <Td>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={taskTone(task.status, task.stuck)}>{task.status}</Badge>
                                {task.stage && task.stage !== task.status && (
                                  <span className="text-[11px] text-muted-foreground">{task.stage}</span>
                                )}
                                {task.stuck && (
                                  <Badge variant="destructive" className="gap-1">
                                    <AlertTriangle className="h-3 w-3" /> {t("queues.metric.stuck")}
                                  </Badge>
                                )}
                              </div>
                              {task.error && (
                                <div className="mt-1 max-w-xs truncate font-mono text-[11px] text-destructive" title={task.error}>
                                  {task.error}
                                </div>
                              )}
                            </Td>
                            <Td className="font-mono text-[11px] text-muted-foreground">{task.worker_id ?? "—"}</Td>
                            <Td className="font-mono text-xs">{task.attempts}</Td>
                            <Td className="whitespace-nowrap font-mono text-[11px] text-muted-foreground">
                              <div>{formatRelative(task.updated_at, locale)}</div>
                              {task.lease_expires_at && (
                                <div className="text-[10px]">
                                  {t("queues.col.lease")}: {formatRelative(task.lease_expires_at, locale)}
                                </div>
                              )}
                            </Td>
                          </tr>
                        ))}
                      </tbody>
                    </Table>
                  </CardContent>
                </Card>
              )}
            </>
          )}
        </TabsContent>

        {session.abilities.releases_read && (
          <TabsContent value="mirror">
            <MirrorJobsPanel />
          </TabsContent>
        )}

        {session.abilities.releases_read && (
          <TabsContent value="scan">
            <ScanJobsPanel />
          </TabsContent>
        )}

        {session.abilities.quality && (
          <TabsContent value="firefly">
            <QualityJobsPanel session={session} fixedTrack="firefly" />
          </TabsContent>
        )}

        {session.abilities.quality && (
          <TabsContent value="deep_ai">
            <QualityJobsPanel session={session} fixedTrack="deep_ai" />
          </TabsContent>
        )}

        {session.abilities.quality && (
          <TabsContent value="device_perf">
            <QualityJobsPanel session={session} fixedTrack="device_perf" />
          </TabsContent>
        )}

        {session.abilities.quality && (
          <TabsContent value="quality">
            <QualityOverviewPanel session={session} onOpenTrack={(tr) => selectTab(tr)} />
          </TabsContent>
        )}
      </Tabs>
    </div>
  );
}

function MirrorJobsPanel() {
  const { locale, t } = useI18n();
  const [q, setQ] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [page, setPage] = React.useState(0);

  React.useEffect(() => {
    setPage(0);
  }, [q, status]);

  const qs = React.useMemo(() => {
    const params = new URLSearchParams();
    if (q.trim()) params.set("q", q.trim());
    if (status) params.set("status", status);
    params.set("limit", "25");
    params.set("offset", String(page * 25));
    return params.toString();
  }, [q, status, page]);

  const res = useQuery({
    queryKey: ["ops-queue-mirror", qs],
    queryFn: () =>
      apiFetch<{ items: MirrorRecord[]; more: boolean; limit: number; offset: number }>(
        `/api/v1/ops/queues/mirror?${qs}`,
      ),
    refetchInterval: (state) =>
      state.state.data?.items.some((item) => ["pending", "mirroring", "checking", "scanning"].includes(item.status))
        ? 5_000
        : 30_000,
  });

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>{t("queues.mirror.title")}</CardTitle>
          <CardDescription>{t("queues.mirror.desc")}</CardDescription>
        </div>
        <div className="flex items-center gap-2">
          <Link
            to="/releases"
            className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-card px-2.5 text-xs font-medium hover:bg-accent"
          >
            {t("queues.mirror.openReleases")} <ExternalLink className="h-3.5 w-3.5" />
          </Link>
          <Button variant="outline" size="sm" onClick={() => void res.refetch()} disabled={res.isFetching}>
            <RefreshCw className="h-3.5 w-3.5" /> {t("queues.refresh")}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <Input className="w-full sm:w-64" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("queues.mirror.search")} />
          <NativeSelect className="w-full sm:w-auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t("quality.filterStatus")}>
            <option value="">{t("quality.allStatuses")}</option>
            <option value="pending">pending</option>
            <option value="mirroring">mirroring</option>
            <option value="checking">checking</option>
            <option value="scanning">scanning</option>
            <option value="quarantined">quarantined</option>
            <option value="ready">ready</option>
            <option value="failed">failed</option>
          </NativeSelect>
        </div>
        <Table>
          <thead>
            <tr>
              <Th>{t("queues.mirror.col.release")}</Th>
              <Th>{t("queues.col.status")}</Th>
              <Th>{t("queues.mirror.col.scan")}</Th>
              <Th>{t("queues.mirror.col.source")}</Th>
              <Th>{t("queues.col.updated")}</Th>
            </tr>
          </thead>
          <tbody>
            {res.isLoading ? (
              <tr><Td colSpan={5} className="py-8 text-center text-muted-foreground">{t("queues.loading")}</Td></tr>
            ) : res.isError ? (
              <tr><Td colSpan={5} className="py-8 text-center text-destructive">{t("queues.errorList")}</Td></tr>
            ) : (res.data?.items ?? []).length === 0 ? (
              <tr><Td colSpan={5} className="py-8 text-center text-muted-foreground">{t("queues.mirror.empty")}</Td></tr>
            ) : (
              res.data?.items.map((item) => (
                <tr key={`${item.repo}@${item.tag}#r${item.revision}`} className="hover:bg-muted/40">
                  <Td>
                    <div className="font-mono text-xs font-medium">{item.repo}@{item.tag}</div>
                    <div className="font-mono text-[11px] text-muted-foreground">r{item.revision}{item.mirrored ? " · mirrored" : ""}</div>
                  </Td>
                  <Td>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={taskTone(item.status, item.stuck)}>{item.status}</Badge>
                      {item.stuck && <Badge variant="destructive">{t("queues.metric.stuck")}</Badge>}
                    </div>
                    {item.error && <div className="mt-1 max-w-xs truncate font-mono text-[11px] text-destructive" title={item.error}>{item.error}</div>}
                    {item.warnings.length > 0 && (
                      <div className="mt-1 max-w-xs truncate text-[11px] text-amber-600 dark:text-amber-400" title={item.warnings.join("; ")}>
                        {item.warnings.join("; ")}
                      </div>
                    )}
                  </Td>
                  <Td>
                    <Badge variant={scanBadgeTone(item.scan)} className="font-mono">{item.scan ?? "unscanned"}</Badge>
                  </Td>
                  <Td className="font-mono text-[11px] text-muted-foreground">{item.source}</Td>
                  <Td className="whitespace-nowrap font-mono text-[11px] text-muted-foreground">{formatRelative(item.updated_at, locale)}</Td>
                </tr>
              ))
            )}
          </tbody>
        </Table>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{t("queues.page", { page: page + 1 })}</span>
          <div className="flex gap-1.5">
            <Button size="sm" variant="outline" disabled={page === 0 || res.isFetching} onClick={() => setPage((p) => Math.max(0, p - 1))}>{t("common.previous")}</Button>
            <Button size="sm" variant="outline" disabled={!res.data?.more || res.isFetching} onClick={() => setPage((p) => p + 1)}>{t("common.next")}</Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function ScanJobsPanel() {
  const { locale, t } = useI18n();
  const [q, setQ] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [mode, setMode] = React.useState("");
  const [expandedId, setExpandedId] = React.useState<string | null>(null);
  const [page, setPage] = React.useState(0);

  React.useEffect(() => {
    setPage(0);
  }, [q, status, mode]);

  const qs = React.useMemo(() => {
    const params = new URLSearchParams();
    if (q.trim()) params.set("q", q.trim());
    if (status) params.set("status", status);
    if (mode) params.set("mode", mode);
    params.set("limit", "25");
    params.set("offset", String(page * 25));
    return params.toString();
  }, [q, status, mode, page]);

  const res = useQuery({
    queryKey: ["ops-queue-scan", qs],
    queryFn: () =>
      apiFetch<{ items: ScanRecord[]; more: boolean; limit: number; offset: number }>(
        `/api/v1/ops/queues/scan?${qs}`,
      ),
    refetchInterval: (state) =>
      state.state.data?.items.some((item) => ["queued", "running", "retry"].includes(item.status))
        ? 5_000
        : 30_000,
  });

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>{t("queues.scan.title")}</CardTitle>
          <CardDescription>{t("queues.scan.desc")}</CardDescription>
        </div>
        <div className="flex items-center gap-2">
          <Link
            to="/releases"
            className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-card px-2.5 text-xs font-medium hover:bg-accent"
          >
            {t("queues.mirror.openReleases")} <ExternalLink className="h-3.5 w-3.5" />
          </Link>
          <Button variant="outline" size="sm" onClick={() => void res.refetch()} disabled={res.isFetching}>
            <RefreshCw className="h-3.5 w-3.5" /> {t("queues.refresh")}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <Input className="w-full sm:w-64" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("queues.scan.search")} />
          <NativeSelect className="w-full sm:w-auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t("quality.filterStatus")}>
            <option value="">{t("quality.allStatuses")}</option>
            <option value="queued">queued</option>
            <option value="running">running</option>
            <option value="retry">retry</option>
            <option value="complete">complete</option>
            <option value="quarantined">quarantined</option>
            <option value="infected">infected</option>
            <option value="failed">failed</option>
            <option value="stale">stale</option>
          </NativeSelect>
          <NativeSelect className="w-full sm:w-auto" value={mode} onChange={(e) => setMode(e.target.value)} aria-label={t("queues.scan.col.mode")}>
            <option value="">{t("queues.scan.allModes")}</option>
            <option value="shadow">shadow</option>
            <option value="enforce">enforce</option>
          </NativeSelect>
        </div>
        <Table>
          <thead>
            <tr>
              <Th>{t("queues.mirror.col.release")}</Th>
              <Th>{t("queues.col.status")}</Th>
              <Th>{t("queues.scan.col.mode")}</Th>
              <Th>{t("queues.scan.col.engine")}</Th>
              <Th>{t("queues.scan.col.duration")}</Th>
              <Th>{t("queues.col.attempts")}</Th>
              <Th>{t("queues.col.updated")}</Th>
            </tr>
          </thead>
          <tbody>
            {res.isLoading ? (
              <tr><Td colSpan={7} className="py-8 text-center text-muted-foreground">{t("queues.loading")}</Td></tr>
            ) : res.isError ? (
              <tr><Td colSpan={7} className="py-8 text-center text-destructive">{t("queues.errorList")}</Td></tr>
            ) : (res.data?.items ?? []).length === 0 ? (
              <tr><Td colSpan={7} className="py-8 text-center text-muted-foreground">{t("queues.scan.empty")}</Td></tr>
            ) : (
              res.data?.items.map((item) => {
                const isExpanded = expandedId === item.id;
                const findings = Array.isArray(item.report?.findings) ? item.report!.findings! : [];
                return (
                  <React.Fragment key={item.id}>
                    <tr className="hover:bg-muted/40">
                      <Td>
                        <button type="button" className="cursor-pointer text-left" onClick={() => setExpandedId(isExpanded ? null : item.id)}>
                          <div className="font-mono text-xs font-medium">{item.repo}@{item.tag}</div>
                          <div className="font-mono text-[11px] text-muted-foreground">r{item.revision} · #{item.seq} · {item.id.slice(0, 8)}</div>
                        </button>
                      </Td>
                      <Td>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={taskTone(item.status, item.stuck)}>{item.status}</Badge>
                          {item.stage && item.stage !== item.status && <span className="text-[11px] text-muted-foreground">{item.stage}</span>}
                          {item.stuck && <Badge variant="destructive">{t("queues.metric.stuck")}</Badge>}
                        </div>
                        {item.error && <div className="mt-1 max-w-xs truncate font-mono text-[11px] text-destructive" title={item.error}>{item.error}</div>}
                      </Td>
                      <Td><Badge variant="outline" className="font-mono text-[10px]">{item.mode}</Badge></Td>
                      <Td>
                        <div className="font-mono text-[11px]">{item.report?.engine ?? "—"}</div>
                        <div className="font-mono text-[10px] text-muted-foreground">{item.defs_version ?? item.report?.defs_version ?? "—"}</div>
                      </Td>
                      <Td className="whitespace-nowrap font-mono text-[11px]">{formatDurationMs(item.report?.duration_ms)}</Td>
                      <Td className="font-mono text-xs">{item.attempts}</Td>
                      <Td className="whitespace-nowrap font-mono text-[11px] text-muted-foreground">
                        <div>{formatRelative(item.updated_at, locale)}</div>
                        {item.worker_id && <div className="text-[10px]">{item.worker_id}</div>}
                      </Td>
                    </tr>
                    {isExpanded && (
                      <tr>
                        <Td colSpan={7} className="bg-muted/20">
                          {!item.report ? (
                            <div className="text-[11px] text-muted-foreground">{t("queues.scan.noReport")}</div>
                          ) : (
                            <div className="space-y-3 text-[11px]">
                              <div className="flex flex-wrap gap-x-5 gap-y-1 font-mono">
                                <span>{t("queues.scan.col.files")}: {item.report.files_scanned ?? "—"}</span>
                                <span>{t("queues.scan.col.sqfs")}: {item.report.squashfs_unpacked ?? "—"}</span>
                                <span>{t("queues.scan.col.duration")}: {formatDurationMs(item.report.duration_ms)}</span>
                                <span>{t("queues.scan.col.scannedAt")}: {item.report.scanned_at ? formatRelative(item.report.scanned_at, locale) : "—"}</span>
                                {item.report.cached && <Badge variant="outline">{t("queues.scan.cached")}</Badge>}
                              </div>
                              <div>
                                <div className="mb-1.5 font-semibold">{t("queues.scan.col.findings")} ({findings.length})</div>
                                {findings.length === 0 ? (
                                  <div className="text-muted-foreground">{t("queues.scan.noFindings")}</div>
                                ) : (
                                  <div className="grid gap-1.5">
                                    {findings.map((f, idx) => (
                                      <div key={`${f.rule ?? "f"}-${idx}`} className="rounded-md border border-border bg-background px-2.5 py-2 font-mono">
                                        <span className="font-semibold">{f.rule ?? "—"}</span>
                                        <span className="ml-2 text-muted-foreground">{f.engine ?? "—"} · {f.severity ?? "—"}</span>
                                        {(f.package_file || f.inner_path) && (
                                          <div className="mt-0.5 text-muted-foreground">{[f.package_file, f.inner_path].filter(Boolean).join(" -> ")}</div>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </div>
                          )}
                        </Td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })
            )}
          </tbody>
        </Table>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{t("queues.page", { page: page + 1 })}</span>
          <div className="flex gap-1.5">
            <Button size="sm" variant="outline" disabled={page === 0 || res.isFetching} onClick={() => setPage((p) => Math.max(0, p - 1))}>{t("common.previous")}</Button>
            <Button size="sm" variant="outline" disabled={!res.data?.more || res.isFetching} onClick={() => setPage((p) => p + 1)}>{t("common.next")}</Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
