import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, ShieldAlert, ShieldCheck, FlaskConical, Play } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle, Table, Td, Th } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";

interface ReleaseItem {
  repo: string;
  gizlet_name: string | null;
  gizlet_names?: Record<string, string>;
  tag: string;
  version: string;
  status: "pending" | "mirroring" | "checking" | "scanning" | "quarantined" | "ready" | "failed";
  source: string;
  revision: number;
  error: string | null;
  warnings: string[];
  stuck: boolean;
  scan: { result: "clean" | "review" | "infected"; engine?: string | null; defs_version?: string | null; note?: string | null; findings?: Array<{ rule?: string; engine?: string; severity?: string; inner_path?: string; package_file?: string }> } | null;
  updated_at: string;
}

interface QualityPackage {
  file: string;
  target: string;
  tier: string;
  size: number | null;
  sha256: string | null;
  revision: number;
}

interface QualityReleaseResponse {
  release: { repo: string; tag: string; revision: number; status: string };
  packages: QualityPackage[];
}

export function ReleasesPage({ session }: { session: SessionInfo }) {
  const [status, setStatus] = React.useState("");
  const [scan, setScan] = React.useState("");
  const [stuckOnly, setStuckOnly] = React.useState(false);
  const [q, setQ] = React.useState("");
  const [infectTarget, setInfectTarget] = React.useState<ReleaseItem | null>(null);
  const [engine, setEngine] = React.useState("ClamAV");
  const [reportUrl, setReportUrl] = React.useState("");
  const [note, setNote] = React.useState("");
  const [qualityRelease, setQualityRelease] = React.useState<string | null>(null);

  const qc = useQueryClient();
  const { toast } = useToast();
  const { locale, t, tEnum } = useI18n();
  const canWrite = session.abilities.releases_write;

  const qs = React.useMemo(() => {
    const p = new URLSearchParams();
    if (status) p.set("status", status);
    if (scan) p.set("scan", scan);
    if (stuckOnly) p.set("stuck", "1");
    if (q.trim()) p.set("q", q.trim());
    return p.toString();
  }, [status, scan, stuckOnly, q]);

  const { data, isLoading } = useQuery({
    queryKey: ["releases", qs],
    queryFn: () => apiFetch<{ releases: ReleaseItem[] }>(`/api/v1/releases?${qs}`),
  });

  const quality = useQuery({
    queryKey: ["quality-release", qualityRelease],
    queryFn: () => {
      if (!qualityRelease) throw new Error("release not selected");
      const [repo, tag] = qualityRelease.split("@@", 2);
      return apiFetch<QualityReleaseResponse>(`/api/v1/quality/releases/${repo}/${encodeURIComponent(tag)}`);
    },
    enabled: Boolean(qualityRelease),
  });

  const qualityMut = useMutation({
    mutationFn: ({ release, pkg, dryRun }: { release: ReleaseItem; pkg: QualityPackage; dryRun: boolean }) =>
      apiFetch<{ job: unknown; delivery: "sent" | "pending" }>(`/api/v1/quality/releases/${release.repo}/${encodeURIComponent(release.tag)}/score`, {
        method: "POST",
        body: { file: pkg.file, revision: pkg.revision, sha256: pkg.sha256, dry_run: dryRun },
      }),
    onSuccess: (result, input) => {
      toast(result.delivery === "pending" ? t("releases.quality.dispatchPending") : input.dryRun ? t("releases.quality.dryRunQueued") : t("releases.quality.formalQueued"));
      void qc.invalidateQueries({ queryKey: ["quality-release"] });
      void qc.invalidateQueries({ queryKey: ["quality-jobs"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Quality score could not be queued", "error"),
  });

  const requeueMut = useMutation({
    mutationFn: (r: ReleaseItem) =>
      apiFetch(`/api/v1/gizlets/${r.repo}/releases/${encodeURIComponent(r.tag)}/requeue`, { method: "POST" }),
    onSuccess: (_res, r) => {
      toast(t("releases.toast.requeued", { repo: r.repo, tag: r.tag }));
      void qc.invalidateQueries({ queryKey: ["releases"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("releases.toast.requeueFailed"), "error"),
  });

  const rescanMut = useMutation({
    mutationFn: (r: ReleaseItem) =>
      apiFetch<{ job_id: string; delivery: "sent" | "pending" }>(`/api/v1/gizlets/${r.repo}/releases/${encodeURIComponent(r.tag)}/rescan`, {
        method: "POST",
        body: {},
      }),
    onSuccess: (res, r) => {
      toast(t("releases.toast.rescanned", { repo: r.repo, tag: r.tag, delivery: res.delivery }));
      void qc.invalidateQueries({ queryKey: ["releases"] });
      void qc.invalidateQueries({ queryKey: ["ops-queues"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("releases.toast.rescanFailed"), "error"),
  });

  const scanCleanMut = useMutation({
    mutationFn: (r: ReleaseItem) =>
      apiFetch(`/api/v1/gizlets/${r.repo}/releases/${encodeURIComponent(r.tag)}/scan`, {
        method: "POST",
        body: { result: "clean", revision: r.revision, engine: "Staff review" },
      }),
    onSuccess: (_res, r) => {
      toast(t("releases.toast.clean", { repo: r.repo, tag: r.tag }));
      void qc.invalidateQueries({ queryKey: ["releases"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("releases.toast.scanFailed"), "error"),
  });

  const scanInfectedMut = useMutation({
    mutationFn: (r: ReleaseItem) =>
      apiFetch<{ quarantined_count: number }>(`/api/v1/gizlets/${r.repo}/releases/${encodeURIComponent(r.tag)}/scan`, {
        method: "POST",
        body: {
          result: "infected",
          revision: r.revision,
          engine: engine.trim() || undefined,
          report_url: reportUrl.trim() || undefined,
          note: note.trim() || undefined,
        },
      }),
    onSuccess: (res, r) => {
      toast(t("releases.toast.quarantined", { repo: r.repo, tag: r.tag, n: res.quarantined_count }));
      setInfectTarget(null);
      setNote("");
      setReportUrl("");
      void qc.invalidateQueries({ queryKey: ["releases"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("releases.toast.infectFailed"), "error"),
  });

  const colCount = canWrite ? 6 : 5;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1 className="text-lg font-bold leading-snug tracking-tight">{t("releases.title")}</h1>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t("releases.subtitlePrefix")}
            <code>gizlet-mirror</code>
            {t("releases.subtitleSuffix")}
          </p>
        </div>
        <Badge className="shrink-0 font-mono">{t("releases.queueBadge")}</Badge>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("releases.filterPlaceholder")}
          className="w-full sm:w-64"
        />
        <NativeSelect
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          aria-label={t("common.status")}
          className="w-full sm:w-auto"
        >
          <option value="">{t("releases.filter.allStatuses")}</option>
          <option value="pending">{tEnum("relStatus", "pending")}</option>
          <option value="mirroring">{tEnum("relStatus", "mirroring")}</option>
          <option value="checking">{tEnum("relStatus", "checking")}</option>
          <option value="scanning">{tEnum("relStatus", "scanning")}</option>
          <option value="quarantined">{tEnum("relStatus", "quarantined")}</option>
          <option value="ready">{tEnum("relStatus", "ready")}</option>
          <option value="failed">{tEnum("relStatus", "failed")}</option>
        </NativeSelect>
        <NativeSelect
          value={scan}
          onChange={(e) => setScan(e.target.value)}
          aria-label={t("releases.col.scan")}
          className="w-full sm:w-auto"
        >
          <option value="">{t("releases.filter.allScans")}</option>
          <option value="unscanned">{t("releases.filter.unscanned")}</option>
          <option value="clean">{tEnum("scan", "clean")}</option>
          <option value="review">{tEnum("scan", "review")}</option>
          <option value="infected">{tEnum("scan", "infected")}</option>
        </NativeSelect>
        <Button variant={stuckOnly ? "default" : "outline"} onClick={() => setStuckOnly((s) => !s)}>
          {t("releases.filter.stuck")}
        </Button>
      </div>

      <Table>
        <thead>
          <tr>
            <Th>{t("releases.col.release")}</Th>
            <Th>{t("common.status")}</Th>
            <Th>{t("releases.col.rev")}</Th>
            <Th>{t("releases.col.scan")}</Th>
            <Th>{t("releases.col.updatedError")}</Th>
            {canWrite && <Th className="text-right">{t("common.actions")}</Th>}
          </tr>
        </thead>
        <tbody>
          {isLoading ? (
            <tr>
              <Td colSpan={colCount} className="py-8 text-center text-muted-foreground">
                {t("releases.loading")}
              </Td>
            </tr>
          ) : (data?.releases ?? []).length === 0 ? (
            <tr>
              <Td colSpan={colCount} className="py-8 text-center text-muted-foreground">
                {t("releases.empty")}
              </Td>
            </tr>
          ) : (
            (data?.releases ?? []).map((r) => {
              const qualityKey = `${r.repo}@@${r.tag}`;
              return (
              <React.Fragment key={`${r.repo}@${r.tag}`}>
              <tr className="hover:bg-muted/60">
                <Td>
                  <div className="font-mono font-medium">{r.repo}</div>
                  <div className="font-mono text-[11px] text-muted-foreground">
                    {r.tag} · {tEnum("source", r.source)}
                  </div>
                </Td>
                <Td className="whitespace-nowrap">
                  <div className="flex items-center gap-1.5">
                    <Badge variant={r.status === "ready" ? "success" : r.status === "failed" || r.status === "quarantined" ? "destructive" : "warning"}>
                      {tEnum("relStatus", r.status)}
                    </Badge>
                    {r.stuck && <Badge variant="destructive">{t("releases.stuckBadge")}</Badge>}
                  </div>
                </Td>
                <Td className="whitespace-nowrap font-mono">r{r.revision}</Td>
                <Td className="whitespace-nowrap">
                  {r.scan?.result === "clean" ? (
                    <Badge variant="success">{tEnum("scan", "clean")}</Badge>
                  ) : r.scan?.result === "review" ? (
                    <Badge variant="warning">{tEnum("scan", "review")}</Badge>
                  ) : r.scan?.result === "infected" ? (
                    <Badge variant="destructive">{tEnum("scan", "infected")}</Badge>
                  ) : (
                    <Badge>{tEnum("scan", "unscanned")}</Badge>
                  )}
                </Td>
                <Td className="max-w-xs break-words">
                  {r.error ? (
                    <span className="text-[11.5px] text-red-600 dark:text-red-400">{r.error}</span>
                  ) : (
                    <span className="whitespace-nowrap text-muted-foreground">{formatRelative(r.updated_at, locale)}</span>
                  )}
                </Td>
                {canWrite && (
                  <Td className="text-right whitespace-nowrap">
                    <div className="inline-flex gap-1.5">
                      <Button size="sm" variant="outline" onClick={() => setQualityRelease(qualityRelease === qualityKey ? null : qualityKey)}>
                        <FlaskConical className="h-3 w-3" /> {t("releases.quality.button")}
                      </Button>
                      <Button size="sm" variant="outline" disabled={requeueMut.isPending} onClick={() => requeueMut.mutate(r)}>
                        <RefreshCw className="h-3 w-3" />
                        {t("releases.btn.requeue")}
                      </Button>
                      {["ready", "quarantined", "scanning"].includes(r.status) && (
                        <Button size="sm" variant="outline" disabled={rescanMut.isPending} onClick={() => rescanMut.mutate(r)}>
                          <ShieldCheck className="h-3 w-3" />
                          {t("releases.btn.rescan")}
                        </Button>
                      )}
                      {["ready", "quarantined", "scanning"].includes(r.status) && r.scan?.result !== "clean" && (
                        <Button size="sm" variant="default" disabled={scanCleanMut.isPending} onClick={() => scanCleanMut.mutate(r)}>
                          <ShieldCheck className="h-3 w-3" />
                          {t("releases.btn.clean")}
                        </Button>
                      )}
                      {r.scan?.result !== "infected" && (
                        <Button size="sm" variant="destructive" onClick={() => setInfectTarget(r)}>
                          <ShieldAlert className="h-3 w-3" />
                          {t("releases.btn.infected")}
                        </Button>
                      )}
                    </div>
                  </Td>
                )}
              </tr>
              {qualityRelease === qualityKey && (
                <tr>
                  <Td colSpan={colCount} className="bg-muted/20">
                    <div className="space-y-3 py-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div><div className="text-xs font-semibold">{t("releases.quality.title")}</div><div className="text-[11px] text-muted-foreground">{t("releases.quality.desc")}</div></div>
                        {quality.isLoading && <span className="text-[11px] text-muted-foreground">{t("releases.quality.loading")}</span>}
                      </div>
                      {(quality.data?.packages ?? []).length === 0 ? <div className="text-xs text-muted-foreground">{t("releases.quality.empty")}</div> : <div className="grid gap-2">{quality.data?.packages.map((pkg) => <div key={pkg.file} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2"><div className="min-w-0"><div className="truncate font-mono text-xs font-medium">{pkg.file}</div><div className="text-[11px] text-muted-foreground">{pkg.target} · {pkg.tier} · {pkg.size == null ? "size unknown" : `${Math.round(pkg.size / 1024 / 1024)} MiB`} · r{pkg.revision}</div></div>{canWrite && <div className="flex shrink-0 gap-1.5"><Button size="sm" disabled={qualityMut.isPending} onClick={() => qualityMut.mutate({ release: r, pkg, dryRun: false })}><Play className="h-3 w-3" /> {t("releases.quality.formal")}</Button><Button size="sm" variant="outline" disabled={qualityMut.isPending} onClick={() => qualityMut.mutate({ release: r, pkg, dryRun: true })}><FlaskConical className="h-3 w-3" /> {t("releases.quality.dryRun")}</Button></div>}</div>)}</div>}
                    </div>
                  </Td>
                </tr>
              )}
              </React.Fragment>
              );
            })
          )}
        </tbody>
      </Table>

      <Dialog open={Boolean(infectTarget)} onOpenChange={(o) => !o && setInfectTarget(null)}>
        <DialogContent>
          <DialogTitle>{t("releases.dialog.title")}</DialogTitle>
          <DialogDescription>
            {t("releases.dialog.descPrefix")}
            <code>
              {infectTarget?.repo}@{infectTarget?.tag}
            </code>
            {t("releases.dialog.descMid")}
            <code>stable_tag</code>
            {t("releases.dialog.descSuffix")}
          </DialogDescription>
          <div className="mt-3 flex flex-col gap-2.5">
            <Input
              value={engine}
              onChange={(e) => setEngine(e.target.value)}
              placeholder={t("releases.dialog.enginePlaceholder")}
            />
            <Input
              value={reportUrl}
              onChange={(e) => setReportUrl(e.target.value)}
              placeholder={t("releases.dialog.urlPlaceholder")}
            />
            <Textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t("releases.dialog.notePlaceholder")}
            />
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setInfectTarget(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={scanInfectedMut.isPending || !infectTarget}
              onClick={() => infectTarget && scanInfectedMut.mutate(infectTarget)}
            >
              {t("releases.dialog.submit")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
