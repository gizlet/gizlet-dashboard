import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, CircleAlert, Clock3, RefreshCw, RotateCcw, Scale, ShieldCheck, Sparkles } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Table, Td, Th } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { formatRelative } from "@/lib/utils";

interface QualityFinding {
  rule?: string;
  severity?: string;
  deduction?: number;
  evidence?: string;
  fix?: string;
}

export interface QualityJob {
  id: string;
  seq: number;
  repo: string;
  tag: string;
  revision: number;
  file: string;
  target: string;
  tier: string;
  source: string;
  actor: string | null;
  dry_run: boolean;
  track?: string;
  judger_name: string;
  judger_version: string;
  status: string;
  stage: string | null;
  attempts: number;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
  neurons: number | null;
  review: { score: number | null; grade: string | null; summary: string | null; findings: QualityFinding[]; created_at: string | null } | null;
}

interface Stats {
  coverage: { packages: number; assessed: number; complete: number; queued: number };
  distribution: { bucket: string; count: number }[];
  common_issues: { rule: string; count: number }[];
  cost: { neurons: number; jobs: number; dry_run_neurons?: number; formal_neurons?: number; estimate?: boolean };
}

interface Appeal {
  id: string;
  job_id: string;
  repo: string;
  tag: string;
  file: string;
  rule: string;
  message: string;
  status: "open" | "accepted" | "rejected";
  resolution: string | null;
  score: number | null;
  judger_version: string;
  created_at: string;
  resolved_at: string | null;
}

interface RankRow {
  repo: string;
  name: string | null;
  base_rank_score: number | null;
  quality_score: number | null;
  status: string | null;
  factor: number;
  effective_rank_score: number;
}

interface FormulaTrack {
  track: string;
  label: string;
  description: string;
  mode: "push" | "pull";
  weight: number;
  missing_score: number;
  enabled: boolean;
  sort_order: number;
  updated_at: string | null;
}

type FormulaMode = "weighted_mean_fill_missing" | "weighted_mean_renorm";

interface FormulaConfig {
  version: number;
  mode: FormulaMode;
  expression: string;
  rank_factor_base: number;
  rank_factor_span: number;
  updated_by: string | null;
  updated_at: string | null;
  tracks: FormulaTrack[];
}

interface FormulaDraft {
  mode: FormulaMode;
  rank_factor_base: string;
  rank_factor_span: string;
  tracks: Record<string, { weight: string; missing_score: string; enabled: boolean }>;
}

function previewComposite(
  mode: FormulaMode,
  tracks: Array<{ track: string; weight: number; missing_score: number; enabled: boolean }>,
  scores: Partial<Record<string, number>>,
): { score: number | null; grade: string } {
  const active = tracks.filter((t) => t.enabled && t.weight > 0);
  const completed = active.filter((t) => scores[t.track] !== undefined);
  if (!active.length || !completed.length) return { score: null, grade: "—" };
  let raw: number;
  if (mode === "weighted_mean_fill_missing") {
    const denom = active.reduce((acc, t) => acc + t.weight, 0);
    const num = active.reduce((acc, t) => acc + (scores[t.track] ?? t.missing_score) * t.weight, 0);
    raw = num / denom;
  } else {
    const denom = completed.reduce((acc, t) => acc + t.weight, 0);
    const num = completed.reduce((acc, t) => acc + (scores[t.track] as number) * t.weight, 0);
    raw = num / denom;
  }
  const s = Math.max(0, Math.min(100, Math.round(raw)));
  const grade = s >= 95 ? "A+" : s >= 90 ? "A" : s >= 80 ? "B" : s >= 70 ? "C" : s >= 60 ? "D" : "F";
  return { score: s, grade };
}

export type QualityTrackFilter = "firefly" | "deep_ai" | "device_perf";

const statusTone: Record<string, "success" | "warning" | "destructive" | undefined> = {
  complete: "success",
  queued: "warning",
  running: "warning",
  retry: "warning",
  failed: "destructive",
  stale: "destructive",
};

function stateLabel(status: string, t: (key: any, vars?: Record<string, string | number>) => string) {
  return t(`quality.status.${status}` as any);
}

function scoreLabel(job: QualityJob) {
  if (job.review?.score === null || job.review?.score === undefined) return "—";
  return `${job.review.score}${job.review.grade ? ` · ${job.review.grade}` : ""}`;
}

export function QualityJobsPanel({
  session,
  fixedTrack,
}: {
  session: SessionInfo;
  fixedTrack?: QualityTrackFilter;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { locale, t } = useI18n();
  const [q, setQ] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [source, setSource] = React.useState("");
  const [track, setTrack] = React.useState("");
  const [judger, setJudger] = React.useState("");
  const [expandedJob, setExpandedJob] = React.useState<string | null>(null);
  const [page, setPage] = React.useState(0);
  const canWrite = session.abilities.releases_write;
  const effectiveTrack = fixedTrack ?? track;

  const query = React.useMemo(() => {
    const params = new URLSearchParams();
    if (q.trim()) params.set("q", q.trim());
    if (status) params.set("status", status);
    if (source) params.set("source", source);
    if (effectiveTrack) params.set("track", effectiveTrack);
    if (judger.trim()) params.set("judger_version", judger.trim());
    return params.toString();
  }, [q, status, source, effectiveTrack, judger]);

  React.useEffect(() => {
    setPage(0);
  }, [q, status, source, effectiveTrack, judger]);

  const jobsQuery = React.useMemo(() => {
    const params = new URLSearchParams(query);
    params.set("limit", "25");
    params.set("offset", String(page * 25));
    return params.toString();
  }, [query, page]);

  const jobs = useQuery({
    queryKey: ["quality-jobs", jobsQuery],
    queryFn: () =>
      apiFetch<{ jobs: QualityJob[]; more: boolean; limit: number; offset: number; next_offset: number | null; previous_offset: number | null }>(
        `/api/v1/quality/jobs?${jobsQuery}`,
      ),
    refetchInterval: (data) =>
      data.state.data?.jobs.some((job) => ["queued", "running", "retry"].includes(job.status)) ? 5000 : false,
  });

  const jobDetail = useQuery({
    queryKey: ["quality-job-detail", expandedJob],
    queryFn: () =>
      apiFetch<{
        job: QualityJob;
        attempts: { status: string; stage: string | null; attempts: number; error: string | null; judger_name: string; judger_version: string; dry_run: boolean; updated_at: string }[];
      }>(`/api/v1/quality/jobs/${encodeURIComponent(expandedJob ?? "")}`),
    enabled: Boolean(expandedJob),
    refetchInterval: ({ state }) =>
      ["queued", "running", "retry"].includes(state.data?.job.status ?? "") ? 5000 : false,
  });

  const retry = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ job: QualityJob; delivery: "sent" | "pending" | "pull" }>(
        `/api/v1/quality/jobs/${encodeURIComponent(id)}/retry`,
        { method: "POST", body: {} },
      ),
    onSuccess: (result) => {
      toast(result.delivery === "pending" ? t("quality.dispatchPending") : t("quality.retryQueued"));
      void qc.invalidateQueries({ queryKey: ["quality-jobs"] });
      void qc.invalidateQueries({ queryKey: ["quality-job-detail"] });
      void qc.invalidateQueries({ queryKey: ["ops-queues"] });
    },
    onError: (error) => toast(error instanceof Error ? error.message : t("quality.retryFailed"), "error"),
  });

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>{fixedTrack ? t(`queues.name.${fixedTrack}` as any) : t("quality.jobs")}</CardTitle>
          <CardDescription>{t("quality.jobsDesc")}</CardDescription>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="font-mono">{t("quality.shown", { count: jobs.data?.jobs.length ?? 0 })}</Badge>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void jobs.refetch();
              if (expandedJob) void jobDetail.refetch();
            }}
            disabled={jobs.isFetching}
          >
            <RefreshCw className="h-3.5 w-3.5" /> {t("quality.refresh")}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <Input className="w-full sm:w-56" value={q} onChange={(event) => setQ(event.target.value)} placeholder={t("quality.searchPlaceholder")} />
          <NativeSelect className="w-full sm:w-auto" value={status} onChange={(event) => setStatus(event.target.value)} aria-label={t("quality.filterStatus")}>
            <option value="">{t("quality.allStatuses")}</option>
            <option value="queued">{t("quality.status.queued")}</option>
            <option value="running">{t("quality.status.running")}</option>
            <option value="retry">{t("quality.status.retry")}</option>
            <option value="complete">{t("quality.status.complete")}</option>
            <option value="failed">{t("quality.status.failed")}</option>
            <option value="stale">{t("quality.status.stale")}</option>
          </NativeSelect>
          <NativeSelect className="w-full sm:w-auto" value={source} onChange={(event) => setSource(event.target.value)} aria-label={t("quality.filterSource")}>
            <option value="">{t("quality.allSources")}</option>
            <option value="auto">{t("quality.automatic")}</option>
            <option value="manual">{t("quality.manual")}</option>
          </NativeSelect>
          {!fixedTrack && (
            <NativeSelect className="w-full sm:w-auto" value={track} onChange={(event) => setTrack(event.target.value)} aria-label={t("quality.filterTrack")}>
              <option value="">{t("quality.allTracks")}</option>
              <option value="firefly">firefly</option>
              <option value="deep_ai">deep_ai</option>
              <option value="device_perf">device_perf</option>
            </NativeSelect>
          )}
          <Input className="w-full sm:w-40" value={judger} onChange={(event) => setJudger(event.target.value)} placeholder={t("quality.judgerVersion")} />
        </div>
        <Table>
          <thead>
            <tr>
              <Th>{t("quality.col.package")}</Th>
              <Th>{t("quality.col.status")}</Th>
              <Th>{t("quality.col.result")}</Th>
              <Th>{t("quality.col.judger")}</Th>
              <Th>{t("quality.col.cost")}</Th>
              <Th>{t("quality.col.updated")}</Th>
              <Th className="text-right">{t("quality.col.action")}</Th>
            </tr>
          </thead>
          <tbody>
            {jobs.isLoading ? (
              <tr><Td colSpan={7} className="py-8 text-center text-muted-foreground">{t("quality.loadingQueue")}</Td></tr>
            ) : jobs.isError ? (
              <tr><Td colSpan={7} className="py-8 text-center text-destructive">{t("queues.errorList")}</Td></tr>
            ) : (jobs.data?.jobs ?? []).length === 0 ? (
              <tr><Td colSpan={7} className="py-8 text-center text-muted-foreground">{t("quality.emptyJobs")}</Td></tr>
            ) : (
              jobs.data?.jobs.map((job) => (
                <React.Fragment key={job.id}>
                  <tr className="hover:bg-muted/40">
                    <Td>
                      <button type="button" className="text-left" onClick={() => setExpandedJob(expandedJob === job.id ? null : job.id)}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium">{job.file}</span>
                          {!fixedTrack && <Badge variant="outline" className="font-mono text-[10px]">{job.track ?? "firefly"}</Badge>}
                        </div>
                        <div className="font-mono text-[11px] text-muted-foreground">{job.repo}@{job.tag} · r{job.revision} · {job.target}/{job.tier}</div>
                        <div className="text-[11px] text-muted-foreground">{job.source}{job.dry_run ? " · dry run" : ""} · {expandedJob === job.id ? t("quality.hideHistory") : t("quality.showHistory")}</div>
                      </button>
                    </Td>
                    <Td>
                      <div className="flex items-center gap-1.5">
                        <Badge variant={statusTone[job.status]}>{stateLabel(job.status, t)}</Badge>
                        {job.stage && <span className="text-[11px] text-muted-foreground">{job.stage}</span>}
                      </div>
                      {job.error && <div className="mt-1 max-w-xs text-[11px] text-destructive">{job.error}</div>}
                    </Td>
                    <Td>
                      <span className="font-mono font-semibold">{scoreLabel(job)}</span>
                      {job.review?.summary && <div className="max-w-[220px] truncate text-[11px] text-muted-foreground" title={job.review.summary}>{job.review.summary}</div>}
                    </Td>
                    <Td>
                      <div className="font-mono text-[11px]">{job.judger_name} {job.judger_version}</div>
                      <div className="text-[11px] text-muted-foreground">try {job.attempts}</div>
                    </Td>
                    <Td className="whitespace-nowrap font-mono text-[11px]">{job.neurons == null ? "—" : `${job.neurons.toFixed(1)} N`}</Td>
                    <Td className="whitespace-nowrap text-[11px] text-muted-foreground">{formatRelative(job.updated_at, locale)}</Td>
                    <Td className="text-right">
                      {canWrite && job.status === "failed" && (
                        <Button size="sm" variant="outline" disabled={retry.isPending} onClick={() => retry.mutate(job.id)}>
                          <RotateCcw className="h-3 w-3" /> {t("quality.retry")}
                        </Button>
                      )}
                    </Td>
                  </tr>
                  {expandedJob === job.id && (() => {
                    const detailJob = jobDetail.data?.job ?? job;
                    const findings = detailJob.review?.findings ?? [];
                    return (
                      <tr>
                        <Td colSpan={7} className="bg-muted/20">
                          <div className="space-y-4">
                            <div className="flex flex-wrap items-start justify-between gap-3">
                              <div>
                                <div className="text-[11px] font-semibold">{t("quality.resultSummary")}</div>
                                <div className="mt-1 text-xs text-muted-foreground">{detailJob.review?.summary ?? "—"}</div>
                              </div>
                              <div className="flex items-center gap-1.5">
                                <Badge variant={detailJob.dry_run ? "warning" : "outline"}>{detailJob.dry_run ? t("quality.dryRun") : t("quality.formal")}</Badge>
                                <span className="font-mono text-[11px] text-muted-foreground">{detailJob.judger_name} {detailJob.judger_version}</span>
                              </div>
                            </div>
                            <div>
                              <div className="mb-2 text-[11px] font-semibold">{t("quality.findings")}</div>
                              {findings.length === 0 ? (
                                <div className="text-[11px] text-muted-foreground">{t("quality.noFindings")}</div>
                              ) : (
                                <div className="grid gap-2">
                                  {findings.map((finding, index) => (
                                    <div key={`${finding.rule ?? "finding"}-${index}`} className="rounded-md border border-border bg-background p-3 text-[11px]">
                                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                        <span className="font-mono font-semibold">{t("quality.findingRule")}: {finding.rule ?? "—"}</span>
                                        <span>{t("quality.findingSeverity")}: {finding.severity ?? "—"}</span>
                                        <span className="font-mono">{t("quality.findingDeduction")}: {finding.deduction ?? 0}</span>
                                      </div>
                                      <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
                                        <div><span className="font-semibold">{t("quality.findingEvidence")}</span><p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{finding.evidence ?? "—"}</p></div>
                                        <div><span className="font-semibold">{t("quality.findingFix")}</span><p className="mt-0.5 whitespace-pre-wrap text-muted-foreground">{finding.fix ?? "—"}</p></div>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                            <div>
                              <div className="mb-2 text-[11px] font-semibold">{t("quality.attemptHistory")}</div>
                              {jobDetail.isLoading ? (
                                <div className="text-[11px] text-muted-foreground">{t("quality.loadingHistory")}</div>
                              ) : (
                                (jobDetail.data?.attempts ?? []).map((attempt, index) => (
                                  <div key={`${attempt.updated_at}-${index}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
                                    <Badge variant={statusTone[attempt.status]}>{stateLabel(attempt.status, t)}</Badge>
                                    <span>{attempt.stage ?? "—"}</span>
                                    <span>attempt {attempt.attempts}</span>
                                    <span>{attempt.judger_name} {attempt.judger_version}{attempt.dry_run ? ` · ${t("quality.dryRun")}` : ""}</span>
                                    <span className="text-muted-foreground">{formatRelative(attempt.updated_at, locale)}</span>
                                    {attempt.error && <span className="text-destructive">{attempt.error}</span>}
                                  </div>
                                ))
                              )}
                            </div>
                          </div>
                        </Td>
                      </tr>
                    );
                  })()}
                </React.Fragment>
              ))
            )}
          </tbody>
        </Table>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{t("quality.page", { page: page + 1 })}</span>
          <div className="flex gap-1.5">
            <Button size="sm" variant="outline" disabled={page === 0 || jobs.isFetching} onClick={() => setPage((value) => Math.max(0, value - 1))}>{t("common.previous")}</Button>
            <Button size="sm" variant="outline" disabled={!jobs.data?.more || jobs.isFetching} onClick={() => setPage((value) => value + 1)}>{t("common.next")}</Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export function QualityOverviewPanel({
  session,
  onOpenTrack,
}: {
  session: SessionInfo;
  onOpenTrack?: (track: QualityTrackFilter) => void;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { locale, t } = useI18n();
  const [appealStatus, setAppealStatus] = React.useState("open");
  const [appealQuery, setAppealQuery] = React.useState("");
  const [resolveId, setResolveId] = React.useState<string | null>(null);
  const [resolution, setResolution] = React.useState("");
  const [accepted, setAccepted] = React.useState(true);
  const canWrite = session.abilities.releases_write;
  const isAdmin = session.roles.includes("admin");
  const [backfillState, setBackfillState] = React.useState<{ running: boolean; done: number; summary: string | null }>({
    running: false,
    done: 0,
    summary: null,
  });
  const [refitPreview, setRefitPreview] = React.useState<{
    rules_version: number;
    total: number;
    changed: number;
    used_facts: number;
    used_legacy: number;
    avg_before: number;
    avg_after: number;
    before_distribution: Record<string, number>;
    after_distribution: Record<string, number>;
  } | null>(null);
  const [refitBusy, setRefitBusy] = React.useState(false);

  const runBackfillAll = async () => {
    setBackfillState({ running: true, done: 0, summary: null });
    let afterSeq = 0;
    let totalBackfilled = 0;
    let totalSkipped = 0;
    let totalFailed = 0;
    try {
      while (true) {
        const res = await apiFetch<{
          scanned: number;
          backfilled: number;
          skipped: number;
          failed: number;
          next_after_seq: number | null;
        }>("/api/v1/quality/firefly-backfill-facts", {
          method: "POST",
          body: { limit: 25, after_seq: afterSeq, only_missing: true },
        });
        totalBackfilled += res.backfilled;
        totalSkipped += res.skipped;
        totalFailed += res.failed;
        setBackfillState({ running: true, done: totalBackfilled + totalSkipped + totalFailed, summary: null });
        if (!res.next_after_seq) break;
        afterSeq = res.next_after_seq;
      }
      const msg = t("quality.fireflyBackfillDone", { backfilled: totalBackfilled, skipped: totalSkipped, failed: totalFailed });
      setBackfillState({ running: false, done: totalBackfilled + totalSkipped + totalFailed, summary: msg });
      toast(msg);
      void qc.invalidateQueries({ queryKey: ["quality-firefly-rules"] });
    } catch (error) {
      const msg = error instanceof Error ? error.message : t("quality.fireflyRefitFailed");
      setBackfillState((prev) => ({ ...prev, running: false, summary: msg }));
      toast(msg, "error");
    }
  };

  const runRefit = async (dryRun: boolean) => {
    setRefitBusy(true);
    try {
      const res = await apiFetch<{
        rules_version: number;
        total: number;
        changed: number;
        used_facts: number;
        used_legacy: number;
        avg_before: number;
        avg_after: number;
        before_distribution: Record<string, number>;
        after_distribution: Record<string, number>;
      }>("/api/v1/quality/firefly-recompute", { method: "POST", body: { dry_run: dryRun } });
      if (dryRun) {
        setRefitPreview(res);
      } else {
        setRefitPreview(res);
        toast(t("quality.fireflyRefitDone", { changed: res.changed, total: res.total, avgBefore: res.avg_before, avgAfter: res.avg_after }));
        void qc.invalidateQueries({ queryKey: ["quality-stats"] });
        void qc.invalidateQueries({ queryKey: ["quality-rank-preview"] });
        void qc.invalidateQueries({ queryKey: ["quality-jobs"] });
        void qc.invalidateQueries({ queryKey: ["quality-job-detail"] });
        void qc.invalidateQueries({ queryKey: ["quality-firefly-rules"] });
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : t("quality.fireflyRefitFailed"), "error");
    } finally {
      setRefitBusy(false);
    }
  };

  const stats = useQuery({ queryKey: ["quality-stats"], queryFn: () => apiFetch<Stats>("/api/v1/quality/stats"), refetchInterval: 30_000 });
  const appeals = useQuery({
    queryKey: ["quality-appeals", appealStatus, appealQuery],
    queryFn: () => apiFetch<{ appeals: Appeal[] }>(`/api/v1/quality/appeals?status=${encodeURIComponent(appealStatus)}&q=${encodeURIComponent(appealQuery)}`),
    refetchInterval: appealStatus === "open" ? 15_000 : false,
  });
  const ranking = useQuery({ queryKey: ["quality-rank-preview"], queryFn: () => apiFetch<{ rows: RankRow[] }>("/api/v1/quality/rank-preview"), refetchInterval: 30_000 });
  const formula = useQuery({ queryKey: ["quality-formula"], queryFn: () => apiFetch<FormulaConfig>("/api/v1/quality/formula"), refetchInterval: 60_000 });
  const fireflyRules = useQuery({
    queryKey: ["quality-firefly-rules"],
    queryFn: () =>
      apiFetch<{
        version: number;
        updated_by: string | null;
        updated_at: string | null;
        facts_coverage: { total: number; with_facts: number };
        rules: Array<{
          rule: string;
          category: string;
          label: string;
          description: string;
          deduction: number;
          enabled: boolean;
          params: Record<string, number>;
        }>;
      }>("/api/v1/quality/firefly-rules"),
    refetchInterval: 60_000,
  });

  const resolve = useMutation({
    mutationFn: ({ id, accepted: value, text }: { id: string; accepted: boolean; text: string }) =>
      apiFetch(`/api/v1/quality/appeals/${encodeURIComponent(id)}/resolve`, { method: "POST", body: { accepted: value, resolution: text } }),
    onSuccess: () => {
      toast(t("quality.appealResolved"));
      setResolveId(null);
      setResolution("");
      void qc.invalidateQueries({ queryKey: ["quality-appeals"] });
      void qc.invalidateQueries({ queryKey: ["quality-job-detail"] });
      void qc.invalidateQueries({ queryKey: ["quality-jobs"] });
    },
    onError: (error) => toast(error instanceof Error ? error.message : t("quality.appealResolveFailed"), "error"),
  });

  const [formulaDraft, setFormulaDraft] = React.useState<FormulaDraft | null>(null);

  React.useEffect(() => {
    if (!formula.data) return;
    setFormulaDraft({
      mode: formula.data.mode === "weighted_mean_renorm" ? "weighted_mean_renorm" : "weighted_mean_fill_missing",
      rank_factor_base: String(formula.data.rank_factor_base),
      rank_factor_span: String(formula.data.rank_factor_span),
      tracks: Object.fromEntries(
        formula.data.tracks.map((tr) => [
          tr.track,
          { weight: String(tr.weight), missing_score: String(tr.missing_score ?? 50), enabled: tr.enabled },
        ]),
      ),
    });
  }, [formula.data]);

  const saveFormula = useMutation({
    mutationFn: (payload: {
      mode: FormulaMode;
      rank_factor_base: number;
      rank_factor_span: number;
      tracks: Array<{ track: string; weight: number; missing_score: number; enabled: boolean }>;
    }) => apiFetch<FormulaConfig>("/api/v1/quality/formula", { method: "PUT", body: payload }),
    onSuccess: (updated) => {
      toast(t("quality.formulaSaved", { version: updated.version }));
      void qc.invalidateQueries({ queryKey: ["quality-formula"] });
      void qc.invalidateQueries({ queryKey: ["quality-rank-preview"] });
      void qc.invalidateQueries({ queryKey: ["quality-stats"] });
    },
    onError: (error) => toast(error instanceof Error ? error.message : t("quality.formulaSaveFailed"), "error"),
  });

  const effectiveMode: FormulaMode = formulaDraft?.mode ?? (formula.data?.mode === "weighted_mean_renorm" ? "weighted_mean_renorm" : "weighted_mean_fill_missing");
  const effectiveBase = Number(formulaDraft?.rank_factor_base ?? formula.data?.rank_factor_base ?? 0.5);
  const effectiveSpan = Number(formulaDraft?.rank_factor_span ?? formula.data?.rank_factor_span ?? 0.5);
  const effectiveTracks = (formula.data?.tracks ?? []).map((tr) => {
    const d = formulaDraft?.tracks[tr.track];
    return {
      ...tr,
      weight: d ? Number(d.weight) : tr.weight,
      missing_score: d ? Number(d.missing_score) : (tr.missing_score ?? 50),
      enabled: d ? d.enabled : tr.enabled,
    };
  });
  const formulaDirty = Boolean(
    formula.data &&
      formulaDraft &&
      (formulaDraft.mode !== formula.data.mode ||
        Number(formulaDraft.rank_factor_base) !== formula.data.rank_factor_base ||
        Number(formulaDraft.rank_factor_span) !== formula.data.rank_factor_span ||
        formula.data.tracks.some((tr) => {
          const d = formulaDraft.tracks[tr.track];
          return !d || Number(d.weight) !== tr.weight || Number(d.missing_score) !== (tr.missing_score ?? 50) || d.enabled !== tr.enabled;
        })),
  );
  const previewSamples = [
    { key: "fireflyOnly", label: t("quality.previewFireflyOnly"), scores: { firefly: 95 } },
    { key: "withDeepGood", label: t("quality.previewWithDeepGood"), scores: { firefly: 95, deep_ai: 90 } },
    { key: "withAllGood", label: t("quality.previewWithAllGood"), scores: { firefly: 95, deep_ai: 90, device_perf: 95 } },
    { key: "withDeepBad", label: t("quality.previewWithDeepBad"), scores: { firefly: 95, deep_ai: 20 } },
  ].map((sample) => {
    const calc = previewComposite(effectiveMode, effectiveTracks, sample.scores);
    const factor = calc.score === null || !Number.isFinite(effectiveBase) || !Number.isFinite(effectiveSpan)
      ? null
      : effectiveBase + (effectiveSpan * calc.score) / 100;
    return { ...sample, ...calc, factor };
  });

  const coveragePercent = stats.data?.coverage.packages ? Math.round((stats.data.coverage.assessed / stats.data.coverage.packages) * 100) : 0;
  const distributionMax = Math.max(1, ...(stats.data?.distribution.map((x) => x.count) ?? [1]));

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {onOpenTrack ? (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <span>{t("queues.quality.tracksShortcut")}:</span>
            {(["firefly", "deep_ai", "device_perf"] as const).map((tr) => (
              <Button key={tr} size="sm" variant="outline" onClick={() => onOpenTrack(tr)}>
                {t(`queues.tab.${tr}`)}
              </Button>
            ))}
          </div>
        ) : <div />}
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void stats.refetch();
            void appeals.refetch();
            void ranking.refetch();
            void formula.refetch();
            void fireflyRules.refetch();
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" /> {t("quality.refresh")}
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard icon={<ShieldCheck className="h-4 w-4" />} title={t("quality.coverage")} value={`${coveragePercent}%`} detail={t("quality.coverageDetail", { assessed: stats.data?.coverage.assessed ?? 0, packages: stats.data?.coverage.packages ?? 0 })} />
        <MetricCard icon={<BarChart3 className="h-4 w-4" />} title={t("quality.completed")} value={String(stats.data?.coverage.complete ?? 0)} detail={t("quality.completedDetail", { queued: stats.data?.coverage.queued ?? 0 })} />
        <MetricCard icon={<CircleAlert className="h-4 w-4" />} title={t("quality.commonIssues")} value={stats.data?.common_issues[0]?.rule ?? "—"} detail={stats.data?.common_issues[0] ? t("quality.findingCount", { count: stats.data.common_issues[0].count }) : t("quality.noFindings")} />
        <MetricCard icon={<Sparkles className="h-4 w-4" />} title={t("quality.cost")} value={`${(stats.data?.cost.neurons ?? 0).toFixed(1)} N`} detail={t("quality.costDetail", { jobs: stats.data?.cost.jobs ?? 0 })} />
      </div>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>{t("quality.formula")}</CardTitle>
            <CardDescription>{t("quality.formulaDesc")}</CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="font-mono">v{formula.data?.version ?? 1}</Badge>
            {!isAdmin && <Badge variant="outline">{t("quality.formulaReadOnly")}</Badge>}
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="rounded-md border border-border bg-muted/20 p-3 text-xs space-y-2">
              <div className="text-[11px] font-semibold text-muted-foreground">{t("quality.formulaMode")}</div>
              {isAdmin && formulaDraft ? (
                <NativeSelect
                  aria-label={t("quality.formulaMode")}
                  value={formulaDraft.mode}
                  onChange={(e) => setFormulaDraft({ ...formulaDraft, mode: e.target.value as FormulaMode })}
                >
                  <option value="weighted_mean_fill_missing">{t("quality.mode.fillMissing")}</option>
                  <option value="weighted_mean_renorm">{t("quality.mode.renorm")}</option>
                </NativeSelect>
              ) : (
                <div className="font-medium">
                  {effectiveMode === "weighted_mean_fill_missing" ? t("quality.mode.fillMissing") : t("quality.mode.renorm")}
                </div>
              )}
              <div className="text-[11px] font-semibold text-muted-foreground">{t("quality.formulaExpression")}</div>
              <code className="block break-words font-mono text-[11px]">{formula.data?.expression ?? "—"}</code>
            </div>
            <div className="rounded-md border border-border bg-muted/20 p-3 text-xs space-y-2">
              <div className="text-[11px] font-semibold text-muted-foreground">{t("quality.formulaRankFactor")}</div>
              {isAdmin && formulaDraft ? (
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-[11px] text-muted-foreground">base</span>
                    <Input
                      type="number"
                      step="0.05"
                      min="0"
                      max="2"
                      value={formulaDraft.rank_factor_base}
                      onChange={(e) => setFormulaDraft({ ...formulaDraft, rank_factor_base: e.target.value })}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] text-muted-foreground">span</span>
                    <Input
                      type="number"
                      step="0.05"
                      min="0"
                      max="2"
                      value={formulaDraft.rank_factor_span}
                      onChange={(e) => setFormulaDraft({ ...formulaDraft, rank_factor_span: e.target.value })}
                    />
                  </label>
                </div>
              ) : null}
              <code className="block font-mono text-[11px]">
                {`${(Number.isFinite(effectiveBase) ? effectiveBase : 0.5).toFixed(2)} + ${(Number.isFinite(effectiveSpan) ? effectiveSpan : 0.5).toFixed(2)} * score / 100`}
              </code>
              <div className="text-[11px] text-muted-foreground">
                {t("quality.formulaApiHint")}
                {formula.data?.updated_at ? ` · ${formatRelative(formula.data.updated_at, locale)}` : ""}
              </div>
            </div>
          </div>
          <Table>
            <thead>
              <tr>
                <Th>{t("quality.col.track")}</Th>
                <Th>{t("quality.col.mode")}</Th>
                <Th>{t("quality.col.weight")}</Th>
                <Th>{t("quality.col.share")}</Th>
                <Th>{t("quality.col.missingScore")}</Th>
                <Th>{t("quality.col.status")}</Th>
              </tr>
            </thead>
            <tbody>
              {effectiveTracks.map((item) => {
                const enabledSum = effectiveTracks.filter((x) => x.enabled && Number.isFinite(x.weight) && x.weight > 0).reduce((acc, x) => acc + x.weight, 0);
                const share = item.enabled && enabledSum > 0 && Number.isFinite(item.weight) ? (item.weight / enabledSum) * 100 : 0;
                const d = formulaDraft?.tracks[item.track];
                return (
                  <tr key={item.track}>
                    <Td>
                      <div className="font-medium">{item.label} <span className="font-mono text-[11px] text-muted-foreground">({item.track})</span></div>
                      <div className="text-[11px] text-muted-foreground">{item.description}</div>
                    </Td>
                    <Td><Badge variant="outline" className="font-mono">{item.mode}</Badge></Td>
                    <Td className="font-mono text-xs">
                      {isAdmin && d && formulaDraft ? (
                        <Input
                          type="number"
                          step="0.05"
                          min="0"
                          max="100"
                          className="h-8 w-24 font-mono text-xs"
                          value={d.weight}
                          onChange={(e) =>
                            setFormulaDraft({
                              ...formulaDraft,
                              tracks: { ...formulaDraft.tracks, [item.track]: { ...d, weight: e.target.value } },
                            })
                          }
                        />
                      ) : (
                        item.weight.toFixed(2)
                      )}
                    </Td>
                    <Td className="font-mono text-xs">{share.toFixed(1)}%</Td>
                    <Td className="font-mono text-xs">
                      {isAdmin && d && formulaDraft ? (
                        <Input
                          type="number"
                          step="1"
                          min="0"
                          max="100"
                          className="h-8 w-20 font-mono text-xs"
                          value={d.missing_score}
                          onChange={(e) =>
                            setFormulaDraft({
                              ...formulaDraft,
                              tracks: { ...formulaDraft.tracks, [item.track]: { ...d, missing_score: e.target.value } },
                            })
                          }
                        />
                      ) : (
                        String(item.missing_score)
                      )}
                    </Td>
                    <Td>
                      {isAdmin && d && formulaDraft ? (
                        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs">
                          <input
                            type="checkbox"
                            checked={d.enabled}
                            onChange={(e) =>
                              setFormulaDraft({
                                ...formulaDraft,
                                tracks: { ...formulaDraft.tracks, [item.track]: { ...d, enabled: e.target.checked } },
                              })
                            }
                          />
                          <span>{d.enabled ? t("quality.enabled") : t("quality.disabled")}</span>
                        </label>
                      ) : (
                        <Badge variant={item.enabled ? "success" : "outline"}>{item.enabled ? t("quality.enabled") : t("quality.disabled")}</Badge>
                      )}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>

          <div className="rounded-md border border-border bg-muted/20 p-3 text-xs">
            <div className="mb-2 text-[11px] font-semibold text-muted-foreground">{t("quality.formulaPreviewTitle")}</div>
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
              {previewSamples.map((sample) => (
                <div key={sample.key} className="rounded border border-border bg-background/60 px-2.5 py-2">
                  <div className="text-[11px] text-muted-foreground">{sample.label}</div>
                  <div className="mt-1 font-mono text-sm font-semibold">
                    {sample.score === null ? "unrated" : `${sample.score} · ${sample.grade}`}
                  </div>
                  <div className="font-mono text-[11px] text-muted-foreground">
                    factor {sample.factor === null ? "—" : sample.factor.toFixed(3)}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {isAdmin && formulaDraft && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={!formulaDirty || saveFormula.isPending}
                onClick={() => {
                  if (!formula.data) return;
                  setFormulaDraft({
                    mode: formula.data.mode === "weighted_mean_renorm" ? "weighted_mean_renorm" : "weighted_mean_fill_missing",
                    rank_factor_base: String(formula.data.rank_factor_base),
                    rank_factor_span: String(formula.data.rank_factor_span),
                    tracks: Object.fromEntries(
                      formula.data.tracks.map((tr) => [
                        tr.track,
                        { weight: String(tr.weight), missing_score: String(tr.missing_score ?? 50), enabled: tr.enabled },
                      ]),
                    ),
                  });
                }}
              >
                {t("quality.formulaReset")}
              </Button>
              <Button
                size="sm"
                disabled={!formulaDirty || saveFormula.isPending}
                onClick={() => {
                  const baseVal = Number(formulaDraft.rank_factor_base);
                  const spanVal = Number(formulaDraft.rank_factor_span);
                  const payloadTracks = (formula.data?.tracks ?? []).map((tr) => {
                    const d = formulaDraft.tracks[tr.track];
                    return {
                      track: tr.track,
                      weight: Number(d?.weight ?? tr.weight),
                      missing_score: Math.round(Number(d?.missing_score ?? tr.missing_score ?? 50)),
                      enabled: Boolean(d?.enabled ?? tr.enabled),
                    };
                  });
                  saveFormula.mutate({
                    mode: formulaDraft.mode,
                    rank_factor_base: baseVal,
                    rank_factor_span: spanVal,
                    tracks: payloadTracks,
                  });
                }}
              >
                {saveFormula.isPending ? t("quality.formulaSaving") : t("quality.formulaSave")}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>{t("quality.fireflyRules")}</CardTitle>
            <CardDescription>{t("quality.fireflyRulesDesc")}</CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="font-mono">
              {t("quality.fireflyRulesCoverage", {
                withFacts: fireflyRules.data?.facts_coverage.with_facts ?? 0,
                total: fireflyRules.data?.facts_coverage.total ?? 0,
              })}
            </Badge>
            <Badge variant="outline" className="font-mono">v{fireflyRules.data?.version ?? 1}</Badge>
            <Badge variant="outline">{t("quality.formulaReadOnly")}</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>
              {t("quality.fireflyRulesApiHint")}
              {fireflyRules.data?.updated_at ? ` · ${formatRelative(fireflyRules.data.updated_at, locale)}` : ""}
            </span>
            {isAdmin && (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" disabled={backfillState.running || refitBusy} onClick={() => void runBackfillAll()}>
                  <RefreshCw className={`h-3.5 w-3.5 ${backfillState.running ? "animate-spin" : ""}`} />
                  {backfillState.running ? t("quality.fireflyBackfilling", { done: backfillState.done }) : t("quality.fireflyBackfill")}
                </Button>
                <Button size="sm" variant="outline" disabled={backfillState.running || refitBusy} onClick={() => void runRefit(true)}>
                  {t("quality.fireflyPreviewRefit")}
                </Button>
                <Button size="sm" variant="default" disabled={backfillState.running || refitBusy} onClick={() => void runRefit(false)}>
                  {t("quality.fireflyApplyRefit")}
                </Button>
              </div>
            )}
          </div>
          {backfillState.summary && (
            <div className="rounded-md border border-border bg-muted/20 px-3 py-2 font-mono text-[11px]">
              {backfillState.summary}
            </div>
          )}
          {refitPreview && (
            <div className="space-y-1.5 rounded-md border border-border bg-muted/20 px-3 py-2 font-mono text-[11px]">
              <div>
                {t("quality.fireflyPreviewTitle", {
                  version: refitPreview.rules_version,
                  changed: refitPreview.changed,
                  total: refitPreview.total,
                  avgBefore: refitPreview.avg_before,
                  avgAfter: refitPreview.avg_after,
                  usedFacts: refitPreview.used_facts,
                  usedLegacy: refitPreview.used_legacy,
                })}
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
                <span>Before: {["A+", "A", "B", "C", "D", "F"].map((g) => `${g}=${refitPreview.before_distribution[g] ?? 0}`).join(" ")}</span>
                <span>After: {["A+", "A", "B", "C", "D", "F"].map((g) => `${g}=${refitPreview.after_distribution[g] ?? 0}`).join(" ")}</span>
              </div>
            </div>
          )}
          <Table>
            <thead>
              <tr>
                <Th>{t("quality.col.rule")}</Th>
                <Th>{t("quality.col.category")}</Th>
                <Th>{t("quality.col.deduction")}</Th>
                <Th>{t("quality.col.params")}</Th>
                <Th>{t("quality.col.status")}</Th>
              </tr>
            </thead>
            <tbody>
              {(fireflyRules.data?.rules ?? []).map((item) => {
                const paramText = Object.entries(item.params ?? {})
                  .map(([k, v]) => `${k}=${v}`)
                  .join(", ");
                return (
                  <tr key={item.rule}>
                    <Td>
                      <div className="font-medium">
                        <span className="font-mono">{item.rule}</span> · {item.label}
                      </div>
                      <div className="text-[11px] text-muted-foreground">{item.description}</div>
                    </Td>
                    <Td><Badge variant="outline" className="font-mono text-[10px]">{item.category}</Badge></Td>
                    <Td className="font-mono text-xs">-{item.deduction}</Td>
                    <Td className="max-w-xs truncate font-mono text-[11px] text-muted-foreground" title={paramText || undefined}>
                      {paramText || "—"}
                    </Td>
                    <Td><Badge variant={item.enabled ? "success" : "outline"}>{item.enabled ? t("quality.enabled") : t("quality.disabled")}</Badge></Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </CardContent>
      </Card>

      <div className="grid gap-5 xl:grid-cols-[1fr_1fr]">
        <Card>
          <CardHeader><div><CardTitle>{t("quality.distribution")}</CardTitle><CardDescription>{t("quality.distributionDesc")}</CardDescription></div></CardHeader>
          <CardContent className="space-y-2">{(stats.data?.distribution ?? []).length === 0 ? <p className="text-xs text-muted-foreground">{t("quality.noReports")}</p> : stats.data?.distribution.map((item) => <div key={item.bucket} className="flex items-center gap-3 text-xs"><span className="w-8 font-mono">{item.bucket}</span><div className="h-2 flex-1 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary" style={{ width: `${Math.max(4, (item.count / distributionMax) * 100)}%` }} /></div><span className="w-8 text-right font-mono text-muted-foreground">{item.count}</span></div>)}</CardContent>
        </Card>
        <Card>
          <CardHeader><div><CardTitle>{t("quality.commonFindings")}</CardTitle><CardDescription>{t("quality.commonFindingsDesc")}</CardDescription></div></CardHeader>
          <CardContent>{(stats.data?.common_issues ?? []).length === 0 ? <p className="text-xs text-muted-foreground">{t("quality.noFindings")}</p> : <div className="grid grid-cols-2 gap-x-5 gap-y-2">{stats.data?.common_issues.map((item) => <div key={item.rule} className="flex justify-between gap-2 text-xs"><span className="font-mono">{item.rule}</span><span className="text-muted-foreground">{item.count}</span></div>)}</div>}</CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader><div><CardTitle>{t("quality.ranking")}</CardTitle><CardDescription>{t("quality.rankingDesc")}</CardDescription></div><Scale className="h-4 w-4 text-muted-foreground" /></CardHeader>
        <CardContent>
          <Table>
            <thead><tr><Th>#</Th><Th>{t("quality.col.work")}</Th><Th>{t("quality.col.quality")}</Th><Th>{t("quality.col.factor")}</Th><Th>{t("quality.col.effectiveRank")}</Th></tr></thead>
            <tbody>{(ranking.data?.rows ?? []).slice(0, 20).map((row, index) => <tr key={row.repo}><Td className="font-mono">{index + 1}</Td><Td><div className="font-medium">{row.name || row.repo}</div><div className="font-mono text-[11px] text-muted-foreground">{row.repo}</div></Td><Td>{row.quality_score == null ? <Badge variant="outline">{t("quality.unassessed")}</Badge> : <span className="font-mono">{row.quality_score}</span>}</Td><Td className="font-mono text-xs">{row.factor.toFixed(3)}</Td><Td className="font-mono text-xs">{row.effective_rank_score.toFixed(2)} <span className="text-muted-foreground">from {row.base_rank_score?.toFixed(2) ?? "—"}</span></Td></tr>)}</tbody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><div><CardTitle>{t("quality.appeals")}</CardTitle><CardDescription>{t("quality.appealsDesc")}</CardDescription></div><Badge variant="outline">{t("quality.staffOnly")}</Badge></CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <Input className="w-full sm:w-56" value={appealQuery} onChange={(event) => setAppealQuery(event.target.value)} placeholder={t("quality.searchAppeal")} />
            <NativeSelect className="w-full sm:w-auto" value={appealStatus} onChange={(event) => setAppealStatus(event.target.value)} aria-label="Filter appeal status">
              <option value="open">{t("quality.open")}</option>
              <option value="accepted">{t("quality.accepted")}</option>
              <option value="rejected">{t("quality.rejected")}</option>
              <option value="">{t("quality.allStatuses")}</option>
            </NativeSelect>
          </div>
          {(appeals.data?.appeals ?? []).length === 0 ? (
            <p className="py-5 text-xs text-muted-foreground">{t("quality.emptyAppeals")}</p>
          ) : (
            <div className="space-y-2">
              {appeals.data?.appeals.map((appeal) => (
                <div key={appeal.id} className="rounded-md border border-border p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div><span className="font-mono font-semibold">{appeal.rule}</span><span className="ml-2 text-muted-foreground">{appeal.repo}@{appeal.tag} · {appeal.file}</span></div>
                    <Badge variant={appeal.status === "open" ? "warning" : appeal.status === "accepted" ? "success" : "destructive"}>{appeal.status}</Badge>
                  </div>
                  <p className="mt-2 leading-relaxed">{appeal.message}</p>
                  {appeal.resolution && <p className="mt-2 text-muted-foreground">Resolution: {appeal.resolution}</p>}
                  {appeal.status === "open" && canWrite && (resolveId === appeal.id ? (
                    <div className="mt-3 space-y-2">
                      <Textarea value={resolution} onChange={(event) => setResolution(event.target.value)} placeholder={t("quality.resolutionPlaceholder")} />
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button size="sm" variant="outline" onClick={() => { setResolveId(null); setResolution(""); }}>{t("common.cancel")}</Button>
                        <Button size="sm" variant={accepted ? "default" : "destructive"} disabled={resolve.isPending || !resolution.trim()} onClick={() => resolve.mutate({ id: appeal.id, accepted, text: resolution.trim() })}>{accepted ? t("quality.acceptAppeal") : t("quality.rejectAppeal")}</Button>
                        <Button size="sm" variant="outline" onClick={() => setAccepted((value) => !value)}>{accepted ? t("quality.switchReject") : t("quality.switchAccept")}</Button>
                      </div>
                    </div>
                  ) : (
                    <Button className="mt-3" size="sm" variant="outline" onClick={() => { setResolveId(appeal.id); setAccepted(true); }}>{t("quality.resolve")}</Button>
                  ))}
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
      <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground"><Clock3 className="h-3.5 w-3.5" /> {t("quality.dryRunNote")}</p>
    </div>
  );
}

export function QualityPage({ session }: { session: SessionInfo }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-5">
      <div className="space-y-1">
        <h1 className="text-lg font-bold tracking-tight">{t("quality.title")}</h1>
        <p className="max-w-3xl text-xs leading-relaxed text-muted-foreground">{t("quality.subtitle")}</p>
      </div>
      <QualityOverviewPanel session={session} />
      <QualityJobsPanel session={session} />
    </div>
  );
}

function MetricCard({ icon, title, value, detail }: { icon: React.ReactNode; title: string; value: string; detail: string }) {
  return <Card><CardContent className="flex items-start gap-3"><div className="mt-0.5 rounded-md bg-primary/10 p-2 text-primary">{icon}</div><div className="min-w-0"><div className="text-[11px] text-muted-foreground">{title}</div><div className="mt-0.5 truncate text-lg font-semibold tracking-tight">{value}</div><div className="text-[11px] text-muted-foreground">{detail}</div></div></CardContent></Card>;
}
