import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { formatDateTime, formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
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

interface TakedownItem {
  id: number;
  repo: string;
  owner_key: string;
  kind: "dmca" | "malware" | "policy";
  visibility: string;
  claimant: string | null;
  reference: string | null;
  reason: string | null;
  actor: string | null;
  created_at: string;
  reversed_at: string | null;
  reversed_reason: string | null;
}

interface StrikeItem {
  owner_key: string;
  strike_count: number;
  last_takedown_at: string;
  blocked_at: string | null;
}

interface CommentItem {
  id: number;
  repo: string;
  gizlet_name: string | null;
  author_name: string;
  author_github: string | null;
  body: string | null;
  deleted: boolean;
  created_at: string;
}

export function ModerationPage({ session }: { session: SessionInfo }) {
  const [tab, setTab] = React.useState("dmca");
  const [newTdOpen, setNewTdOpen] = React.useState(false);
  const [tdRepo, setTdRepo] = React.useState("");
  const [tdKind, setTdKind] = React.useState("dmca");
  const [tdVis, setTdVis] = React.useState("unpublished");
  const [tdClaimant, setTdClaimant] = React.useState("");
  const [tdRef, setTdRef] = React.useState("");
  const [tdReason, setTdReason] = React.useState("");

  const [commentQ, setCommentQ] = React.useState("");
  const qc = useQueryClient();
  const { toast } = useToast();
  const { locale, t, tEnum } = useI18n();
  const isAdmin = session.roles.includes("admin");

  const { data: dmcaData } = useQuery({
    queryKey: ["dmca"],
    queryFn: () => apiFetch<{ contact_email: string; takedowns: TakedownItem[]; strikes: StrikeItem[] }>("/api/v1/dmca"),
  });

  const { data: commentsData } = useQuery({
    queryKey: ["comments", commentQ],
    queryFn: () =>
      apiFetch<{ comments: CommentItem[] }>(`/api/v1/comments?include_deleted=1&q=${encodeURIComponent(commentQ)}`),
  });

  const strikeByOwner = React.useMemo(
    () => new Map((dmcaData?.strikes ?? []).map((s) => [s.owner_key, s])),
    [dmcaData],
  );

  const createTdMut = useMutation({
    mutationFn: () =>
      apiFetch("/api/v1/dmca/takedowns", {
        method: "POST",
        body: {
          repo: tdRepo.trim(),
          kind: tdKind,
          visibility: tdVis,
          claimant: tdClaimant.trim() || undefined,
          reference: tdRef.trim() || undefined,
          reason: tdReason.trim() || undefined,
        },
      }),
    onSuccess: () => {
      toast(t("mod.toast.recorded", { kind: tdKind.toUpperCase(), repo: tdRepo }));
      setNewTdOpen(false);
      setTdRepo("");
      setTdClaimant("");
      setTdRef("");
      setTdReason("");
      void qc.invalidateQueries({ queryKey: ["dmca"] });
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("mod.toast.takedownFailed"), "error"),
  });

  const reverseTdMut = useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/api/v1/dmca/takedowns/${id}/reverse`, {
        method: "POST",
        body: { reason: "Valid counter-notice received", restore: true },
      }),
    onSuccess: () => {
      toast(t("mod.toast.reversed"));
      void qc.invalidateQueries({ queryKey: ["dmca"] });
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("mod.toast.reverseFailed"), "error"),
  });

  const delCommentMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/comments/${id}`, { method: "DELETE" }),
    onSuccess: (_res, id) => {
      toast(t("mod.toast.commentDeleted", { id }));
      void qc.invalidateQueries({ queryKey: ["comments"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("mod.toast.deleteFailed"), "error"),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-bold tracking-tight">{t("mod.title")}</h1>
          <p className="text-xs text-muted-foreground">{t("mod.subtitle")}</p>
        </div>
        <div className="flex items-center gap-2">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList>
              <TabsTrigger value="dmca">{t("mod.tab.dmca", { n: dmcaData?.takedowns.length ?? 0 })}</TabsTrigger>
              <TabsTrigger value="comments">
                {t("mod.tab.comments", { n: (commentsData?.comments ?? []).filter((c) => !c.deleted).length })}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {tab === "dmca" && (
            <Button variant="default" size="sm" onClick={() => setNewTdOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              {t("mod.newTakedown")}
            </Button>
          )}
        </div>
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsContent value="dmca">
          <Table>
            <thead>
              <tr>
                <Th>{t("mod.col.repoOwner")}</Th>
                <Th>{t("mod.col.kindRef")}</Th>
                <Th>{t("mod.col.claimant")}</Th>
                <Th>{t("mod.col.strikes")}</Th>
                <Th>{t("common.status")}</Th>
                <Th className="text-right">{t("common.action")}</Th>
              </tr>
            </thead>
            <tbody>
              {(dmcaData?.takedowns ?? []).length === 0 ? (
                <tr>
                  <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                    {t("mod.emptyTakedowns")}
                  </Td>
                </tr>
              ) : (
                (dmcaData?.takedowns ?? []).map((td) => {
                  const st = strikeByOwner.get(td.owner_key);
                  const count = st?.strike_count ?? 0;
                  return (
                    <tr key={td.id}>
                      <Td>
                        <div className="font-mono font-medium">{td.repo}</div>
                        <div className="font-mono text-[11px] text-muted-foreground">{td.owner_key}</div>
                      </Td>
                      <Td>
                        <div className="flex items-center gap-1.5">
                          <Badge variant={td.kind === "dmca" ? "destructive" : "warning"}>{tEnum("tdKind", td.kind)}</Badge>
                          {td.reference && <code className="text-[11px]">{td.reference}</code>}
                        </div>
                        <div className="mt-0.5 text-[11px] text-muted-foreground">{formatDateTime(td.created_at)}</div>
                      </Td>
                      <Td>{td.claimant ?? "—"}</Td>
                      <Td>
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 w-20 overflow-hidden rounded-full bg-muted">
                            <div
                              className={`h-full rounded-full ${count >= 3 ? "bg-red-600" : "bg-amber-500"}`}
                              style={{ width: `${Math.min(100, (count / 3) * 100)}%` }}
                            />
                          </div>
                          <span className="tnum font-mono text-[11px]">{count}/3</span>
                          {count >= 3 && <Badge variant="destructive">{t("mod.suspended")}</Badge>}
                        </div>
                      </Td>
                      <Td>
                        {td.reversed_at ? (
                          <Badge variant="success">{t("mod.status.reversed")}</Badge>
                        ) : (
                          <Badge variant="warning">{t("mod.status.active", { vis: tEnum("vis", td.visibility) })}</Badge>
                        )}
                      </Td>
                      <Td className="text-right">
                        {!td.reversed_at && isAdmin ? (
                          <Button size="sm" variant="outline" disabled={reverseTdMut.isPending} onClick={() => reverseTdMut.mutate(td.id)}>
                            {t("mod.btn.reverse")}
                          </Button>
                        ) : (
                          <span className="text-[11px] text-muted-foreground">
                            {td.reversed_at ? t("mod.reversedLabel") : t("common.adminOnly")}
                          </span>
                        )}
                      </Td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </Table>
        </TabsContent>

        <TabsContent value="comments" className="flex flex-col gap-3">
          <Input
            value={commentQ}
            onChange={(e) => setCommentQ(e.target.value)}
            placeholder={t("mod.comments.filterPlaceholder")}
            className="max-w-sm"
          />
          <Table>
            <thead>
              <tr>
                <Th>{t("mod.comments.col.authorRepo")}</Th>
                <Th>{t("mod.comments.col.body")}</Th>
                <Th>{t("mod.comments.col.posted")}</Th>
                <Th className="text-right">{t("common.action")}</Th>
              </tr>
            </thead>
            <tbody>
              {(commentsData?.comments ?? []).length === 0 ? (
                <tr>
                  <Td colSpan={4} className="py-8 text-center text-muted-foreground">
                    {t("mod.comments.empty")}
                  </Td>
                </tr>
              ) : (
                (commentsData?.comments ?? []).map((c) => (
                  <tr key={c.id}>
                    <Td>
                      <div className="font-medium">
                        {c.author_name}{" "}
                        {c.author_github ? <span className="font-mono text-[11px] text-muted-foreground">@{c.author_github}</span> : null}
                      </div>
                      <div className="font-mono text-[11px] text-muted-foreground">{c.repo}</div>
                    </Td>
                    <Td className={c.deleted ? "italic text-muted-foreground" : "max-w-lg whitespace-pre-wrap"}>
                      {c.deleted ? t("mod.comments.tombstone") : c.body}
                    </Td>
                    <Td className="text-muted-foreground whitespace-nowrap">{formatRelative(c.created_at, locale)}</Td>
                    <Td className="text-right">
                      {c.deleted ? (
                        <Badge>{t("mod.comments.deletedBadge")}</Badge>
                      ) : (
                        <Button size="sm" variant="destructive" disabled={delCommentMut.isPending} onClick={() => delCommentMut.mutate(c.id)}>
                          <Trash2 className="h-3 w-3" />
                          {t("common.delete")}
                        </Button>
                      )}
                    </Td>
                  </tr>
                ))
              )}
            </tbody>
          </Table>
        </TabsContent>
      </Tabs>

      <Dialog open={newTdOpen} onOpenChange={setNewTdOpen}>
        <DialogContent>
          <DialogTitle>{t("mod.dialog.title")}</DialogTitle>
          <DialogDescription>
            {t("mod.dialog.descPrefix")}
            <code>takedowns</code>
            {t("mod.dialog.descMid")}
            <code>infringer_strikes</code>
            {t("mod.dialog.descSuffix")}
          </DialogDescription>
          <div className="mt-3 flex flex-col gap-2.5">
            <Input value={tdRepo} onChange={(e) => setTdRepo(e.target.value)} className="font-mono" placeholder="github.com/owner/repo" />
            <div className="grid grid-cols-2 gap-2">
              <NativeSelect value={tdKind} onChange={(e) => setTdKind(e.target.value)}>
                <option value="dmca">{tEnum("tdKind", "dmca")}</option>
                <option value="policy">{tEnum("tdKind", "policy")}</option>
                <option value="malware">{tEnum("tdKind", "malware")}</option>
              </NativeSelect>
              <NativeSelect value={tdVis} onChange={(e) => setTdVis(e.target.value)}>
                <option value="unpublished">{t("mod.dialog.visUnpublished")}</option>
                {isAdmin && <option value="blocked">{t("mod.dialog.visBlocked")}</option>}
              </NativeSelect>
            </div>
            <Input value={tdClaimant} onChange={(e) => setTdClaimant(e.target.value)} placeholder={t("mod.dialog.claimantPlaceholder")} />
            <Input value={tdRef} onChange={(e) => setTdRef(e.target.value)} placeholder={t("mod.dialog.refPlaceholder")} />
            <Textarea value={tdReason} onChange={(e) => setTdReason(e.target.value)} placeholder={t("mod.dialog.reasonPlaceholder")} />
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setNewTdOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="destructive" disabled={!tdRepo.trim() || createTdMut.isPending} onClick={() => createTdMut.mutate()}>
              {t("mod.dialog.submit")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
