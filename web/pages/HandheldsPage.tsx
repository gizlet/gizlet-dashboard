import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { formatDateTime, formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Table,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Td,
  Th,
} from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";

interface HandheldRow {
  id: string;
  name: string;
  maker: string;
  soc: string;
  screen: string;
  supported: boolean;
  tracked: boolean;
  wiki: string | null;
  space: string | null;
  wants: number;
  progress: "released" | "developing" | "voting" | "unpicked";
  estimated_release_date: string | null;
}

interface ShortLinkItem {
  id: string;
  url: string;
  repo: string;
  repository_id: number | null;
  user_id: string | null;
  status: "active" | "held";
  expires_at: string | null;
  created_at: string;
}

export function HandheldsPage({ session }: { session: SessionInfo }) {
  const [tab, setTab] = React.useState<"ports" | "links">("ports");
  const [q, setQ] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [etaDrafts, setEtaDrafts] = React.useState<Record<string, string>>({});

  // Links state
  const [linkQ, setLinkQ] = React.useState("");
  const [linkStatus, setLinkStatus] = React.useState("all");
  const [assignOpen, setAssignOpen] = React.useState(false);
  const [assignId, setAssignId] = React.useState("");
  const [assignRepo, setAssignRepo] = React.useState("");

  const qc = useQueryClient();
  const { toast } = useToast();

  const handheldQs = React.useMemo(() => {
    const p = new URLSearchParams();
    if (q.trim()) p.set("q", q.trim());
    if (status) p.set("status", status);
    p.set("limit", "100");
    return p.toString();
  }, [q, status]);

  const { data: handheldsData, isLoading: loadingHandhelds } = useQuery({
    queryKey: ["handhelds", handheldQs],
    queryFn: () =>
      apiFetch<{ handhelds: HandheldRow[]; total: number; more: boolean }>(`/api/v1/handhelds?${handheldQs}`),
  });

  const linkQs = React.useMemo(() => {
    const p = new URLSearchParams();
    if (linkQ.trim()) p.set("q", linkQ.trim());
    if (linkStatus) p.set("status", linkStatus);
    return p.toString();
  }, [linkQ, linkStatus]);

  const { data: linksData, isLoading: loadingLinks } = useQuery({
    queryKey: ["links", linkQs],
    queryFn: () => apiFetch<{ links: ShortLinkItem[]; more: boolean }>(`/api/v1/links?${linkQs}`),
    enabled: session.abilities.links && tab === "links",
  });

  const portMut = useMutation({
    mutationFn: ({ id, progress, estimated_release_date }: { id: string; progress: string; estimated_release_date?: string | null }) =>
      apiFetch(`/api/v1/handhelds/${encodeURIComponent(id)}/port`, {
        method: "PUT",
        body: { progress, estimated_release_date },
      }),
    onSuccess: (_res, vars) => {
      toast(`Updated port status for ${vars.id}`);
      void qc.invalidateQueries({ queryKey: ["handhelds"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to update port", "error"),
  });

  const assignLinkMut = useMutation({
    mutationFn: () =>
      apiFetch<{ id: string; url: string; repo: string }>(`/api/v1/links/${encodeURIComponent(assignId.trim())}`, {
        method: "PUT",
        body: { repo: assignRepo.trim() },
      }),
    onSuccess: (res) => {
      toast(`Assigned ${res.url} → ${res.repo}`);
      setAssignOpen(false);
      setAssignId("");
      setAssignRepo("");
      void qc.invalidateQueries({ queryKey: ["links"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to assign link", "error"),
  });

  const deleteLinkMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v1/links/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: (_res, id) => {
      toast(`Reclaimed short link ${id}`);
      void qc.invalidateQueries({ queryKey: ["links"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to reclaim link", "error"),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-bold tracking-tight">Handhelds & Short Links</h1>
          <p className="text-xs text-muted-foreground">
            Manage Gizlet OS handheld porting roadmap (merged with live catalog) and short link reservations.
          </p>
        </div>
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as "ports" | "links")} className="flex flex-col gap-4">
        <TabsList className="w-fit">
          <TabsTrigger value="ports">Handheld Ports ({handheldsData?.total ?? "…"})</TabsTrigger>
          {session.abilities.links && <TabsTrigger value="links">Short Links</TabsTrigger>}
        </TabsList>

        <TabsContent value="ports" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Filter by handheld name, maker, SoC…"
              className="w-64"
            />
            <NativeSelect value={status} onChange={(e) => setStatus(e.target.value)} className="w-40">
              <option value="">All statuses</option>
              <option value="developing">Developing</option>
              <option value="voting">Voting</option>
              <option value="released">Released</option>
              <option value="unpicked">Unpicked</option>
            </NativeSelect>
          </div>

          <Table>
            <thead>
              <tr>
                <Th>Handheld</Th>
                <Th>Maker</Th>
                <Th>Hardware</Th>
                <Th className="text-right">Wants</Th>
                <Th>Port Status</Th>
                <Th>Estimated Release</Th>
              </tr>
            </thead>
            <tbody>
              {loadingHandhelds ? (
                <tr>
                  <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                    Loading handheld catalog…
                  </Td>
                </tr>
              ) : (handheldsData?.handhelds ?? []).length === 0 ? (
                <tr>
                  <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                    No handhelds match the current filter.
                  </Td>
                </tr>
              ) : (
                (handheldsData?.handhelds ?? []).map((h) => {
                  const etaValue = etaDrafts[h.id] ?? h.estimated_release_date ?? "";
                  return (
                    <tr key={h.id} className="hover:bg-muted/40">
                      <Td>
                        <div className="font-semibold">{h.name}</div>
                        <div className="font-mono text-[11px] text-muted-foreground">{h.id}</div>
                      </Td>
                      <Td className="text-muted-foreground">{h.maker}</Td>
                      <Td>
                        <div className="text-xs">{h.soc}</div>
                        <div className="text-[11px] text-muted-foreground">{h.screen}</div>
                      </Td>
                      <Td className="text-right font-mono font-semibold">{h.wants}</Td>
                      <Td>
                        {h.supported ? (
                          <Badge variant="success">released</Badge>
                        ) : (
                          <NativeSelect
                            value={h.progress}
                            aria-label={`Port progress for ${h.id}`}
                            disabled={portMut.isPending}
                            onChange={(e) => {
                              const nextProgress = e.target.value;
                              portMut.mutate({
                                id: h.id,
                                progress: nextProgress,
                                estimated_release_date: nextProgress === "developing" ? (etaValue || null) : null,
                              });
                            }}
                            className="w-36"
                          >
                            <option value="developing">developing</option>
                            <option value="voting">voting</option>
                            <option value="unpicked">unpicked</option>
                          </NativeSelect>
                        )}
                      </Td>
                      <Td>
                        {h.progress === "developing" && !h.supported ? (
                          <div className="flex items-center gap-1.5">
                            <Input
                              type="date"
                              value={etaValue}
                              onChange={(e) => setEtaDrafts((prev) => ({ ...prev, [h.id]: e.target.value }))}
                              className="w-36 font-mono"
                            />
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={portMut.isPending}
                              onClick={() =>
                                portMut.mutate({
                                  id: h.id,
                                  progress: "developing",
                                  estimated_release_date: etaValue || null,
                                })
                              }
                            >
                              Save
                            </Button>
                          </div>
                        ) : (
                          <span className="font-mono text-[11px] text-muted-foreground">—</span>
                        )}
                      </Td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </Table>
        </TabsContent>

        {session.abilities.links && (
          <TabsContent value="links" className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  value={linkQ}
                  onChange={(e) => setLinkQ(e.target.value)}
                  placeholder="Filter by link id or repo…"
                  className="w-60"
                />
                <NativeSelect value={linkStatus} onChange={(e) => setLinkStatus(e.target.value)} className="w-36">
                  <option value="all">Active & Held</option>
                  <option value="active">Active</option>
                  <option value="held">Held (grace)</option>
                </NativeSelect>
              </div>
              <Button size="sm" onClick={() => setAssignOpen(true)}>
                <Plus className="h-3.5 w-3.5" />
                Assign / Force-Move Link
              </Button>
            </div>

            <Table>
              <thead>
                <tr>
                  <Th>Short Link</Th>
                  <Th>Target Gizlet</Th>
                  <Th>Status</Th>
                  <Th>Expires / Created</Th>
                  <Th className="text-right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {loadingLinks ? (
                  <tr>
                    <Td colSpan={5} className="py-8 text-center text-muted-foreground">
                      Loading short links…
                    </Td>
                  </tr>
                ) : (linksData?.links ?? []).length === 0 ? (
                  <tr>
                    <Td colSpan={5} className="py-8 text-center text-muted-foreground">
                      No short links found.
                    </Td>
                  </tr>
                ) : (
                  (linksData?.links ?? []).map((l) => (
                    <tr key={l.id} className="hover:bg-muted/40">
                      <Td>
                        <div className="font-mono font-semibold">{l.id}</div>
                        <a
                          href={l.url}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono text-[11px] text-muted-foreground hover:underline"
                        >
                          {l.url}
                        </a>
                      </Td>
                      <Td className="font-mono">{l.repo}</Td>
                      <Td>
                        <Badge variant={l.status === "active" ? "success" : "warning"}>{l.status}</Badge>
                      </Td>
                      <Td className="font-mono text-[11px] text-muted-foreground">
                        {l.expires_at ? `expires ${formatDateTime(l.expires_at)}` : `created ${formatRelative(l.created_at)}`}
                      </Td>
                      <Td className="text-right">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={deleteLinkMut.isPending}
                          onClick={() => deleteLinkMut.mutate(l.id)}
                        >
                          <Trash2 className="h-3 w-3" />
                          Reclaim
                        </Button>
                      </Td>
                    </tr>
                  ))
                )}
              </tbody>
            </Table>
          </TabsContent>
        )}
      </Tabs>

      <Dialog open={assignOpen} onOpenChange={setAssignOpen}>
        <DialogContent>
          <DialogTitle>Assign or Force-Move Short Link</DialogTitle>
          <DialogDescription>
            Bypass length restrictions or reassign an existing short link to any indexed Gizlet.
          </DialogDescription>
          <div className="mt-4 flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-medium text-muted-foreground">Short Link ID</label>
              <Input value={assignId} onChange={(e) => setAssignId(e.target.value)} placeholder="os" className="font-mono" />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-medium text-muted-foreground">Target Gizlet Repo</label>
              <Input
                value={assignRepo}
                onChange={(e) => setAssignRepo(e.target.value)}
                placeholder="gizlet/browser"
                className="font-mono"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" onClick={() => setAssignOpen(false)}>
                Cancel
              </Button>
              <Button
                disabled={!assignId.trim() || !assignRepo.trim() || assignLinkMut.isPending}
                onClick={() => assignLinkMut.mutate()}
              >
                Assign Link
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
