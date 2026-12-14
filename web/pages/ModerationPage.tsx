import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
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
      toast(`Recorded ${tdKind.toUpperCase()} takedown for ${tdRepo}`);
      setNewTdOpen(false);
      setTdRepo("");
      setTdClaimant("");
      setTdRef("");
      setTdReason("");
      void qc.invalidateQueries({ queryKey: ["dmca"] });
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Takedown failed", "error"),
  });

  const reverseTdMut = useMutation({
    mutationFn: (id: number) =>
      apiFetch(`/api/v1/dmca/takedowns/${id}/reverse`, {
        method: "POST",
        body: { reason: "Valid counter-notice received", restore: true },
      }),
    onSuccess: () => {
      toast("Reversed takedown and recomputed repeat-infringer strikes");
      void qc.invalidateQueries({ queryKey: ["dmca"] });
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Reversal failed", "error"),
  });

  const delCommentMut = useMutation({
    mutationFn: (id: number) => apiFetch(`/api/v1/comments/${id}`, { method: "DELETE" }),
    onSuccess: (_res, id) => {
      toast(`Deleted comment #${id}`);
      void qc.invalidateQueries({ queryKey: ["comments"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Delete failed", "error"),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-bold tracking-tight">DMCA Takedowns &amp; Community Comments</h1>
          <p className="text-xs text-muted-foreground">
            Copyright takedown ledger, 3-strike repeat-infringer enforcement, and cross-gizlet comment moderation.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Tabs value={tab} onValueChange={setTab}>
            <TabsList>
              <TabsTrigger value="dmca">DMCA &amp; Strikes ({dmcaData?.takedowns.length ?? 0})</TabsTrigger>
              <TabsTrigger value="comments">
                Comments ({(commentsData?.comments ?? []).filter((c) => !c.deleted).length})
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {tab === "dmca" && (
            <Button variant="default" size="sm" onClick={() => setNewTdOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              New Takedown
            </Button>
          )}
        </div>
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsContent value="dmca">
          <Table>
            <thead>
              <tr>
                <Th>Repository / Owner Key</Th>
                <Th>Kind &amp; Reference</Th>
                <Th>Claimant</Th>
                <Th>Strikes</Th>
                <Th>Status</Th>
                <Th className="text-right">Action</Th>
              </tr>
            </thead>
            <tbody>
              {(dmcaData?.takedowns ?? []).length === 0 ? (
                <tr>
                  <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                    No takedown records.
                  </Td>
                </tr>
              ) : (
                (dmcaData?.takedowns ?? []).map((t) => {
                  const st = strikeByOwner.get(t.owner_key);
                  const count = st?.strike_count ?? 0;
                  return (
                    <tr key={t.id}>
                      <Td>
                        <div className="font-mono font-medium">{t.repo}</div>
                        <div className="font-mono text-[11px] text-muted-foreground">{t.owner_key}</div>
                      </Td>
                      <Td>
                        <div className="flex items-center gap-1.5">
                          <Badge variant={t.kind === "dmca" ? "destructive" : "warning"}>{t.kind}</Badge>
                          {t.reference && <code className="text-[11px]">{t.reference}</code>}
                        </div>
                        <div className="mt-0.5 text-[11px] text-muted-foreground">{formatDateTime(t.created_at)}</div>
                      </Td>
                      <Td>{t.claimant ?? "—"}</Td>
                      <Td>
                        <div className="flex items-center gap-2">
                          <div className="h-1.5 w-20 overflow-hidden rounded-full bg-muted">
                            <div
                              className={`h-full rounded-full ${count >= 3 ? "bg-red-600" : "bg-amber-500"}`}
                              style={{ width: `${Math.min(100, (count / 3) * 100)}%` }}
                            />
                          </div>
                          <span className="tnum font-mono text-[11px]">{count}/3</span>
                          {count >= 3 && <Badge variant="destructive">SUSPENDED</Badge>}
                        </div>
                      </Td>
                      <Td>
                        {t.reversed_at ? (
                          <Badge variant="success">reversed</Badge>
                        ) : (
                          <Badge variant="warning">active ({t.visibility})</Badge>
                        )}
                      </Td>
                      <Td className="text-right">
                        {!t.reversed_at && isAdmin ? (
                          <Button size="sm" variant="outline" disabled={reverseTdMut.isPending} onClick={() => reverseTdMut.mutate(t.id)}>
                            Counter-Notice Reverse
                          </Button>
                        ) : (
                          <span className="text-[11px] text-muted-foreground">
                            {t.reversed_at ? "Reversed" : "Admin only"}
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
            placeholder="Filter comments by repo, author, or text…"
            className="max-w-sm"
          />
          <Table>
            <thead>
              <tr>
                <Th>Author &amp; Repo</Th>
                <Th>Body</Th>
                <Th>Posted</Th>
                <Th className="text-right">Action</Th>
              </tr>
            </thead>
            <tbody>
              {(commentsData?.comments ?? []).length === 0 ? (
                <tr>
                  <Td colSpan={4} className="py-8 text-center text-muted-foreground">
                    No comments found.
                  </Td>
                </tr>
              ) : (
                (commentsData?.comments ?? []).map((c) => (
                  <tr key={c.id}>
                    <Td>
                      <div className="font-medium">
                        {c.author_name} {c.author_github ? <span className="font-mono text-[11px] text-muted-foreground">@{c.author_github}</span> : null}
                      </div>
                      <div className="font-mono text-[11px] text-muted-foreground">{c.repo}</div>
                    </Td>
                    <Td className={c.deleted ? "italic text-muted-foreground" : "max-w-lg whitespace-pre-wrap"}>
                      {c.deleted ? "(deleted tombstone)" : c.body}
                    </Td>
                    <Td className="text-muted-foreground whitespace-nowrap">{formatRelative(c.created_at)}</Td>
                    <Td className="text-right">
                      {c.deleted ? (
                        <Badge>deleted</Badge>
                      ) : (
                        <Button size="sm" variant="destructive" disabled={delCommentMut.isPending} onClick={() => delCommentMut.mutate(c.id)}>
                          <Trash2 className="h-3 w-3" />
                          Delete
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
          <DialogTitle>Record Takedown</DialogTitle>
          <DialogDescription>
            Takes down an indexed Gizlet and records a row in <code>takedowns</code> (updating{" "}
            <code>infringer_strikes</code> for DMCA).
          </DialogDescription>
          <div className="mt-3 flex flex-col gap-2.5">
            <Input value={tdRepo} onChange={(e) => setTdRepo(e.target.value)} className="font-mono" placeholder="github.com/owner/repo" />
            <div className="grid grid-cols-2 gap-2">
              <NativeSelect value={tdKind} onChange={(e) => setTdKind(e.target.value)}>
                <option value="dmca">dmca</option>
                <option value="policy">policy</option>
                <option value="malware">malware</option>
              </NativeSelect>
              <NativeSelect value={tdVis} onChange={(e) => setTdVis(e.target.value)}>
                <option value="unpublished">unpublished</option>
                {isAdmin && <option value="blocked">blocked (purges R2)</option>}
              </NativeSelect>
            </div>
            <Input value={tdClaimant} onChange={(e) => setTdClaimant(e.target.value)} placeholder="Claimant" />
            <Input value={tdRef} onChange={(e) => setTdRef(e.target.value)} placeholder="Case reference (e.g. DMCA-2026-042)" />
            <Textarea value={tdReason} onChange={(e) => setTdReason(e.target.value)} placeholder="Reason / notice summary" />
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setNewTdOpen(false)}>
              Cancel
            </Button>
            <Button variant="destructive" disabled={!tdRepo.trim() || createTdMut.isPending} onClick={() => createTdMut.mutate()}>
              Submit Takedown
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
