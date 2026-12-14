import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle, Table, Td, Th } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";

interface ReleaseItem {
  repo: string;
  gizlet_name: string | null;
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
      toast(`Requeued ${r.repo}@${r.tag} to gizlet-mirror`);
      void qc.invalidateQueries({ queryKey: ["releases"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Requeue failed", "error"),
  });

  const scanCleanMut = useMutation({
    mutationFn: (r: ReleaseItem) =>
      apiFetch(`/api/v1/gizlets/${r.repo}/releases/${encodeURIComponent(r.tag)}/scan`, {
        method: "POST",
        body: { result: "clean", revision: r.revision, engine: "Staff review" },
      }),
    onSuccess: (_res, r) => {
      toast(`Marked ${r.repo}@${r.tag} clean`);
      void qc.invalidateQueries({ queryKey: ["releases"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Scan report failed", "error"),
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
      toast(`Quarantined ${r.repo}@${r.tag} (${res.quarantined_count} release(s) affected)`);
      setInfectTarget(null);
      setNote("");
      setReportUrl("");
      void qc.invalidateQueries({ queryKey: ["releases"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to report infected", "error"),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-bold tracking-tight">Releases, Mirror Queue &amp; Malware Scans</h1>
          <p className="text-xs text-muted-foreground">
            Monitor stuck or failed mirror jobs, requeue to <code>gizlet-mirror</code>, and submit malware scan verdicts.
          </p>
        </div>
        <Badge className="font-mono">Queue: gizlet-mirror (producer)</Badge>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by repo, tag, or error…" className="w-64" />
        <NativeSelect value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">All statuses</option>
          <option value="pending">pending</option>
          <option value="mirroring">mirroring</option>
          <option value="checking">checking</option>
          <option value="ready">ready</option>
          <option value="failed">failed</option>
        </NativeSelect>
        <NativeSelect value={scan} onChange={(e) => setScan(e.target.value)} aria-label="Scan">
          <option value="">All scans</option>
          <option value="unscanned">Unscanned</option>
          <option value="clean">clean</option>
          <option value="infected">infected</option>
        </NativeSelect>
        <Button size="sm" variant={stuckOnly ? "default" : "outline"} onClick={() => setStuckOnly((s) => !s)}>
          Stuck (&gt;30m)
        </Button>
      </div>

      <Table>
        <thead>
          <tr>
            <Th>Release</Th>
            <Th>Status</Th>
            <Th>Rev</Th>
            <Th>Scan</Th>
            <Th>Updated / Error</Th>
            {canWrite && <Th className="text-right">Actions</Th>}
          </tr>
        </thead>
        <tbody>
          {isLoading ? (
            <tr>
              <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                Loading releases…
              </Td>
            </tr>
          ) : (data?.releases ?? []).length === 0 ? (
            <tr>
              <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                No releases match the filter.
              </Td>
            </tr>
          ) : (
            (data?.releases ?? []).map((r) => (
              <tr key={`${r.repo}@${r.tag}`} className="hover:bg-muted/60">
                <Td>
                  <div className="font-mono font-medium">{r.repo}</div>
                  <div className="font-mono text-[11px] text-muted-foreground">
                    {r.tag} · {r.source}
                  </div>
                </Td>
                <Td>
                  <div className="flex items-center gap-1.5">
                    <Badge variant={r.status === "ready" ? "success" : r.status === "failed" ? "destructive" : "warning"}>
                      {r.status}
                    </Badge>
                    {r.stuck && <Badge variant="destructive">STUCK</Badge>}
                  </div>
                </Td>
                <Td className="font-mono">r{r.revision}</Td>
                <Td>
                  {r.scan?.result === "clean" ? (
                    <Badge variant="success">clean</Badge>
                  ) : r.scan?.result === "infected" ? (
                    <Badge variant="destructive">infected</Badge>
                  ) : (
                    <Badge>unscanned</Badge>
                  )}
                </Td>
                <Td className="max-w-xs">
                  {r.error ? (
                    <span className="text-[11.5px] text-red-600 dark:text-red-400">{r.error}</span>
                  ) : (
                    <span className="text-muted-foreground">{formatRelative(r.updated_at)}</span>
                  )}
                </Td>
                {canWrite && (
                  <Td className="text-right whitespace-nowrap">
                    <div className="inline-flex gap-1.5">
                      <Button size="sm" variant="outline" disabled={requeueMut.isPending} onClick={() => requeueMut.mutate(r)}>
                        <RefreshCw className="h-3 w-3" />
                        Requeue
                      </Button>
                      {r.status === "ready" && r.scan?.result !== "clean" && (
                        <Button size="sm" variant="default" disabled={scanCleanMut.isPending} onClick={() => scanCleanMut.mutate(r)}>
                          <ShieldCheck className="h-3 w-3" />
                          Clean
                        </Button>
                      )}
                      {r.scan?.result !== "infected" && (
                        <Button size="sm" variant="destructive" onClick={() => setInfectTarget(r)}>
                          <ShieldAlert className="h-3 w-3" />
                          Infected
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
          <DialogTitle>Report Malware Infection</DialogTitle>
          <DialogDescription>
            Quarantines <code>{infectTarget?.repo}@{infectTarget?.tag}</code> and every other release sharing any package
            SHA-256 hash, deletes infected R2 packages, and rolls back <code>stable_tag</code>.
          </DialogDescription>
          <div className="mt-3 flex flex-col gap-2.5">
            <Input value={engine} onChange={(e) => setEngine(e.target.value)} placeholder="Scanner engine (e.g. ClamAV)" />
            <Input value={reportUrl} onChange={(e) => setReportUrl(e.target.value)} placeholder="https://report.example/..." />
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Detection details / signature name" />
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setInfectTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={scanInfectedMut.isPending || !infectTarget}
              onClick={() => infectTarget && scanInfectedMut.mutate(infectTarget)}
            >
              Quarantine Release
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
