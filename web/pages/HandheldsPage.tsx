import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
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
  const { locale, t, tEnum } = useI18n();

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
      toast(t("handhelds.toast.portUpdated", { id: vars.id }));
      void qc.invalidateQueries({ queryKey: ["handhelds"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("handhelds.toast.portFailed"), "error"),
  });

  const assignLinkMut = useMutation({
    mutationFn: () =>
      apiFetch<{ id: string; url: string; repo: string }>(`/api/v1/links/${encodeURIComponent(assignId.trim())}`, {
        method: "PUT",
        body: { repo: assignRepo.trim() },
      }),
    onSuccess: (res) => {
      toast(t("handhelds.toast.linkAssigned", { url: res.url, repo: res.repo }));
      setAssignOpen(false);
      setAssignId("");
      setAssignRepo("");
      void qc.invalidateQueries({ queryKey: ["links"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("handhelds.toast.linkAssignFailed"), "error"),
  });

  const deleteLinkMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v1/links/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: (_res, id) => {
      toast(t("handhelds.toast.linkReclaimed", { id }));
      void qc.invalidateQueries({ queryKey: ["links"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("handhelds.toast.linkReclaimFailed"), "error"),
  });

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <h1 className="text-lg font-bold leading-snug tracking-tight">{t("handhelds.title")}</h1>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("handhelds.subtitle")}</p>
        </div>
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as "ports" | "links")} className="flex flex-col gap-4">
        <TabsList className="w-fit">
          <TabsTrigger value="ports">{t("handhelds.tab.ports", { n: handheldsData?.total ?? "…" })}</TabsTrigger>
          {session.abilities.links && <TabsTrigger value="links">{t("handhelds.tab.links")}</TabsTrigger>}
        </TabsList>

        <TabsContent value="ports" className="flex flex-col gap-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("handhelds.filterPlaceholder")}
              className="w-full sm:w-64"
            />
            <NativeSelect value={status} onChange={(e) => setStatus(e.target.value)} className="w-full sm:w-44">
              <option value="">{t("handhelds.allStatuses")}</option>
              <option value="developing">{tEnum("port", "developing")}</option>
              <option value="voting">{tEnum("port", "voting")}</option>
              <option value="released">{tEnum("port", "released")}</option>
              <option value="unpicked">{tEnum("port", "unpicked")}</option>
            </NativeSelect>
          </div>

          <Table>
            <thead>
              <tr>
                <Th>{t("handhelds.col.handheld")}</Th>
                <Th>{t("handhelds.col.maker")}</Th>
                <Th>{t("handhelds.col.hardware")}</Th>
                <Th className="pr-5 text-right">{t("handhelds.col.wants")}</Th>
                <Th>{t("handhelds.col.portStatus")}</Th>
                <Th>{t("handhelds.col.eta")}</Th>
              </tr>
            </thead>
            <tbody>
              {loadingHandhelds ? (
                <tr>
                  <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                    {t("handhelds.loading")}
                  </Td>
                </tr>
              ) : (handheldsData?.handhelds ?? []).length === 0 ? (
                <tr>
                  <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                    {t("handhelds.empty")}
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
                      <Td className="tnum pr-5 text-right font-mono font-semibold">{h.wants}</Td>
                      <Td>
                        {h.supported ? (
                          <Badge variant="success">{tEnum("port", "released")}</Badge>
                        ) : (
                          <NativeSelect
                            value={h.progress}
                            aria-label={t("handhelds.portAria", { id: h.id })}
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
                            <option value="developing">{tEnum("port", "developing")}</option>
                            <option value="voting">{tEnum("port", "voting")}</option>
                            <option value="unpicked">{tEnum("port", "unpicked")}</option>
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
                              variant="outline"
                              className="shrink-0"
                              disabled={portMut.isPending}
                              onClick={() =>
                                portMut.mutate({
                                  id: h.id,
                                  progress: "developing",
                                  estimated_release_date: etaValue || null,
                                })
                              }
                            >
                              {t("common.save")}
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
          <TabsContent value="links" className="flex flex-col gap-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  value={linkQ}
                  onChange={(e) => setLinkQ(e.target.value)}
                  placeholder={t("handhelds.links.filterPlaceholder")}
                  className="w-full sm:w-64"
                />
                <NativeSelect value={linkStatus} onChange={(e) => setLinkStatus(e.target.value)} className="w-full sm:w-44">
                  <option value="all">{t("handhelds.links.all")}</option>
                  <option value="active">{t("handhelds.links.active")}</option>
                  <option value="held">{t("handhelds.links.held")}</option>
                </NativeSelect>
              </div>
              <Button variant="default" className="shrink-0" onClick={() => setAssignOpen(true)}>
                <Plus className="h-3.5 w-3.5" />
                {t("handhelds.links.assignBtn")}
              </Button>
            </div>

            <Table>
              <thead>
                <tr>
                  <Th>{t("handhelds.links.col.link")}</Th>
                  <Th>{t("handhelds.links.col.target")}</Th>
                  <Th>{t("common.status")}</Th>
                  <Th>{t("handhelds.links.col.expiresCreated")}</Th>
                  <Th className="text-right">{t("common.action")}</Th>
                </tr>
              </thead>
              <tbody>
                {loadingLinks ? (
                  <tr>
                    <Td colSpan={5} className="py-8 text-center text-muted-foreground">
                      {t("handhelds.links.loading")}
                    </Td>
                  </tr>
                ) : (linksData?.links ?? []).length === 0 ? (
                  <tr>
                    <Td colSpan={5} className="py-8 text-center text-muted-foreground">
                      {t("handhelds.links.empty")}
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
                        <Badge variant={l.status === "active" ? "success" : "warning"}>{tEnum("linkStatus", l.status)}</Badge>
                      </Td>
                      <Td className="font-mono text-[11px] text-muted-foreground">
                        {l.expires_at
                          ? t("handhelds.links.expires", { time: formatDateTime(l.expires_at) })
                          : t("handhelds.links.created", { time: formatRelative(l.created_at, locale) })}
                      </Td>
                      <Td className="text-right">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={deleteLinkMut.isPending}
                          onClick={() => deleteLinkMut.mutate(l.id)}
                        >
                          <Trash2 className="h-3 w-3" />
                          {t("handhelds.links.reclaim")}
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
          <DialogTitle>{t("handhelds.dialog.title")}</DialogTitle>
          <DialogDescription>{t("handhelds.dialog.desc")}</DialogDescription>
          <div className="mt-4 flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-medium text-muted-foreground">{t("handhelds.dialog.linkId")}</label>
              <Input value={assignId} onChange={(e) => setAssignId(e.target.value)} placeholder="os" className="font-mono" />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-medium text-muted-foreground">{t("handhelds.dialog.targetRepo")}</label>
              <Input
                value={assignRepo}
                onChange={(e) => setAssignRepo(e.target.value)}
                placeholder="gizlet/browser"
                className="font-mono"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" onClick={() => setAssignOpen(false)}>
                {t("common.cancel")}
              </Button>
              <Button
                disabled={!assignId.trim() || !assignRepo.trim() || assignLinkMut.isPending}
                onClick={() => assignLinkMut.mutate()}
              >
                {t("handhelds.dialog.submit")}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
