import * as React from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { formatDateTime, formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, NativeSelect, Textarea } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Sheet,
  SheetContent,
  Switch,
  Table,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Td,
  Th,
} from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";

interface GizletItem {
  repo: string;
  name: string;
  owner: string;
  kind: string;
  category: string;
  platform: string | null;
  source: "github" | "hosted";
  version: string | null;
  visibility: "listed" | "published" | "unpublished" | "blocked";
  locked: boolean;
  reason: string | null;
  publish: boolean;
  marks: string[];
  awesome: boolean;
  scanned: boolean;
  score: number;
  flame: number;
  downloads: number;
  warnings: string[];
  updated_at: string;
}

interface GizletDetailResponse {
  gizlet: GizletItem;
  owner_key: string;
  strikes: { strike_count: number; blocked_at: number | null };
  releases: {
    tag: string;
    version: string;
    status: string;
    revision: number;
    error: string | null;
    warnings: string[];
    scan: { result: string } | null;
    packages: { file: string; target: string; tier: string; size: number | null }[];
  }[];
  takedowns: {
    id: number;
    kind: string;
    visibility: string;
    claimant: string | null;
    reference: string | null;
    reason: string | null;
    created_at: string;
    reversed_at: string | null;
  }[];
  notes: { id: number; author_name: string; body: string; created_at: string }[];
}

interface FeaturedCollection {
  id: string;
  title: string;
  titles?: Record<string, string>;
  layout: "hero" | "row" | "grid";
  repos: string[];
}

function visBadge(v: string) {
  const variant = v === "listed" ? "success" : v === "published" ? "info" : v === "unpublished" ? "warning" : "destructive";
  return (
    <Badge variant={variant} dot>
      {v}
    </Badge>
  );
}

const colHelper = createColumnHelper<GizletItem>();

export function GizletsPage({ session }: { session: SessionInfo }) {
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = React.useState(params.get("tab") ?? "all");
  const [search, setSearch] = React.useState("");
  const [visFilter, setVisFilter] = React.useState("");
  const [kindFilter, setKindFilter] = React.useState("");
  const [sourceFilter, setSourceFilter] = React.useState("");
  const [warnFilter, setWarnFilter] = React.useState("");
  const [publishFilter, setPublishFilter] = React.useState("");
  const [sort, setSort] = React.useState("updated");
  const [inspectRepo, setInspectRepo] = React.useState<string | null>(params.get("inspect"));

  React.useEffect(() => {
    const target = params.get("inspect");
    if (target) setInspectRepo(target);
  }, [params]);

  const queryStr = React.useMemo(() => {
    const p = new URLSearchParams();
    if (search.trim()) p.set("q", search.trim());
    if (visFilter) p.set("visibility", visFilter);
    if (kindFilter) p.set("kind", kindFilter);
    if (sourceFilter) p.set("source", sourceFilter);
    if (warnFilter) p.set("warnings", warnFilter);
    if (publishFilter) p.set("publish", publishFilter);
    p.set("sort", sort);
    p.set("limit", "100");
    return p.toString();
  }, [search, visFilter, kindFilter, sourceFilter, warnFilter, publishFilter, sort]);

  const { data, isLoading } = useQuery({
    queryKey: ["gizlets", queryStr],
    queryFn: () => apiFetch<{ gizlets: GizletItem[]; more: boolean; admin: boolean }>(`/api/v1/gizlets?${queryStr}`),
  });

  const columns = React.useMemo(
    () => [
      colHelper.accessor("name", {
        header: "Gizlet",
        cell: (info) => {
          const g = info.row.original;
          return (
            <div>
              <div className="font-medium text-foreground">{g.name}</div>
              <div className="font-mono text-[11px] text-muted-foreground">{g.repo}</div>
            </div>
          );
        },
      }),
      colHelper.accessor("kind", {
        header: "Kind / Platform",
        cell: (info) => {
          const g = info.row.original;
          return (
            <div className="flex flex-wrap gap-1">
              <Badge>{g.kind}</Badge>
              {g.platform && <Badge className="font-mono">{g.platform}</Badge>}
              {!g.publish && <Badge variant="warning">publish=false</Badge>}
            </div>
          );
        },
      }),
      colHelper.accessor("version", {
        header: "Version",
        cell: (info) => <span className="font-mono">{info.getValue() ? `v${info.getValue()}` : "—"}</span>,
      }),
      colHelper.accessor("visibility", {
        header: "Visibility",
        cell: (info) => (
          <div className="flex items-center gap-1.5">
            {visBadge(info.getValue())}
            {info.row.original.locked && <span className="text-[10.5px] text-muted-foreground">locked</span>}
          </div>
        ),
      }),
      colHelper.display({
        id: "marks",
        header: "Marks & Warnings",
        cell: (info) => {
          const g = info.row.original;
          return (
            <div className="flex flex-wrap gap-1">
              {g.awesome && <Badge variant="success">awesome</Badge>}
              {g.scanned && <Badge variant="info">scanned</Badge>}
              {g.warnings.length > 0 && <Badge variant="warning">{g.warnings.length} warn</Badge>}
              {!g.awesome && !g.scanned && !g.warnings.length && <span className="text-muted-foreground">—</span>}
            </div>
          );
        },
      }),
      colHelper.accessor("flame", {
        header: "Flame",
        cell: (info) => <span className="tnum font-mono">{info.getValue().toLocaleString()}</span>,
      }),
      colHelper.accessor("updated_at", {
        header: "Updated",
        cell: (info) => <span className="text-muted-foreground">{formatRelative(info.getValue())}</span>,
      }),
    ],
    [],
  );

  const table = useReactTable({
    data: data?.gizlets ?? [],
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  const closeSheet = () => {
    setInspectRepo(null);
    if (params.has("inspect")) {
      const next = new URLSearchParams(params);
      next.delete("inspect");
      setParams(next, { replace: true });
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold tracking-tight">Gizlets &amp; Store Featured</h1>
          <p className="text-xs text-muted-foreground">
            Click any row to inspect releases, adjust visibility, toggle <code>awesome</code>, or edit live D1{" "}
            <code>collections</code>.
          </p>
        </div>
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="all">All Gizlets ({data?.gizlets.length ?? 0})</TabsTrigger>
            <TabsTrigger value="featured">Store Featured</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsContent value="all" className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search repo, name, owner, app_id…"
              className="w-64"
            />
            <div className="flex flex-wrap gap-1">
              {(["", "listed", "published", "unpublished", "blocked"] as const).map((v) => (
                <Button key={v || "all"} size="sm" variant={visFilter === v ? "default" : "outline"} onClick={() => setVisFilter(v)}>
                  {v || "All"}
                </Button>
              ))}
            </div>
            <NativeSelect value={kindFilter} onChange={(e) => setKindFilter(e.target.value)} aria-label="Filter kind">
              <option value="">All kinds</option>
              <option value="app">app</option>
              <option value="service">service</option>
              <option value="runtime">runtime</option>
            </NativeSelect>
            <NativeSelect value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value)} aria-label="Filter source">
              <option value="">All sources</option>
              <option value="github">github</option>
              <option value="hosted">hosted</option>
            </NativeSelect>
            <NativeSelect value={warnFilter} onChange={(e) => setWarnFilter(e.target.value)} aria-label="Filter warnings">
              <option value="">Warnings: any</option>
              <option value="1">Has warnings</option>
              <option value="0">Clean (0 warnings)</option>
            </NativeSelect>
            <NativeSelect value={publishFilter} onChange={(e) => setPublishFilter(e.target.value)} aria-label="Filter publish">
              <option value="">Publish: any</option>
              <option value="1">Opted in</option>
              <option value="0">Opted out (publish=false)</option>
            </NativeSelect>
            <NativeSelect value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort">
              <option value="updated">Sort: Updated</option>
              <option value="flame">Sort: Flame</option>
              <option value="downloads">Sort: Downloads</option>
              <option value="score">Sort: Score</option>
              <option value="name">Sort: Name</option>
            </NativeSelect>
          </div>

          <Table>
            <thead>
              {table.getHeaderGroups().map((hg) => (
                <tr key={hg.id}>
                  {hg.headers.map((header) => (
                    <Th key={header.id}>{flexRender(header.column.columnDef.header, header.getContext())}</Th>
                  ))}
                </tr>
              ))}
            </thead>
            <tbody>
              {isLoading ? (
                <tr>
                  <Td colSpan={columns.length} className="py-8 text-center text-muted-foreground">
                    Loading gizlets…
                  </Td>
                </tr>
              ) : table.getRowModel().rows.length === 0 ? (
                <tr>
                  <Td colSpan={columns.length} className="py-8 text-center text-muted-foreground">
                    No gizlets match the current filters.
                  </Td>
                </tr>
              ) : (
                table.getRowModel().rows.map((row) => (
                  <tr
                    key={row.id}
                    onClick={() => setInspectRepo(row.original.repo)}
                    className="cursor-pointer hover:bg-muted/60"
                  >
                    {row.getVisibleCells().map((cell) => (
                      <Td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</Td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </Table>
        </TabsContent>

        <TabsContent value="featured">
          <FeaturedEditor />
        </TabsContent>
      </Tabs>

      {inspectRepo && (
        <GizletInspectorSheet
          repo={inspectRepo}
          isAdmin={session.roles.includes("admin")}
          onClose={closeSheet}
        />
      )}
    </div>
  );
}

function GizletInspectorSheet({ repo, isAdmin, onClose }: { repo: string; isAdmin: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();

  const { data, isLoading } = useQuery({
    queryKey: ["gizlet-detail", repo],
    queryFn: () => apiFetch<GizletDetailResponse>(`/api/v1/gizlets/${repo}`),
  });

  const [vis, setVis] = React.useState("auto");
  const [reason, setReason] = React.useState("");
  const [dmca, setDmca] = React.useState(false);
  const [claimant, setClaimant] = React.useState("");
  const [reference, setReference] = React.useState("");
  const [noteBody, setNoteBody] = React.useState("");
  const [deleteDialog, setDeleteDialog] = React.useState(false);
  const [confirmRepo, setConfirmRepo] = React.useState("");

  React.useEffect(() => {
    if (!data) return;
    setVis(data.gizlet.locked ? data.gizlet.visibility : "auto");
    setReason(data.gizlet.reason ?? "");
    setDmca(false);
    setClaimant("");
    setReference("");
  }, [data]);

  const visMut = useMutation({
    mutationFn: () =>
      apiFetch(`/api/v1/gizlets/${repo}/visibility`, {
        method: "POST",
        body: {
          visibility: vis,
          reason: reason.trim() || undefined,
          ...(dmca ? { dmca: true, takedown_kind: "dmca", claimant: claimant.trim() || undefined, reference: reference.trim() || undefined } : {}),
        },
      }),
    onSuccess: () => {
      toast(`Updated visibility for ${repo}`);
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
      void qc.invalidateQueries({ queryKey: ["gizlet-detail", repo] });
      void qc.invalidateQueries({ queryKey: ["overview"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to update visibility", "error"),
  });

  const awesomeMut = useMutation({
    mutationFn: (on: boolean) =>
      apiFetch(`/api/v1/gizlets/${repo}/marks/awesome`, { method: on ? "PUT" : "DELETE", body: on ? {} : undefined }),
    onSuccess: (_res, on) => {
      toast(on ? `Marked ${repo} awesome` : `Removed awesome from ${repo}`);
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
      void qc.invalidateQueries({ queryKey: ["gizlet-detail", repo] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to update mark", "error"),
  });

  const noteMut = useMutation({
    mutationFn: () =>
      apiFetch("/api/v1/notes", { method: "POST", body: { target_type: "gizlet", target_id: repo, body: noteBody } }),
    onSuccess: () => {
      setNoteBody("");
      toast("Added operator note");
      void qc.invalidateQueries({ queryKey: ["gizlet-detail", repo] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to add note", "error"),
  });

  const deleteMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/gizlets/${repo}`, { method: "DELETE" }),
    onSuccess: () => {
      toast(`Permanently deleted ${repo}`);
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
      void qc.invalidateQueries({ queryKey: ["overview"] });
      setDeleteDialog(false);
      onClose();
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Delete failed", "error"),
  });

  const g = data?.gizlet;

  return (
    <>
      <Sheet open onOpenChange={(o) => !o && onClose()}>
        <SheetContent>
          <div className="flex items-start justify-between gap-2 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <DialogTitle className="truncate text-sm font-semibold">{g?.name ?? repo}</DialogTitle>
              <DialogDescription className="truncate font-mono text-[11px]">{repo}</DialogDescription>
            </div>
            <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close">
              <X className="h-4 w-4" />
            </Button>
          </div>

          <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-5">
            {isLoading || !g ? (
              <div className="py-10 text-center text-xs text-muted-foreground">Loading details…</div>
            ) : (
              <>
                <div className="flex flex-wrap gap-1.5">
                  {visBadge(g.visibility)}
                  <Badge>{g.kind}</Badge>
                  {g.version && <Badge className="font-mono">v{g.version}</Badge>}
                  <Badge className="font-mono">{g.source}</Badge>
                  <Badge className="tnum font-mono">score {g.score}</Badge>
                  <Badge className="tnum font-mono">flame {g.flame}</Badge>
                </div>

                <div className="flex flex-col gap-2 rounded-md border border-border p-3">
                  <label className="text-xs font-medium">Visibility</label>
                  <NativeSelect value={vis} onChange={(e) => setVis(e.target.value)} disabled={g.visibility === "blocked" && !isAdmin}>
                    <option value="auto">auto (checks determine visibility)</option>
                    <option value="listed">listed (approved for handheld store)</option>
                    <option value="published">published (web only)</option>
                    <option value="unpublished">unpublished (takedown)</option>
                    {isAdmin && <option value="blocked">blocked (malware / purge R2)</option>}
                  </NativeSelect>

                  <label className="mt-1 text-xs font-medium">Reason / Audit Note</label>
                  <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Editorial approval / DMCA-2026-..." />

                  {(vis === "unpublished" || vis === "blocked") && (
                    <div className="mt-1 flex flex-col gap-2 rounded-md border border-amber-200 bg-amber-50/70 p-2.5 dark:border-amber-900/50 dark:bg-amber-950/30">
                      <label className="flex items-center gap-2 text-xs font-medium">
                        <input type="checkbox" checked={dmca} onChange={(e) => setDmca(e.target.checked)} />
                        Record as DMCA takedown (counts toward 3-strike policy)
                      </label>
                      {dmca && (
                        <div className="grid grid-cols-2 gap-2">
                          <Input value={claimant} onChange={(e) => setClaimant(e.target.value)} placeholder="Claimant" />
                          <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Case reference" />
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex justify-end pt-1">
                    <Button variant="default" size="sm" disabled={visMut.isPending} onClick={() => visMut.mutate()}>
                      Save Visibility
                    </Button>
                  </div>
                </div>

                <div className="flex items-center justify-between rounded-md border border-border px-3.5 py-2.5">
                  <div>
                    <div className="text-xs font-semibold">Awesome Mark</div>
                    <div className="text-[11px] text-muted-foreground">Adds +10 score and +100 Fame once when listed</div>
                  </div>
                  <Switch
                    checked={g.awesome}
                    disabled={awesomeMut.isPending}
                    onCheckedChange={(checked) => awesomeMut.mutate(checked)}
                    aria-label="Toggle awesome mark"
                  />
                </div>

                <div>
                  <h4 className="mb-1.5 text-xs font-semibold">Recent Releases ({data.releases.length})</h4>
                  <div className="flex flex-col gap-1.5">
                    {data.releases.slice(0, 6).map((rel) => (
                      <div key={rel.tag} className="rounded-md border border-border bg-sidebar p-2.5 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="font-mono font-semibold">{rel.tag}</span>
                          <div className="flex items-center gap-1">
                            <Badge variant={rel.status === "ready" ? "success" : rel.status === "failed" ? "destructive" : "warning"}>
                              {rel.status}
                            </Badge>
                            {rel.scan && (
                              <Badge variant={rel.scan.result === "clean" ? "info" : "destructive"}>{rel.scan.result}</Badge>
                            )}
                          </div>
                        </div>
                        {rel.warnings.length > 0 && (
                          <div className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">
                            Warnings: {rel.warnings.join("; ")}
                          </div>
                        )}
                        {rel.error && <div className="mt-1 text-[11px] text-red-600 dark:text-red-400">{rel.error}</div>}
                        <div className="mt-1 font-mono text-[10.5px] text-muted-foreground">
                          {rel.packages.length} package(s) · rev {rel.revision}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div>
                  <h4 className="mb-1.5 text-xs font-semibold">Operator Notes ({data.notes.length})</h4>
                  <div className="flex gap-1.5">
                    <Input
                      value={noteBody}
                      onChange={(e) => setNoteBody(e.target.value)}
                      placeholder="Add internal review note…"
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!noteBody.trim() || noteMut.isPending}
                      onClick={() => noteMut.mutate()}
                    >
                      Add
                    </Button>
                  </div>
                  <div className="mt-2 flex flex-col gap-1.5">
                    {data.notes.map((n) => (
                      <div key={n.id} className="rounded-md border border-border bg-sidebar px-3 py-2 text-xs">
                        <div className="flex justify-between text-[11px] text-muted-foreground">
                          <strong className="text-foreground">{n.author_name}</strong>
                          <span>{formatDateTime(n.created_at)}</span>
                        </div>
                        <p className="mt-1 whitespace-pre-wrap">{n.body}</p>
                      </div>
                    ))}
                  </div>
                </div>

                {isAdmin && (
                  <div className="rounded-md border border-red-200 bg-red-50/70 p-3 dark:border-red-900/50 dark:bg-red-950/30">
                    <div className="text-xs font-semibold text-red-700 dark:text-red-400">Danger Zone (Admin Only)</div>
                    <p className="mt-1 text-[11px] text-muted-foreground">
                      Permanently deletes R2 artifacts and records <code>{repo}</code> in <code>deleted_gizlets</code>{" "}
                      to block re-indexing.
                    </p>
                    <Button variant="destructive" size="sm" className="mt-2" onClick={() => setDeleteDialog(true)}>
                      <Trash2 className="h-3.5 w-3.5" />
                      Delete Permanently
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </SheetContent>
      </Sheet>

      <Dialog open={deleteDialog} onOpenChange={setDeleteDialog}>
        <DialogContent>
          <DialogTitle>Permanently delete {repo}?</DialogTitle>
          <DialogDescription>
            Type <code>{repo}</code> to confirm permanent deletion and R2 cleanup.
          </DialogDescription>
          <Input
            className="mt-3 font-mono"
            value={confirmRepo}
            onChange={(e) => setConfirmRepo(e.target.value)}
            placeholder={repo}
          />
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDeleteDialog(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={confirmRepo.trim() !== repo || deleteMut.isPending}
              onClick={() => deleteMut.mutate()}
            >
              Confirm Permanent Delete
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function FeaturedEditor() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { data, isLoading } = useQuery({
    queryKey: ["featured"],
    queryFn: () => apiFetch<{ collections: FeaturedCollection[] }>("/api/v1/featured"),
  });

  const [cols, setCols] = React.useState<FeaturedCollection[]>([]);
  const [newRepoByCol, setNewRepoByCol] = React.useState<Record<number, string>>({});

  React.useEffect(() => {
    if (data?.collections) setCols(data.collections);
  }, [data]);

  const saveMut = useMutation({
    mutationFn: () => apiFetch<{ collections: FeaturedCollection[] }>("/api/v1/featured", { method: "PUT", body: { collections: cols } }),
    onSuccess: (res) => {
      setCols(res.collections);
      toast("Saved Store Featured collections to D1 (live immediately)");
      void qc.invalidateQueries({ queryKey: ["featured"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to save collections", "error"),
  });

  const addCollection = () => {
    const id = `collection-${cols.length + 1}`;
    setCols([...cols, { id, title: "New Collection", titles: { "zh-CN": "" }, layout: "row", repos: [] }]);
  };

  const moveRepo = (ci: number, ri: number, dir: -1 | 1) => {
    setCols((prev) =>
      prev.map((c, idx) => {
        if (idx !== ci) return c;
        const repos = [...c.repos];
        const target = ri + dir;
        if (target < 0 || target >= repos.length) return c;
        [repos[ri], repos[target]] = [repos[target]!, repos[ri]!];
        return { ...c, repos };
      }),
    );
  };

  if (isLoading) return <div className="py-8 text-center text-xs text-muted-foreground">Loading D1 collections…</div>;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Edits write directly to D1 <code>collections</code> and <code>collection_items</code> — read live by{" "}
          <code>gizlet.io</code> with zero redeploy.
        </p>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={addCollection}>
            <Plus className="h-3.5 w-3.5" />
            Add Collection
          </Button>
          <Button variant="default" size="sm" disabled={saveMut.isPending} onClick={() => saveMut.mutate()}>
            Save to D1
          </Button>
        </div>
      </div>

      {cols.length === 0 && (
        <Card>
          <CardContent className="py-10 text-center text-xs text-muted-foreground">
            D1 <code>collections</code> is currently empty (main site falls back to <code>FEATURED_JSON</code>). Click
            &ldquo;Add Collection&rdquo; to manage live collections here.
          </CardContent>
        </Card>
      )}

      {cols.map((col, ci) => (
        <Card key={`${col.id}-${ci}`}>
          <CardHeader>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={col.id}
                onChange={(e) => setCols(cols.map((c, i) => (i === ci ? { ...c, id: e.target.value } : c)))}
                className="w-36 font-mono"
                placeholder="id"
              />
              <Input
                value={col.title}
                onChange={(e) => setCols(cols.map((c, i) => (i === ci ? { ...c, title: e.target.value } : c)))}
                className="w-44"
                placeholder="English Title"
              />
              <Input
                value={col.titles?.["zh-CN"] ?? ""}
                onChange={(e) =>
                  setCols(
                    cols.map((c, i) =>
                      i === ci ? { ...c, titles: { ...(c.titles ?? {}), "zh-CN": e.target.value } } : c,
                    ),
                  )
                }
                className="w-40"
                placeholder="zh-CN 标题"
              />
              <NativeSelect
                value={col.layout}
                onChange={(e) =>
                  setCols(cols.map((c, i) => (i === ci ? { ...c, layout: e.target.value as FeaturedCollection["layout"] } : c)))
                }
              >
                <option value="hero">hero</option>
                <option value="row">row</option>
                <option value="grid">grid</option>
              </NativeSelect>
            </div>
            <Button variant="destructive" size="sm" onClick={() => setCols(cols.filter((_, i) => i !== ci))}>
              Remove
            </Button>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <div className="flex gap-2">
              <Input
                className="font-mono"
                value={newRepoByCol[ci] ?? ""}
                onChange={(e) => setNewRepoByCol({ ...newRepoByCol, [ci]: e.target.value })}
                placeholder="Add repo (e.g. github.com/gizlet/overeaten or gizlet/browser)"
              />
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  const val = (newRepoByCol[ci] ?? "").trim();
                  if (!val) return;
                  setCols(cols.map((c, i) => (i === ci ? { ...c, repos: [...c.repos, val] } : c)));
                  setNewRepoByCol({ ...newRepoByCol, [ci]: "" });
                }}
              >
                Add Repo
              </Button>
            </div>

            <div className="divide-y divide-border rounded-md border border-border">
              {col.repos.map((r, ri) => (
                <div key={`${r}-${ri}`} className="flex items-center justify-between px-3 py-2 text-xs">
                  <div className="flex items-center gap-3">
                    <span className="font-mono text-muted-foreground">{ri + 1}</span>
                    <span className="font-mono">{r}</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button size="icon" variant="ghost" disabled={ri === 0} onClick={() => moveRepo(ci, ri, -1)}>
                      <ArrowUp className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      disabled={ri === col.repos.length - 1}
                      onClick={() => moveRepo(ci, ri, 1)}
                    >
                      <ArrowDown className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      onClick={() =>
                        setCols(cols.map((c, i) => (i === ci ? { ...c, repos: c.repos.filter((_, j) => j !== ri) } : c)))
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5 text-red-500" />
                    </Button>
                  </div>
                </div>
              ))}
              {col.repos.length === 0 && (
                <div className="py-4 text-center text-xs text-muted-foreground">No repositories in this collection.</div>
              )}
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
