import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Cpu, RefreshCw, ShieldCheck, Sparkles, UploadCloud, Workflow } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Td, Th } from "@/components/ui/primitives";

type QueueId = "mirror" | "scan" | "firefly" | "deep_ai" | "device_perf";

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

function taskTone(task: QueueTaskItem): "destructive" | "warning" | "info" | "default" {
  if (task.stuck || task.status === "quarantined") return "destructive";
  if (task.status === "retry" || task.status === "pending" || task.status === "queued") return "warning";
  if (["running", "mirroring", "checking", "scanning"].includes(task.status)) return "info";
  return "default";
}

export function QueuesPage({ session: _session }: { session: SessionInfo }) {
  const { locale, t } = useI18n();
  const [selected, setSelected] = React.useState<QueueId | "all">("all");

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

  const visibleTasks = React.useMemo(() => {
    const list: (QueueTaskItem & { queue_id: QueueId; queue_name: string })[] = [];
    for (const q of queues) {
      if (selected !== "all" && q.id !== selected) continue;
      for (const task of q.active_jobs) {
        list.push({ ...task, queue_id: q.id, queue_name: q.queue_name });
      }
    }
    return list;
  }, [queues, selected]);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1 className="text-lg font-bold leading-snug tracking-tight">{t("queues.title")}</h1>
          <p className="max-w-3xl text-xs leading-relaxed text-muted-foreground">{t("queues.subtitle")}</p>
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
          : queues.map((q) => {
              const Icon = QUEUE_ICONS[q.id];
              const health = queueHealth(q);
              const isSelected = selected === q.id;
              return (
                <button
                  key={q.id}
                  type="button"
                  onClick={() => setSelected(isSelected ? "all" : q.id)}
                  className="text-left"
                >
                  <Card className={isSelected ? "ring-2 ring-primary transition-shadow" : "transition-shadow hover:shadow-sm"}>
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
            <CardDescription>
              {selected === "all" ? t("queues.activeAllDesc") : t("queues.activeFilteredDesc", { queue: t(`queues.name.${selected}`) })}
            </CardDescription>
          </div>
          {selected !== "all" && (
            <Button variant="outline" size="sm" onClick={() => setSelected("all")}>
              {t("queues.showAll")}
            </Button>
          )}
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
              {visibleTasks.length === 0 ? (
                <tr>
                  <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                    {t("queues.emptyActive")}
                  </Td>
                </tr>
              ) : (
                visibleTasks.map((task) => (
                  <tr key={`${task.queue_id}:${task.id}`} className="hover:bg-muted/40">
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
                        <Badge variant={taskTone(task)}>{task.status}</Badge>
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
    </div>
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
