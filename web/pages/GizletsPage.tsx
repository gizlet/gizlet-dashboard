import * as React from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from "@tanstack/react-table";
import { Download, LayoutGrid, Shield, Sparkles, Star, Trash2, X } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import {
  ALL_SHELVES,
  FILTERABLE_PLATFORMS,
  isKnownPermission,
  isPrivilegedPermission,
  shelfBadgeVariant,
  shouldShowPlatformBadge,
  STORE_SHELVES,
  type GizletShelf,
  type StoreShelf,
} from "@/lib/catalog";
import { useI18n } from "@/lib/i18n";
import { formatDateTime, formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, NativeSelect } from "@/components/ui/input";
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
  names?: Record<string, string>;
  owner: string;
  kind: string;
  category: string;
  shelf: GizletShelf;
  subcategories: string[];
  tags: string[];
  permissions: string[];
  platform: string | null;
  source: "github" | "hosted";
  version: string | null;
  app_package_limit_mib: number | null;
  visibility: "listed" | "published" | "unpublished" | "blocked";
  locked: boolean;
  reason: string | null;
  publish: boolean;
  awesome: boolean;
  hero: boolean;
  requires_local_assets?: boolean;
  cover_url?: string | null;
  marks: string[];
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

interface FeaturedGizletItem extends GizletItem {
  created_at: string;
  rank_score: number;
}

function visBadge(v: string, label: string) {
  const variant = v === "listed" ? "success" : v === "published" ? "info" : v === "unpublished" ? "warning" : "destructive";
  return (
    <Badge variant={variant} dot>
      {label}
    </Badge>
  );
}

function awesomeBadge(label: string) {
  return (
    <Badge variant="violet">
      <Star className="h-2.5 w-2.5 fill-current" />
      {label}
    </Badge>
  );
}

function heroBadge(label: string) {
  return (
    <Badge variant="warning">
      <Sparkles className="h-2.5 w-2.5" />
      {label}
    </Badge>
  );
}

function shelfBadge(shelf: GizletShelf, label: string) {
  return (
    <Badge variant={shelfBadgeVariant(shelf)}>
      {shelf === "installer" && <Download className="h-2.5 w-2.5" />}
      {shelf === "launcher" && <LayoutGrid className="h-2.5 w-2.5" />}
      {label}
    </Badge>
  );
}

function useToggleAwesome() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { t } = useI18n();
  return useMutation({
    mutationFn: ({ repo, awesome }: { repo: string; awesome: boolean }) =>
      apiFetch<{ gizlet: GizletItem }>(`/api/v1/gizlets/${repo}/awesome`, {
        method: awesome ? "PUT" : "DELETE",
      }),
    onSuccess: (_data, { repo, awesome }) => {
      toast(t(awesome ? "gizlets.toast.awesomeSet" : "gizlets.toast.awesomeCleared", { repo }));
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
      void qc.invalidateQueries({ queryKey: ["featured"] });
      void qc.invalidateQueries({ queryKey: ["gizlet-detail", repo] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("gizlets.toast.awesomeFailed"), "error"),
  });
}

function useToggleHero() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { t } = useI18n();
  return useMutation({
    mutationFn: ({ repo, hero }: { repo: string; hero: boolean }) =>
      apiFetch<{ gizlet: GizletItem }>(`/api/v1/gizlets/${repo}/hero`, {
        method: hero ? "PUT" : "DELETE",
      }),
    onSuccess: (_data, { repo, hero }) => {
      toast(t(hero ? "gizlets.toast.heroSet" : "gizlets.toast.heroCleared", { repo }));
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
      void qc.invalidateQueries({ queryKey: ["featured"] });
      void qc.invalidateQueries({ queryKey: ["gizlet-detail", repo] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("gizlets.toast.heroFailed"), "error"),
  });
}

const colHelper = createColumnHelper<GizletItem>();

export function GizletsPage({ session }: { session: SessionInfo }) {
  const [params, setParams] = useSearchParams();
  const initialShelf = params.get("shelf") ?? "";
  const initialPlatform = params.get("platform") ?? "";
  const [tab, setTab] = React.useState(params.get("tab") ?? "all");
  const [search, setSearch] = React.useState("");
  const [visFilter, setVisFilter] = React.useState("");
  const [shelfFilter, setShelfFilter] = React.useState(
    (ALL_SHELVES as readonly string[]).includes(initialShelf) ? initialShelf : "",
  );
  const [platformFilter, setPlatformFilter] = React.useState(initialPlatform);
  const [kindFilter, setKindFilter] = React.useState("");
  const [sourceFilter, setSourceFilter] = React.useState("");
  const [warnFilter, setWarnFilter] = React.useState("");
  const [publishFilter, setPublishFilter] = React.useState("");
  const [awesomeFilter, setAwesomeFilter] = React.useState("");
  const [heroFilter, setHeroFilter] = React.useState("");
  const [localAssetsFilter, setLocalAssetsFilter] = React.useState("");
  const [sort, setSort] = React.useState("updated");
  const [inspectRepo, setInspectRepo] = React.useState<string | null>(params.get("inspect"));
  const { locale, t, tEnum, localizedName } = useI18n();
  const canCurate = session.abilities.gizlets;
  const awesomeMut = useToggleAwesome();
  const heroMut = useToggleHero();

  const { data: platformsData } = useQuery({
    queryKey: ["platforms"],
    queryFn: () =>
      apiFetch<{ platforms: { id: string; name: string; names: Record<string, string>; enabled: boolean }[] }>(
        "/api/v1/platforms",
      ),
    staleTime: 60_000,
  });
  const filterPlatforms = React.useMemo(() => {
    if (platformsData?.platforms?.length) {
      return platformsData.platforms
        .filter((p) => p.enabled)
        .map((p) => ({ id: p.id, label: localizedName(p.names, p.name) }));
    }
    return FILTERABLE_PLATFORMS.map((id) => ({ id, label: id }));
  }, [platformsData, localizedName]);

  React.useEffect(() => {
    const target = params.get("inspect");
    if (target) setInspectRepo(target);
  }, [params]);

  const queryStr = React.useMemo(() => {
    const p = new URLSearchParams();
    if (search.trim()) p.set("q", search.trim());
    if (visFilter) p.set("visibility", visFilter);
    if (shelfFilter) p.set("shelf", shelfFilter);
    if (platformFilter) p.set("platform", platformFilter);
    if (kindFilter) p.set("kind", kindFilter);
    if (sourceFilter) p.set("source", sourceFilter);
    if (warnFilter) p.set("warnings", warnFilter);
    if (publishFilter) p.set("publish", publishFilter);
    if (awesomeFilter) p.set("awesome", awesomeFilter);
    if (heroFilter) p.set("hero", heroFilter);
    if (localAssetsFilter) p.set("requires_local_assets", localAssetsFilter);
    p.set("sort", sort);
    p.set("limit", "100");
    return p.toString();
  }, [search, visFilter, shelfFilter, platformFilter, kindFilter, sourceFilter, warnFilter, publishFilter, awesomeFilter, heroFilter, localAssetsFilter, sort]);

  const { data, isLoading } = useQuery({
    queryKey: ["gizlets", queryStr],
    queryFn: () => apiFetch<{ gizlets: GizletItem[]; more: boolean; admin: boolean }>(`/api/v1/gizlets?${queryStr}`),
  });

  const columns = React.useMemo(
    () => [
      colHelper.accessor("name", {
        header: t("gizlets.col.gizlet"),
        cell: (info) => {
          const g = info.row.original;
          return (
            <div>
              <div className="font-medium text-foreground">{localizedName(g.names, g.name)}</div>
              <div className="font-mono text-[11px] text-muted-foreground">{g.repo}</div>
            </div>
          );
        },
      }),
      colHelper.accessor("shelf", {
        header: t("gizlets.col.kindPlatform"),
        cell: (info) => {
          const g = info.row.original;
          return (
            <div className="flex flex-wrap gap-1">
              {shelfBadge(g.shelf, tEnum("shelf", g.shelf))}
              {shouldShowPlatformBadge(g.platform, g.shelf) && g.platform && (
                <Badge className="font-mono">{g.platform}</Badge>
              )}
              {!g.publish && <Badge variant="warning">publish=false</Badge>}
            </div>
          );
        },
      }),
      colHelper.accessor("version", {
        header: t("gizlets.col.version"),
        cell: (info) => <span className="whitespace-nowrap font-mono">{info.getValue() ? `v${info.getValue()}` : "—"}</span>,
      }),
      colHelper.accessor("visibility", {
        header: t("gizlets.col.visibility"),
        cell: (info) => (
          <div className="flex items-center gap-1.5 whitespace-nowrap">
            {visBadge(info.getValue(), tEnum("vis", info.getValue()))}
            {info.row.original.locked && <span className="text-[10.5px] text-muted-foreground">{t("gizlets.locked")}</span>}
          </div>
        ),
      }),
      colHelper.display({
        id: "marks",
        header: t("gizlets.col.marksWarnings"),
        cell: (info) => {
          const g = info.row.original;
          return (
            <div className="flex flex-wrap gap-1">
              {g.hero && heroBadge(t("gizlets.mark.hero"))}
              {g.awesome && awesomeBadge(t("gizlets.mark.awesome"))}
              {g.requires_local_assets && <Badge variant="warning">{t("gizlets.mark.localAssets")}</Badge>}
              {g.scanned && <Badge variant="info">{t("gizlets.mark.scanned")}</Badge>}
              {g.warnings.length > 0 && (
                <Badge variant="warning">{t("gizlets.mark.warnCount", { n: g.warnings.length })}</Badge>
              )}
              {!g.hero && !g.awesome && !g.requires_local_assets && !g.scanned && !g.warnings.length && (
                <span className="text-muted-foreground">—</span>
              )}
            </div>
          );
        },
      }),
      ...(canCurate
        ? [
            colHelper.display({
              id: "awesome",
              header: () => <div className="text-center">{t("gizlets.col.awesome")}</div>,
              cell: (info) => {
                const g = info.row.original;
                if (g.kind === "runtime" || (g.requires_local_assets && !g.awesome)) {
                  const hint = g.kind === "runtime" ? t("gizlets.awesome.runtimeHint") : t("gizlets.awesome.localAssetsHint");
                  return (
                    <div className="flex justify-center" title={hint}>
                      <span className="text-muted-foreground">—</span>
                    </div>
                  );
                }
                return (
                  <div className="flex justify-center" onClick={(e) => e.stopPropagation()}>
                    <Switch
                      checked={g.awesome}
                      disabled={awesomeMut.isPending}
                      aria-label={t("gizlets.awesome.toggleAria", { name: localizedName(g.names, g.name) })}
                      onCheckedChange={(checked) => awesomeMut.mutate({ repo: g.repo, awesome: checked })}
                    />
                  </div>
                );
              },
            }),
            colHelper.display({
              id: "hero",
              header: () => <div className="text-center">{t("gizlets.col.hero")}</div>,
              cell: (info) => {
                const g = info.row.original;
                if (g.kind === "runtime" || (g.requires_local_assets && !g.hero)) {
                  const hint = g.kind === "runtime" ? t("gizlets.hero.runtimeHint") : t("gizlets.hero.localAssetsHint");
                  return (
                    <div className="flex justify-center" title={hint}>
                      <span className="text-muted-foreground">—</span>
                    </div>
                  );
                }
                return (
                  <div className="flex justify-center" onClick={(e) => e.stopPropagation()}>
                    <Switch
                      checked={g.hero}
                      disabled={heroMut.isPending}
                      aria-label={t("gizlets.hero.toggleAria", { name: localizedName(g.names, g.name) })}
                      onCheckedChange={(checked) => heroMut.mutate({ repo: g.repo, hero: checked })}
                    />
                  </div>
                );
              },
            }),
          ]
        : []),
      colHelper.accessor("flame", {
        header: () => <div className="text-right">{t("gizlets.col.flame")}</div>,
        cell: (info) => <div className="tnum text-right font-mono">{info.getValue().toLocaleString()}</div>,
      }),
      colHelper.accessor("updated_at", {
        header: t("gizlets.col.updated"),
        cell: (info) => <span className="whitespace-nowrap text-muted-foreground">{formatRelative(info.getValue(), locale)}</span>,
      }),
    ],
    [locale, t, tEnum, localizedName, canCurate, awesomeMut.isPending, awesomeMut.mutate, heroMut.isPending, heroMut.mutate],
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
    <Tabs value={tab} onValueChange={setTab} className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1 className="text-lg font-bold leading-snug tracking-tight">{t("gizlets.title")}</h1>
          <p className="text-xs leading-relaxed text-muted-foreground">{t("gizlets.subtitle")}</p>
        </div>
        <TabsList className="shrink-0">
          <TabsTrigger value="all">{t("gizlets.tab.all", { n: data?.gizlets.length ?? 0 })}</TabsTrigger>
          <TabsTrigger value="featured">{t("gizlets.tab.featured")}</TabsTrigger>
        </TabsList>
      </div>

      <TabsContent value="all" className="flex flex-col gap-4">
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("gizlets.searchPlaceholder")}
              className="w-full sm:w-64"
            />
            <div className="flex flex-wrap items-center gap-1.5">
              {(["", "listed", "published", "unpublished", "blocked"] as const).map((v) => (
                <Button key={v || "all"} variant={visFilter === v ? "default" : "outline"} onClick={() => setVisFilter(v)}>
                  {v ? tEnum("vis", v) : t("common.all")}
                </Button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect
              value={shelfFilter}
              onChange={(e) => setShelfFilter(e.target.value)}
              aria-label={t("gizlets.filter.shelfAria")}
              className="w-full sm:w-auto"
            >
              <option value="">{t("gizlets.filter.allShelves")}</option>
              {ALL_SHELVES.map((s) => (
                <option key={s} value={s}>
                  {tEnum("shelf", s)}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              value={platformFilter}
              onChange={(e) => setPlatformFilter(e.target.value)}
              aria-label={t("gizlets.filter.platformAria")}
              className="w-full sm:w-auto"
            >
              <option value="">{t("gizlets.filter.allPlatforms")}</option>
              {filterPlatforms.map((plat) => (
                <option key={plat.id} value={plat.id}>
                  {plat.label === plat.id ? plat.id : `${plat.label} (${plat.id})`}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value)}
              aria-label={t("gizlets.filter.kindAria")}
              className="w-full sm:w-auto"
            >
              <option value="">{t("gizlets.filter.allKinds")}</option>
              <option value="app">{tEnum("kind", "app")}</option>
              <option value="service">{tEnum("kind", "service")}</option>
              <option value="runtime">{tEnum("kind", "runtime")}</option>
            </NativeSelect>
            <NativeSelect
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value)}
              aria-label={t("gizlets.filter.sourceAria")}
              className="w-full sm:w-auto"
            >
              <option value="">{t("gizlets.filter.allSources")}</option>
              <option value="github">{tEnum("source", "github")}</option>
              <option value="hosted">{tEnum("source", "hosted")}</option>
            </NativeSelect>
            <NativeSelect
              value={warnFilter}
              onChange={(e) => setWarnFilter(e.target.value)}
              aria-label={t("gizlets.filter.warningsAria")}
              className="w-full sm:w-auto"
            >
              <option value="">{t("gizlets.filter.warningsAny")}</option>
              <option value="1">{t("gizlets.filter.warningsYes")}</option>
              <option value="0">{t("gizlets.filter.warningsNo")}</option>
            </NativeSelect>
            <NativeSelect
              value={publishFilter}
              onChange={(e) => setPublishFilter(e.target.value)}
              aria-label={t("gizlets.filter.publishAria")}
              className="w-full sm:w-auto"
            >
              <option value="">{t("gizlets.filter.publishAny")}</option>
              <option value="1">{t("gizlets.filter.publishYes")}</option>
              <option value="0">{t("gizlets.filter.publishNo")}</option>
            </NativeSelect>
            <NativeSelect
              value={awesomeFilter}
              onChange={(e) => setAwesomeFilter(e.target.value)}
              aria-label={t("gizlets.filter.awesomeAria")}
              className="w-full sm:w-auto"
            >
              <option value="">{t("gizlets.filter.awesomeAny")}</option>
              <option value="1">{t("gizlets.filter.awesomeYes")}</option>
              <option value="0">{t("gizlets.filter.awesomeNo")}</option>
            </NativeSelect>
            <NativeSelect
              value={heroFilter}
              onChange={(e) => setHeroFilter(e.target.value)}
              aria-label={t("gizlets.filter.heroAria")}
              className="w-full sm:w-auto"
            >
              <option value="">{t("gizlets.filter.heroAny")}</option>
              <option value="1">{t("gizlets.filter.heroYes")}</option>
              <option value="0">{t("gizlets.filter.heroNo")}</option>
            </NativeSelect>
            <NativeSelect
              value={localAssetsFilter}
              onChange={(e) => setLocalAssetsFilter(e.target.value)}
              aria-label={t("gizlets.filter.localAssetsAria")}
              className="w-full sm:w-auto"
            >
              <option value="">{t("gizlets.filter.localAssetsAny")}</option>
              <option value="0">{t("gizlets.filter.localAssetsNo")}</option>
              <option value="1">{t("gizlets.filter.localAssetsYes")}</option>
            </NativeSelect>
            <NativeSelect
              value={sort}
              onChange={(e) => setSort(e.target.value)}
              aria-label={t("gizlets.sort.aria")}
              className="w-full sm:ml-auto sm:w-auto"
            >
              <option value="updated">{t("gizlets.sort.updated")}</option>
              <option value="flame">{t("gizlets.sort.flame")}</option>
              <option value="downloads">{t("gizlets.sort.downloads")}</option>
              <option value="score">{t("gizlets.sort.score")}</option>
              <option value="name">{t("gizlets.sort.name")}</option>
            </NativeSelect>
          </div>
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
                  {t("gizlets.loading")}
                </Td>
              </tr>
            ) : table.getRowModel().rows.length === 0 ? (
              <tr>
                <Td colSpan={columns.length} className="py-8 text-center text-muted-foreground">
                  {t("gizlets.empty")}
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
        <FeaturedEditor canCurate={canCurate} onInspect={setInspectRepo} />
      </TabsContent>

      {inspectRepo && (
        <GizletInspectorSheet
          repo={inspectRepo}
          isAdmin={session.roles.includes("admin")}
          canCurate={canCurate}
          onClose={closeSheet}
        />
      )}
    </Tabs>
  );
}

function GizletInspectorSheet({
  repo,
  isAdmin,
  canCurate,
  onClose,
}: {
  repo: string;
  isAdmin: boolean;
  canCurate: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { t, tEnum, localizedName } = useI18n();
  const awesomeMut = useToggleAwesome();
  const heroMut = useToggleHero();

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
  const [packageLimitDraft, setPackageLimitDraft] = React.useState("");
  const [deleteDialog, setDeleteDialog] = React.useState(false);
  const [confirmRepo, setConfirmRepo] = React.useState("");

  React.useEffect(() => {
    if (!data) return;
    setVis(data.gizlet.locked ? data.gizlet.visibility : "auto");
    setReason(data.gizlet.reason ?? "");
    setPackageLimitDraft(data.gizlet.app_package_limit_mib == null ? "" : String(data.gizlet.app_package_limit_mib));
    setDmca(false);
    setClaimant("");
    setReference("");
  }, [data]);

  const packageLimitMut = useMutation({
    mutationFn: (limitMib: number | null) =>
      apiFetch(`/api/v1/gizlets/${repo}/app-package-limit`, {
        method: "PUT",
        body: { limit_mib: limitMib },
      }),
    onSuccess: (_data, limitMib) => {
      toast(
        limitMib === null
          ? t("gizlets.toast.packageLimitCleared", { repo })
          : t("gizlets.toast.packageLimitUpdated", { repo, n: limitMib }),
      );
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
      void qc.invalidateQueries({ queryKey: ["gizlet-detail", repo] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("gizlets.toast.packageLimitFailed"), "error"),
  });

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
      toast(t("gizlets.toast.visUpdated", { repo }));
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
      void qc.invalidateQueries({ queryKey: ["featured"] });
      void qc.invalidateQueries({ queryKey: ["gizlet-detail", repo] });
      void qc.invalidateQueries({ queryKey: ["overview"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("gizlets.toast.visFailed"), "error"),
  });

  const noteMut = useMutation({
    mutationFn: () =>
      apiFetch("/api/v1/notes", { method: "POST", body: { target_type: "gizlet", target_id: repo, body: noteBody } }),
    onSuccess: () => {
      setNoteBody("");
      toast(t("gizlets.toast.noteAdded"));
      void qc.invalidateQueries({ queryKey: ["gizlet-detail", repo] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("gizlets.toast.noteFailed"), "error"),
  });

  const deleteMut = useMutation({
    mutationFn: () => apiFetch(`/api/v1/gizlets/${repo}`, { method: "DELETE" }),
    onSuccess: () => {
      toast(t("gizlets.toast.deleted", { repo }));
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
      void qc.invalidateQueries({ queryKey: ["featured"] });
      void qc.invalidateQueries({ queryKey: ["overview"] });
      setDeleteDialog(false);
      onClose();
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("gizlets.toast.deleteFailed"), "error"),
  });

  const g = data?.gizlet;

  return (
    <>
      <Sheet open onOpenChange={(o) => !o && onClose()}>
        <SheetContent>
          <div className="flex items-start justify-between gap-2 border-b border-border px-5 py-4">
            <div className="min-w-0">
              <DialogTitle className="truncate pr-0 text-sm font-semibold">{g ? localizedName(g.names, g.name) : repo}</DialogTitle>
              <DialogDescription className="truncate font-mono text-[11px]">{repo}</DialogDescription>
            </div>
            <Button variant="ghost" size="icon" className="shrink-0" onClick={onClose} aria-label={t("common.close")}>
              <X className="h-4 w-4" />
            </Button>
          </div>

          <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-5">
            {isLoading || !g ? (
              <div className="py-10 text-center text-xs text-muted-foreground">{t("gizlets.inspector.loading")}</div>
            ) : (
              <>
                <div className="flex flex-wrap gap-1.5">
                  {visBadge(g.visibility, tEnum("vis", g.visibility))}
                  {g.hero && heroBadge(t("gizlets.mark.hero"))}
                  {g.awesome && awesomeBadge(t("gizlets.mark.awesome"))}
                  {g.requires_local_assets && <Badge variant="warning">{t("gizlets.mark.localAssets")}</Badge>}
                  {shelfBadge(g.shelf, tEnum("shelf", g.shelf))}
                  {g.platform && <Badge className="font-mono">{g.platform}</Badge>}
                  {g.version && <Badge className="font-mono">v{g.version}</Badge>}
                  <Badge className="font-mono">{tEnum("source", g.source)}</Badge>
                  <Badge className="tnum font-mono">{t("gizlets.inspector.score", { n: g.score })}</Badge>
                  <Badge className="tnum font-mono">{t("gizlets.inspector.flame", { n: g.flame })}</Badge>
                </div>

                {g.subcategories.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="font-medium text-muted-foreground">{t("gizlets.inspector.subcategories")}:</span>
                    {g.subcategories.map((sub) => (
                      <Badge key={sub} variant="outline" className="font-mono">
                        {sub}
                      </Badge>
                    ))}
                  </div>
                )}

                {g.permissions.length > 0 && (
                  <div className="flex flex-col gap-2 rounded-md border border-border p-3.5">
                    <div className="flex items-center gap-1.5 text-xs font-medium">
                      <Shield className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>{t("gizlets.inspector.permissions", { n: g.permissions.length })}</span>
                    </div>
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      {t("gizlets.inspector.permissionsDesc")}
                    </p>
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {g.permissions.map((perm) => {
                        const known = isKnownPermission(perm);
                        const label = known ? tEnum("perm", perm) : perm;
                        return (
                          <Badge
                            key={perm}
                            variant={isPrivilegedPermission(perm) ? "warning" : "outline"}
                            title={perm}
                          >
                            <span>{label}</span>
                            {known && <span className="font-mono text-[10px] opacity-75">{perm}</span>}
                          </Badge>
                        );
                      })}
                    </div>
                  </div>
                )}

                {canCurate && (
                  <div className="flex flex-col gap-2.5">
                    <div className="flex items-center justify-between gap-3 rounded-md border border-border p-3.5">
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-xs font-medium">{t("gizlets.inspector.awesome")}</div>
                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                          {g.kind === "runtime"
                            ? t("gizlets.awesome.runtimeHint")
                            : g.requires_local_assets
                              ? t("gizlets.awesome.localAssetsHint")
                              : t("gizlets.inspector.awesomeDesc")}
                        </p>
                      </div>
                      <Switch
                        checked={g.awesome}
                        disabled={g.kind === "runtime" || (Boolean(g.requires_local_assets) && !g.awesome) || awesomeMut.isPending}
                        aria-label={t("gizlets.awesome.toggleAria", { name: localizedName(g.names, g.name) })}
                        onCheckedChange={(checked) => awesomeMut.mutate({ repo: g.repo, awesome: checked })}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3 rounded-md border border-border p-3.5">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5 text-xs font-medium">
                          <span>{t("gizlets.inspector.hero")}</span>
                          {g.kind !== "runtime" && !g.requires_local_assets && !g.cover_url && (
                            <Badge variant="warning">{t("gizlets.hero.noCover")}</Badge>
                          )}
                        </div>
                        <p className="text-[11px] leading-relaxed text-muted-foreground">
                          {g.kind === "runtime"
                            ? t("gizlets.hero.runtimeHint")
                            : g.requires_local_assets
                              ? t("gizlets.hero.localAssetsHint")
                              : t("gizlets.inspector.heroDesc")}
                        </p>
                      </div>
                      <Switch
                        checked={g.hero}
                        disabled={g.kind === "runtime" || (Boolean(g.requires_local_assets) && !g.hero) || heroMut.isPending}
                        aria-label={t("gizlets.hero.toggleAria", { name: localizedName(g.names, g.name) })}
                        onCheckedChange={(checked) => heroMut.mutate({ repo: g.repo, hero: checked })}
                      />
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-2.5 rounded-md border border-border p-3.5">
                  <label className="text-xs font-medium">{t("gizlets.inspector.visibility")}</label>
                  <NativeSelect
                    value={vis}
                    onChange={(e) => setVis(e.target.value)}
                    disabled={g.visibility === "blocked" && !isAdmin}
                    className="w-full"
                  >
                    <option value="auto">{t("gizlets.inspector.visAuto")}</option>
                    <option value="listed">{t("gizlets.inspector.visListed")}</option>
                    <option value="published">{t("gizlets.inspector.visPublished")}</option>
                    <option value="unpublished">{t("gizlets.inspector.visUnpublished")}</option>
                    {isAdmin && <option value="blocked">{t("gizlets.inspector.visBlocked")}</option>}
                  </NativeSelect>

                  <label className="mt-0.5 text-xs font-medium">{t("gizlets.inspector.reasonLabel")}</label>
                  <Input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder={t("gizlets.inspector.reasonPlaceholder")}
                  />

                  {(vis === "unpublished" || vis === "blocked") && (
                    <div className="mt-1 flex flex-col gap-2 rounded-md border border-amber-200 bg-amber-50/70 p-3 dark:border-amber-900/50 dark:bg-amber-950/30">
                      <label className="flex items-center gap-2 text-xs font-medium">
                        <input type="checkbox" checked={dmca} onChange={(e) => setDmca(e.target.checked)} />
                        {t("gizlets.inspector.dmcaCheckbox")}
                      </label>
                      {dmca && (
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <Input
                            value={claimant}
                            onChange={(e) => setClaimant(e.target.value)}
                            placeholder={t("gizlets.inspector.claimantPlaceholder")}
                          />
                          <Input
                            value={reference}
                            onChange={(e) => setReference(e.target.value)}
                            placeholder={t("gizlets.inspector.refPlaceholder")}
                          />
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex justify-end pt-1">
                    <Button variant="default" size="sm" disabled={visMut.isPending} onClick={() => visMut.mutate()}>
                      {t("gizlets.inspector.saveVisibility")}
                    </Button>
                  </div>
                </div>

                {isAdmin && g.kind === "app" && (
                  <div className="flex flex-col gap-2 rounded-md border border-border p-3.5">
                    <label className="text-xs font-medium">{t("gizlets.inspector.packageLimit")}</label>
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      {t("gizlets.inspector.packageLimitDesc")}
                    </p>
                    <div className="flex items-center gap-2 pt-0.5">
                      <Input
                        type="number"
                        min={1}
                        max={65536}
                        value={packageLimitDraft}
                        onChange={(e) => setPackageLimitDraft(e.target.value)}
                        placeholder={t("gizlets.inspector.packageLimitPlaceholder")}
                        className="font-mono"
                      />
                      <Button
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        disabled={
                          packageLimitMut.isPending ||
                          (packageLimitDraft.trim() !== "" &&
                            (!/^\d+$/.test(packageLimitDraft.trim()) ||
                              Number.parseInt(packageLimitDraft.trim(), 10) < 1 ||
                              Number.parseInt(packageLimitDraft.trim(), 10) > 65536))
                        }
                        onClick={() => {
                          const trimmed = packageLimitDraft.trim();
                          packageLimitMut.mutate(trimmed === "" ? null : Number.parseInt(trimmed, 10));
                        }}
                      >
                        {t("common.set")}
                      </Button>
                      {g.app_package_limit_mib !== null && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="shrink-0"
                          disabled={packageLimitMut.isPending}
                          onClick={() => packageLimitMut.mutate(null)}
                        >
                          {t("gizlets.inspector.packageLimitReset")}
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                <div>
                  <h4 className="mb-2 text-xs font-semibold">
                    {t("gizlets.inspector.recentReleases", { n: data.releases.length })}
                  </h4>
                  <div className="flex flex-col gap-2">
                    {data.releases.slice(0, 6).map((rel) => (
                      <div key={rel.tag} className="rounded-md border border-border bg-sidebar p-3 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono font-semibold">{rel.tag}</span>
                          <div className="flex shrink-0 items-center gap-1">
                            <Badge variant={rel.status === "ready" ? "success" : rel.status === "failed" ? "destructive" : "warning"}>
                              {tEnum("relStatus", rel.status)}
                            </Badge>
                            {rel.scan && (
                              <Badge variant={rel.scan.result === "clean" ? "info" : "destructive"}>
                                {tEnum("scan", rel.scan.result)}
                              </Badge>
                            )}
                          </div>
                        </div>
                        {rel.warnings.length > 0 && (
                          <div className="mt-1.5 break-words text-[11px] text-amber-600 dark:text-amber-400">
                            {t("gizlets.inspector.warningsPrefix", { list: rel.warnings.join("; ") })}
                          </div>
                        )}
                        {rel.error && (
                          <div className="mt-1.5 break-words text-[11px] text-red-600 dark:text-red-400">{rel.error}</div>
                        )}
                        <div className="mt-1.5 font-mono text-[10.5px] text-muted-foreground">
                          {t("gizlets.inspector.pkgMeta", { n: rel.packages.length, rev: rel.revision })}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div>
                  <h4 className="mb-2 text-xs font-semibold">{t("gizlets.inspector.notes", { n: data.notes.length })}</h4>
                  <div className="flex items-center gap-2">
                    <Input
                      value={noteBody}
                      onChange={(e) => setNoteBody(e.target.value)}
                      placeholder={t("gizlets.inspector.notePlaceholder")}
                    />
                    <Button
                      variant="outline"
                      className="shrink-0"
                      disabled={!noteBody.trim() || noteMut.isPending}
                      onClick={() => noteMut.mutate()}
                    >
                      {t("common.add")}
                    </Button>
                  </div>
                  <div className="mt-2.5 flex flex-col gap-2">
                    {data.notes.map((n) => (
                      <div key={n.id} className="rounded-md border border-border bg-sidebar px-3 py-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                          <strong className="truncate text-foreground">{n.author_name}</strong>
                          <span className="shrink-0 font-mono">{formatDateTime(n.created_at)}</span>
                        </div>
                        <p className="mt-1 break-words whitespace-pre-wrap leading-relaxed">{n.body}</p>
                      </div>
                    ))}
                  </div>
                </div>

                {isAdmin && (
                  <div className="rounded-md border border-red-200 bg-red-50/70 p-3.5 dark:border-red-900/50 dark:bg-red-950/30">
                    <div className="text-xs font-semibold text-red-700 dark:text-red-400">
                      {t("gizlets.inspector.dangerZone")}
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                      {t("gizlets.inspector.dangerPrefix")}
                      <code>{repo}</code>
                      {t("gizlets.inspector.dangerMid")}
                      <code>deleted_gizlets</code>
                      {t("gizlets.inspector.dangerSuffix")}
                    </p>
                    <Button variant="destructive" size="sm" className="mt-2.5" onClick={() => setDeleteDialog(true)}>
                      <Trash2 className="h-3.5 w-3.5" />
                      {t("gizlets.inspector.deletePermanently")}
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
          <DialogTitle>{t("gizlets.inspector.deleteTitle", { repo })}</DialogTitle>
          <DialogDescription>
            {t("gizlets.inspector.deleteDescPrefix")}
            <code>{repo}</code>
            {t("gizlets.inspector.deleteDescSuffix")}
          </DialogDescription>
          <Input
            className="mt-3 font-mono"
            value={confirmRepo}
            onChange={(e) => setConfirmRepo(e.target.value)}
            placeholder={repo}
          />
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDeleteDialog(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={confirmRepo.trim() !== repo || deleteMut.isPending}
              onClick={() => deleteMut.mutate()}
            >
              {t("gizlets.inspector.confirmDelete")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

interface FeaturedResponse {
  mode: "default";
  shelf: StoreShelf | null;
  gizlets: FeaturedGizletItem[];
  awesome: FeaturedGizletItem[];
  hero: FeaturedGizletItem[];
  awesome_by_shelf?: Record<StoreShelf, number>;
  listed_by_shelf?: Record<StoreShelf, number>;
}

function FeaturedEditor({ canCurate, onInspect }: { canCurate: boolean; onInspect: (repo: string) => void }) {
  const { locale, t, tEnum, localizedName } = useI18n();
  const [shelf, setShelf] = React.useState<"" | StoreShelf>("");
  const awesomeMut = useToggleAwesome();
  const heroMut = useToggleHero();

  const { data, isLoading } = useQuery({
    queryKey: ["featured", shelf],
    queryFn: () =>
      apiFetch<FeaturedResponse>(shelf ? `/api/v1/featured?shelf=${encodeURIComponent(shelf)}` : "/api/v1/featured"),
  });

  const heroItems = data?.hero ?? [];
  const awesomeItems = data?.awesome ?? [];
  const items = data?.gizlets ?? [];
  const awesomeCounts = data?.awesome_by_shelf;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("gizlets.featured.shelfAria")}>
        <Button variant={shelf === "" ? "default" : "outline"} size="sm" onClick={() => setShelf("")}>
          {t("gizlets.featured.shelfAll")}
        </Button>
        {STORE_SHELVES.map((s) => {
          const count = awesomeCounts?.[s] ?? 0;
          return (
            <Button key={s} variant={shelf === s ? "default" : "outline"} size="sm" onClick={() => setShelf(s)}>
              <span>{t(`gizlets.featured.shelf.${s}`)}</span>
              {count > 0 && <span className="ml-1 font-mono text-[10.5px] opacity-80">{count}</span>}
            </Button>
          );
        })}
      </div>

      {isLoading ? (
        <div className="py-8 text-center text-xs text-muted-foreground">{t("gizlets.featured.loading")}</div>
      ) : (
        <>
          <Card>
        <CardHeader>
          <div>
            <CardTitle>{t("gizlets.featured.heroTitle", { n: heroItems.length })}</CardTitle>
            <CardDescription>
              {t("gizlets.featured.heroDescPrefix")}
              <code>hero = true</code>
              {t("gizlets.featured.heroDescMid1")}
              <code>awesome</code>
              {t("gizlets.featured.heroDescMid2")}
              <code>listed</code>
              {t("gizlets.featured.heroDescMid3")}
              <code>publish=true</code>
              {t("gizlets.featured.heroDescSuffix")}
            </CardDescription>
          </div>
        </CardHeader>
      </Card>

      <Table>
        <thead>
          <tr>
            <Th className="w-12">#</Th>
            <Th>{t("gizlets.col.gizlet")}</Th>
            <Th>{t("gizlets.col.visibility")}</Th>
            <Th>{t("gizlets.featured.col.categoryPlatform")}</Th>
            <Th className="text-right">{t("gizlets.col.flame")}</Th>
            <Th className="text-right">{t("gizlets.col.downloads")}</Th>
            <Th>{t("gizlets.col.updated")}</Th>
            {canCurate && <Th className="text-center">{t("gizlets.col.hero")}</Th>}
          </tr>
        </thead>
        <tbody>
          {heroItems.length === 0 ? (
            <tr>
              <Td colSpan={canCurate ? 8 : 7} className="py-8 text-center text-muted-foreground">
                {t("gizlets.featured.heroEmpty")}
              </Td>
            </tr>
          ) : (
            heroItems.map((g, idx) => (
              <tr key={g.repo} className="hover:bg-muted/40">
                <Td className="font-mono text-muted-foreground">{idx + 1}</Td>
                <Td>
                  <button
                    type="button"
                    onClick={() => onInspect(g.repo)}
                    className="cursor-pointer text-left hover:underline"
                  >
                    <div className="font-semibold">{localizedName(g.names, g.name)}</div>
                    <div className="font-mono text-[11px] text-muted-foreground">{g.repo}</div>
                  </button>
                </Td>
                <Td>
                  <div className="flex flex-wrap items-center gap-1 whitespace-nowrap">
                    {visBadge(g.visibility, tEnum("vis", g.visibility))}
                    {!g.publish && <Badge variant="warning">publish=false</Badge>}
                    {!g.cover_url && <Badge variant="warning">{t("gizlets.hero.noCover")}</Badge>}
                  </div>
                </Td>
                <Td>
                  <div className="flex flex-wrap items-center gap-1">
                    {shelfBadge(g.shelf, tEnum("shelf", g.shelf))}
                    {shouldShowPlatformBadge(g.platform, g.shelf) && g.platform && (
                      <Badge className="font-mono">{g.platform}</Badge>
                    )}
                  </div>
                </Td>
                <Td className="text-right font-mono font-semibold">{g.flame.toLocaleString()}</Td>
                <Td className="text-right font-mono text-muted-foreground">{g.downloads.toLocaleString()}</Td>
                <Td className="font-mono text-[11px] text-muted-foreground">{formatRelative(g.updated_at, locale)}</Td>
                {canCurate && (
                  <Td>
                    <div className="flex justify-center">
                      <Switch
                        checked={g.hero}
                        disabled={heroMut.isPending}
                        aria-label={t("gizlets.hero.toggleAria", { name: localizedName(g.names, g.name) })}
                        onCheckedChange={(checked) => heroMut.mutate({ repo: g.repo, hero: checked })}
                      />
                    </div>
                  </Td>
                )}
              </tr>
            ))
          )}
        </tbody>
      </Table>

      <Card className="mt-2">
        <CardHeader>
          <div>
            <CardTitle>{t("gizlets.featured.awesomeTitle", { n: awesomeItems.length })}</CardTitle>
            <CardDescription>
              {t("gizlets.featured.awesomeDescPrefix")}
              <code>awesome = true</code>
              {t("gizlets.featured.awesomeDescMid1")}
              <code>flame</code>
              {t("gizlets.featured.awesomeDescMid2")}
              <code>listed</code>
              {t("gizlets.featured.awesomeDescMid3")}
              <code>publish=true</code>
              {t("gizlets.featured.awesomeDescSuffix")}
            </CardDescription>
          </div>
        </CardHeader>
      </Card>

      <Table>
        <thead>
          <tr>
            <Th className="w-12">#</Th>
            <Th>{t("gizlets.col.gizlet")}</Th>
            <Th>{t("gizlets.col.visibility")}</Th>
            <Th>{t("gizlets.featured.col.categoryPlatform")}</Th>
            <Th className="text-right">{t("gizlets.col.flame")}</Th>
            <Th>{t("gizlets.col.updated")}</Th>
            {canCurate && <Th className="text-center">{t("gizlets.col.awesome")}</Th>}
            {canCurate && <Th className="text-center">{t("gizlets.col.hero")}</Th>}
          </tr>
        </thead>
        <tbody>
          {awesomeItems.length === 0 ? (
            <tr>
              <Td colSpan={canCurate ? 8 : 6} className="py-8 text-center text-muted-foreground">
                {t("gizlets.featured.awesomeEmpty")}
              </Td>
            </tr>
          ) : (
            awesomeItems.map((g, idx) => (
              <tr key={g.repo} className="hover:bg-muted/40">
                <Td className="font-mono text-muted-foreground">{idx + 1}</Td>
                <Td>
                  <button
                    type="button"
                    onClick={() => onInspect(g.repo)}
                    className="cursor-pointer text-left hover:underline"
                  >
                    <div className="font-semibold">{localizedName(g.names, g.name)}</div>
                    <div className="font-mono text-[11px] text-muted-foreground">{g.repo}</div>
                  </button>
                </Td>
                <Td>
                  <div className="flex flex-wrap items-center gap-1 whitespace-nowrap">
                    {visBadge(g.visibility, tEnum("vis", g.visibility))}
                    {!g.publish && <Badge variant="warning">publish=false</Badge>}
                  </div>
                </Td>
                <Td>
                  <div className="flex flex-wrap items-center gap-1">
                    {shelfBadge(g.shelf, tEnum("shelf", g.shelf))}
                    {shouldShowPlatformBadge(g.platform, g.shelf) && g.platform && (
                      <Badge className="font-mono">{g.platform}</Badge>
                    )}
                  </div>
                </Td>
                <Td className="text-right font-mono font-semibold">{g.flame.toLocaleString()}</Td>
                <Td className="font-mono text-[11px] text-muted-foreground">{formatRelative(g.updated_at, locale)}</Td>
                {canCurate && (
                  <Td>
                    <div className="flex justify-center">
                      <Switch
                        checked={g.awesome}
                        disabled={awesomeMut.isPending}
                        aria-label={t("gizlets.awesome.toggleAria", { name: localizedName(g.names, g.name) })}
                        onCheckedChange={(checked) => awesomeMut.mutate({ repo: g.repo, awesome: checked })}
                      />
                    </div>
                  </Td>
                )}
                {canCurate && (
                  <Td>
                    <div className="flex justify-center">
                      <Switch
                        checked={g.hero}
                        disabled={heroMut.isPending}
                        aria-label={t("gizlets.hero.toggleAria", { name: localizedName(g.names, g.name) })}
                        onCheckedChange={(checked) => heroMut.mutate({ repo: g.repo, hero: checked })}
                      />
                    </div>
                  </Td>
                )}
              </tr>
            ))
          )}
        </tbody>
      </Table>

      <Card className="mt-2">
        <CardHeader>
          <div>
            <CardTitle>{t("gizlets.featured.title", { n: items.length })}</CardTitle>
            <CardDescription>
              {t("gizlets.featured.descPrefix")}
              <code>gizlet.io</code>
              {t("gizlets.featured.descMid1")}
              <code>listed</code>
              {t("gizlets.featured.descMid2")}
              <code>flame</code>
              {t("gizlets.featured.descSuffix")}
            </CardDescription>
          </div>
        </CardHeader>
      </Card>

      <Table>
        <thead>
          <tr>
            <Th className="w-12">#</Th>
            <Th>{t("gizlets.col.gizlet")}</Th>
            <Th>{t("gizlets.featured.col.categoryPlatform")}</Th>
            <Th className="text-center">{t("gizlets.col.awesome")}</Th>
            <Th className="text-center">{t("gizlets.col.hero")}</Th>
            <Th className="text-right">{t("gizlets.col.flame")}</Th>
            <Th className="text-right">{t("gizlets.featured.col.rankScore")}</Th>
            <Th>{t("gizlets.col.updated")}</Th>
          </tr>
        </thead>
        <tbody>
          {items.length === 0 ? (
            <tr>
              <Td colSpan={8} className="py-8 text-center text-muted-foreground">
                {t("gizlets.featured.empty")}
              </Td>
            </tr>
          ) : (
            items.map((g, idx) => (
              <tr key={g.repo} className="hover:bg-muted/40">
                <Td className="font-mono text-muted-foreground">{idx + 1}</Td>
                <Td>
                  <button
                    type="button"
                    onClick={() => onInspect(g.repo)}
                    className="cursor-pointer text-left hover:underline"
                  >
                    <div className="font-semibold">{localizedName(g.names, g.name)}</div>
                    <div className="font-mono text-[11px] text-muted-foreground">{g.repo}</div>
                  </button>
                </Td>
                <Td>
                  <div className="flex flex-wrap items-center gap-1">
                    {shelfBadge(g.shelf, tEnum("shelf", g.shelf))}
                    {shouldShowPlatformBadge(g.platform, g.shelf) && g.platform && (
                      <Badge className="font-mono">{g.platform}</Badge>
                    )}
                  </div>
                </Td>
                <Td>
                  <div className="flex justify-center">
                    {canCurate ? (
                      <Switch
                        checked={g.awesome}
                        disabled={awesomeMut.isPending}
                        aria-label={t("gizlets.awesome.toggleAria", { name: localizedName(g.names, g.name) })}
                        onCheckedChange={(checked) => awesomeMut.mutate({ repo: g.repo, awesome: checked })}
                      />
                    ) : g.awesome ? (
                      awesomeBadge(t("gizlets.mark.awesome"))
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </div>
                </Td>
                <Td>
                  <div className="flex justify-center">
                    {canCurate ? (
                      <Switch
                        checked={g.hero}
                        disabled={heroMut.isPending}
                        aria-label={t("gizlets.hero.toggleAria", { name: localizedName(g.names, g.name) })}
                        onCheckedChange={(checked) => heroMut.mutate({ repo: g.repo, hero: checked })}
                      />
                    ) : g.hero ? (
                      heroBadge(t("gizlets.mark.hero"))
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </div>
                </Td>
                <Td className="text-right font-mono font-semibold">{g.flame.toLocaleString()}</Td>
                <Td className="text-right font-mono text-muted-foreground">{g.rank_score.toFixed(1)}</Td>
                <Td className="font-mono text-[11px] text-muted-foreground">{formatRelative(g.updated_at, locale)}</Td>
              </tr>
            ))
          )}
        </tbody>
      </Table>
        </>
      )}
    </div>
  );
}
