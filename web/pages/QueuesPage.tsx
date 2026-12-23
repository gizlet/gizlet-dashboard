import * as React from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Cpu, ExternalLink, RefreshCw, ShieldCheck, Sparkles, UploadCloud, Workflow } from "lucide-react";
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

interface QueuesResponse {
  generated_at: string;
  queues: QueueStatus[];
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
  const queueById = React.useMemo(() => new Map(queues.map((q) => [q.id, q])), [queues]);
  const totals = React.useMemo(
    () =>
      queues.reduce(
        (acc, q) => ({
          queued: acc.queued + q.queued,
          running: acc.running + q.running,
          backlog: acc.backlog + q.backlog,
          stuck: acc.stuck + q.stuck,
          failed_24h: acc.failed_24h + q.failed_24h,
        }),
        { queued: 0, running: 0, backlog: 0, stuck: 0, failed_24h: 0 },
      ),
    [queues],
  );

  const activeTasks = React.useMemo(() => {
    const list: (QueueTaskItem & { queue_id: QueueId; queue_name: string })[] = [];
    for (const q of queues) {
      if (!(allowedTabs as string[]).includes(q.id)) continue;
      for (const task of q.active_jobs) {
        list.push({ ...task, queue_id: q.id, queue_name: q.queue_name });
      }
    }
    return list;
  }, [queues, allowedTabs]);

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
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
                <SummaryStat label={t("queues.metric.queued")} value={totals.queued} />
                <SummaryStat label={t("queues.metric.running")} value={totals.running} />
                <SummaryStat label={t("queues.metric.backlog")} value={totals.backlog} warn={totals.backlog > 0} />
                <SummaryStat label={t("queues.metric.stuck")} value={totals.stuck} danger={totals.stuck > 0} />
                <SummaryStat label={t("queues.metric.failed24h")} value={totals.failed_24h} danger={totals.failed_24h > 0} />
              </div>

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                {query.isLoading
                  ? Array.from({ length: 5 }).map((_, i) => (
                      <Card key={i} className="animate-pulse">
                        <CardContent className="h-36" />
                      </Card>
                    ))
                  : queues
                      .filter((q) => (allowedTabs as string[]).includes(q.id))
                      .map((q) => {
                        const Icon = QUEUE_ICONS[q.id];
                        const health = queueHealth(q);
                        return (
                          <button
                            key={q.id}
                            type="button"
                            onClick={() => selectTab(q.id)}
                            className="cursor-pointer text-left"
                          >
                            <Card className="transition-shadow hover:shadow-sm hover:ring-1 hover:ring-primary/40">
                              <CardHeader className="pb-2">
                                <div className="flex min-w-0 items-center gap-2.5">
                                  <div className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
                                    <Icon className="h-4 w-4" />
                                  </div>
                                  <div className="min-w-0">
                                    <CardTitle className="truncate">{t(`queues.name.${q.id}`)}</CardTitle>
                                    <CardDescription className="truncate font-mono text-[11px]">{q.queue_name}</CardDescription>
                                  </div>
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <Badge variant="outline" className="font-mono uppercase text-[10px]">
                                    {q.mode}
                                  </Badge>
                                  <Badge variant={health.variant} dot>
                                    {t(`queues.health.${health.key}`)}
                                  </Badge>
                                </div>
                              </CardHeader>
                              <CardContent className="space-y-3">
                                <div className="grid grid-cols-4 gap-2 text-center">
                                  <MiniStat label={t("queues.metric.queued")} value={q.queued} />
                                  <MiniStat label={t("queues.metric.running")} value={q.running} />
                                  <MiniStat label={t("queues.metric.backlog")} value={q.backlog} highlight={q.backlog > 0 ? "warn" : undefined} />
                                  <MiniStat label={t("queues.metric.stuck")} value={q.stuck} highlight={q.stuck > 0 ? "danger" : undefined} />
                                </div>
                                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5 text-[11px] text-muted-foreground">
                                  <span className="font-mono">
                                    {t("queues.card.retry")}: {q.retry} · 24h ✓ {q.completed_24h} · ✗ {q.failed_24h}
                                  </span>
                                  <span className="font-mono">
                                    {q.oldest_queued_at ? `${t("queues.card.oldest")}: ${formatRelative(q.oldest_queued_at, locale)}` : t("queues.card.clear")}
                                  </span>
                                </div>
                              </CardContent>
                            </Card>
                          </button>
                        );
                      })}
              </div>

              <Card>
                <CardHeader>
                  <div>
                    <CardTitle>{t("queues.activeTitle")}</CardTitle>
                    <CardDescription>{t("queues.openTabHint")}</CardDescription>
                  </div>
                </CardHeader>
                <CardContent>
                  <Table>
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
                      {activeTasks.length === 0 ? (
                        <tr>
                          <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                            {t("queues.emptyActive")}
                          </Td>
                        </tr>
                      ) : (
                        activeTasks.map((task) => (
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
                              {task.error && <div className="mt-1 max-w-xs truncate font-mono text-[11px] text-destructive" title={task.error}>{task.error}</div>}
                            </Td>
                            <Td className="font-mono text-[11px] text-muted-foreground">{task.worker_id ?? "—"}</Td>
                            <Td className="font-mono text-xs">{task.attempts}</Td>
                            <Td className="whitespace-nowrap font-mono text-[11px] text-muted-foreground">
                              <div>{formatRelative(task.updated_at, locale)}</div>
                              {task.lease_expires_at && (
                                <div className="text-[10px]">{t("queues.col.lease")}: {formatRelative(task.lease_expires_at, locale)}</div>
                              )}
                            </Td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </Table>
                </CardContent>
              </Card>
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

function SummaryStat({ label, value, warn, danger }: { label: string; value: number; warn?: boolean; danger?: boolean }) {
  return (
    <div className="rounded-md border border-border bg-card p-3.5">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className={`tnum mt-1 font-mono text-xl font-bold ${danger ? "text-destructive" : warn ? "text-amber-600 dark:text-amber-400" : ""}`}>
        {value}
      </div>
    </div>
  );
}

function MiniStat({ label, value, highlight }: { label: string; value: number; highlight?: "warn" | "danger" }) {
  return (
    <div className="rounded-md border border-border/70 bg-muted/30 px-1.5 py-2">
      <div className="truncate text-[10px] text-muted-foreground">{label}</div>
      <div
        className={`tnum mt-0.5 font-mono text-sm font-bold ${
          highlight === "danger" ? "text-destructive" : highlight === "warn" ? "text-amber-600 dark:text-amber-400" : ""
        }`}
      >
        {value}
      </div>
    </div>
  );
}
