import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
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
  status: "pending" | "mirroring" | "checking" | "ready" | "failed";
  source: string;
  revision: number;
  error: string | null;
  warnings: string[];
  stuck: boolean;
  scan: { result: "clean" | "infected"; engine?: string | null; note?: string | null } | null;
  updated_at: string;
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

  const requeueMut = useMutation({
    mutationFn: (r: ReleaseItem) =>
      apiFetch(`/api/v1/gizlets/${r.repo}/releases/${encodeURIComponent(r.tag)}/requeue`, { method: "POST" }),
    onSuccess: (_res, r) => {
      toast(t("releases.toast.requeued", { repo: r.repo, tag: r.tag }));
      void qc.invalidateQueries({ queryKey: ["releases"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("releases.toast.requeueFailed"), "error"),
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
            (data?.releases ?? []).map((r) => (
              <tr key={`${r.repo}@${r.tag}`} className="hover:bg-muted/60">
                <Td>
                  <div className="font-mono font-medium">{r.repo}</div>
                  <div className="font-mono text-[11px] text-muted-foreground">
                    {r.tag} · {tEnum("source", r.source)}
                  </div>
                </Td>
                <Td className="whitespace-nowrap">
                  <div className="flex items-center gap-1.5">
                    <Badge variant={r.status === "ready" ? "success" : r.status === "failed" ? "destructive" : "warning"}>
                      {tEnum("relStatus", r.status)}
                    </Badge>
                    {r.stuck && <Badge variant="destructive">{t("releases.stuckBadge")}</Badge>}
                  </div>
                </Td>
                <Td className="whitespace-nowrap font-mono">r{r.revision}</Td>
                <Td className="whitespace-nowrap">
                  {r.scan?.result === "clean" ? (
                    <Badge variant="success">{tEnum("scan", "clean")}</Badge>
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
                      <Button size="sm" variant="outline" disabled={requeueMut.isPending} onClick={() => requeueMut.mutate(r)}>
                        <RefreshCw className="h-3 w-3" />
                        {t("releases.btn.requeue")}
                      </Button>
                      {r.status === "ready" && r.scan?.result !== "clean" && (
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
            ))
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
