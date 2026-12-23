import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import {
  formatProbeHostLabel,
  type ProbeHostSummaryDto,
  type RegionalProbeSeriesDto,
} from "@/lib/probes";
import { formatBytes, formatDateTime, formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, NativeSelect } from "@/components/ui/input";
import { Table, Tabs, TabsContent, TabsList, TabsTrigger, Td, Th } from "@/components/ui/primitives";

interface OpsHealthResponse {
  releases: {
    os: {
      stable: { tag: string; uploaded_at: string | null; signed: boolean } | null;
      dev: { tag: string; uploaded_at: string | null; signed: boolean } | null;
    };
    macos: { tag: string; uploaded_at: string | null; signed: boolean } | null;
    windows: { tag: string; version: string; uploaded_at: string | null; signed: boolean } | null;
  };
  cleanup: {
    cloud_trash_count: number;
    cloud_trash_bytes: number;
    deletion_cleanup_count: number;
    deleted_gizlets_pending_purge: number;
  };
  cloud_bucket: { reachable: boolean; has_objects: boolean };
  hosts?: ProbeHostSummaryDto[];
  regions: RegionalProbeSeriesDto[];
}

interface AuditLogItem {
  id: number;
  created_at: string;
  actor_user_id: string | null;
  actor_email: string | null;
  actor_type: string;
  actor_roles: string[];
  action: string;
  target_type: string;
  target_id: string;
  before: unknown;
  after: unknown;
  reason: string | null;
  ip: string | null;
  user_agent: string | null;
}

const TARGET_TYPES = [
  "gizlet",
  "release",
  "blog_post",
  "blog_featured",
  "user",
  "link",
  "handheld",
  "season",
  "comment",
  "featured",
  "takedown",
  "note",
  "session",
] as const;

const AUDIT_PAGE_SIZE = 50;

export function OpsPage({ session }: { session: SessionInfo }) {
  const canSeeHealth = session.abilities.ops_health;
  const [tab, setTab] = React.useState<"health" | "audit">(canSeeHealth ? "health" : "audit");
  const [actorFilter, setActorFilter] = React.useState("");
  const [actionFilter, setActionFilter] = React.useState("");
  const [targetTypeFilter, setTargetTypeFilter] = React.useState("");
  const [targetIdFilter, setTargetIdFilter] = React.useState("");
  const [auditOffset, setAuditOffset] = React.useState(0);
  const [expandedId, setExpandedId] = React.useState<number | null>(null);
  const { locale, t, tEnum } = useI18n();

  React.useEffect(() => {
    setAuditOffset(0);
  }, [actorFilter, actionFilter, targetTypeFilter, targetIdFilter]);

  const { data: healthData, isLoading: loadingHealth } = useQuery({
    queryKey: ["ops-health"],
    queryFn: () => apiFetch<OpsHealthResponse>("/api/v1/ops/health"),
    enabled: canSeeHealth && tab === "health",
  });

  const auditQs = React.useMemo(() => {
    const p = new URLSearchParams();
    if (actorFilter.trim()) p.set("actor", actorFilter.trim());
    if (actionFilter.trim()) p.set("action", actionFilter.trim());
    if (targetTypeFilter) p.set("target_type", targetTypeFilter);
    if (targetIdFilter.trim()) p.set("target_id", targetIdFilter.trim());
    p.set("limit", String(AUDIT_PAGE_SIZE));
    p.set("offset", String(auditOffset));
    return p.toString();
  }, [actorFilter, actionFilter, targetTypeFilter, targetIdFilter, auditOffset]);

  const { data: auditData, isLoading: loadingAudit } = useQuery({
    queryKey: ["audit-logs", auditQs],
    queryFn: () => apiFetch<{ logs: AuditLogItem[]; more: boolean }>(`/api/v1/audit-logs?${auditQs}`),
    enabled: tab === "audit" || !canSeeHealth,
  });

  const auditCount = auditData?.logs.length ?? 0;
  const rangeFrom = auditCount === 0 ? 0 : auditOffset + 1;
  const rangeTo = auditOffset + auditCount;

  return (
    <div className="flex flex-col gap-5">
      <div className="space-y-1">
        <h1 className="text-lg font-bold leading-snug tracking-tight">{t("ops.title")}</h1>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {canSeeHealth ? t("ops.subtitleHealth") : t("ops.subtitleAuditOnly")}
        </p>
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as "health" | "audit")} className="flex flex-col gap-4">
        <TabsList className="w-fit">
          {canSeeHealth && <TabsTrigger value="health">{t("ops.tab.health")}</TabsTrigger>}
          <TabsTrigger value="audit">
            {session.abilities.audit_all ? t("ops.tab.auditAll") : t("ops.tab.auditMine")}
          </TabsTrigger>
        </TabsList>

        {canSeeHealth && (
          <TabsContent value="health" className="flex flex-col gap-4">
            {loadingHealth ? (
              <div className="py-8 text-center text-xs text-muted-foreground">{t("ops.health.loading")}</div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                  <Card>
                    <CardHeader className="flex-nowrap items-center gap-2">
                      <CardTitle className="truncate">{t("ops.health.osStable")}</CardTitle>
                      {healthData?.releases.os.stable?.signed && (
                        <Badge variant="success" className="shrink-0">
                          {t("ops.health.signed")}
                        </Badge>
                      )}
                    </CardHeader>
                    <CardContent>
                      <div className="truncate font-mono text-base font-bold">
                        {healthData?.releases.os.stable?.tag ?? "—"}
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                        {formatRelative(healthData?.releases.os.stable?.uploaded_at, locale)}
                      </div>
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader className="flex-nowrap items-center gap-2">
                      <CardTitle className="truncate">{t("ops.health.osDev")}</CardTitle>
                      {healthData?.releases.os.dev?.signed && (
                        <Badge variant="info" className="shrink-0">
                          {t("ops.health.signed")}
                        </Badge>
                      )}
                    </CardHeader>
                    <CardContent>
                      <div className="truncate font-mono text-base font-bold">{healthData?.releases.os.dev?.tag ?? "—"}</div>
                      <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                        {formatRelative(healthData?.releases.os.dev?.uploaded_at, locale)}
                      </div>
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader className="flex-nowrap items-center gap-2">
                      <CardTitle className="truncate">{t("ops.health.macos")}</CardTitle>
                      {healthData?.releases.macos?.signed && (
                        <Badge variant="success" className="shrink-0">
                          {t("ops.health.signed")}
                        </Badge>
                      )}
                    </CardHeader>
                    <CardContent>
                      <div className="truncate font-mono text-base font-bold">{healthData?.releases.macos?.tag ?? "—"}</div>
                      <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                        {formatRelative(healthData?.releases.macos?.uploaded_at, locale)}
                      </div>
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader className="flex-nowrap items-center gap-2">
                      <CardTitle className="truncate">{t("ops.health.windows")}</CardTitle>
                      {healthData?.releases.windows?.signed && (
                        <Badge variant="success" className="shrink-0">
                          {t("ops.health.signed")}
                        </Badge>
                      )}
                    </CardHeader>
                    <CardContent>
                      <div className="truncate font-mono text-base font-bold">
                        {healthData?.releases.windows?.tag ?? healthData?.releases.windows?.version ?? "—"}
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                        {formatRelative(healthData?.releases.windows?.uploaded_at, locale)}
                      </div>
                    </CardContent>
                  </Card>
                </div>

                <Card>
                  <CardHeader>
                    <div className="min-w-0">
                      <CardTitle>{t("ops.health.cleanupTitle")}</CardTitle>
                      <CardDescription>{t("ops.health.cleanupDesc")}</CardDescription>
                    </div>
                    <Badge
                      variant={healthData?.cloud_bucket.reachable ? "success" : "destructive"}
                      dot
                      className="shrink-0"
                    >
                      {healthData?.cloud_bucket.reachable ? t("ops.health.r2Reachable") : t("ops.health.r2Unreachable")}
                    </Badge>
                  </CardHeader>
                  <CardContent className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="rounded-md border border-border bg-sidebar p-3.5">
                      <div className="text-[11px] text-muted-foreground">{t("ops.health.cloudTrash")}</div>
                      <div className="tnum mt-1 font-mono text-lg font-bold">
                        {healthData?.cleanup.cloud_trash_count ?? 0}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                        {formatBytes(healthData?.cleanup.cloud_trash_bytes ?? 0)}
                      </div>
                    </div>
                    <div className="rounded-md border border-border bg-sidebar p-3.5">
                      <div className="text-[11px] text-muted-foreground">{t("ops.health.accountCleanup")}</div>
                      <div className="tnum mt-1 font-mono text-lg font-bold">
                        {healthData?.cleanup.deletion_cleanup_count ?? 0}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">{t("ops.health.pendingPg")}</div>
                    </div>
                    <div className="rounded-md border border-border bg-sidebar p-3.5">
                      <div className="text-[11px] text-muted-foreground">{t("ops.health.deletedGizlets")}</div>
                      <div className="tnum mt-1 font-mono text-lg font-bold">
                        {healthData?.cleanup.deleted_gizlets_pending_purge ?? 0}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">{t("ops.health.awaitingCron")}</div>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <div className="min-w-0">
                      <CardTitle>{t("ops.health.probesTitle")}</CardTitle>
                      <CardDescription>{t("ops.health.probesDesc")}</CardDescription>
                    </div>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-5">
                    {(healthData?.hosts ?? []).length > 0 && (
                      <div className="flex flex-col gap-2.5">
                        <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                          {t("ops.health.serverLiveness")}
                        </div>
                        <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
                          {(healthData?.hosts ?? []).map((p) => {
                            const regions = p.regions ?? [];
                            const blockedRegions = regions.filter((r) => r.status === "blocked");
                            const degradedRegions = regions.filter((r) => r.status === "degraded");
                            return (
                              <div
                                key={p.host}
                                className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-sidebar p-3.5"
                              >
                                <div className="flex items-center justify-between gap-2 text-xs">
                                  <span className="truncate font-mono font-semibold">
                                    {formatProbeHostLabel(p.host)}
                                  </span>
                                  <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-muted-foreground">
                                    <span>{p.avg_latency_ms !== null ? `${p.avg_latency_ms}ms` : "—"}</span>
                                    <Badge
                                      variant={
                                        p.uptime_pct === null ? "default" : p.uptime_pct >= 99 ? "success" : "warning"
                                      }
                                    >
                                      {p.uptime_pct !== null ? `${p.uptime_pct}%` : t("common.noData")}
                                    </Badge>
                                  </div>
                                </div>
                                <div className="grid grid-cols-24 gap-0.5">
                                  {p.hours.map((h) => (
                                    <div
                                      key={h.hour}
                                      title={`${formatDateTime(h.hour)} · ${tEnum("probe", h.status)}${h.latency_ms ? ` (${h.latency_ms}ms)` : ""}`}
                                      className={`h-5 rounded-[2px] ${
                                        h.status === "ok"
                                          ? "bg-emerald-500"
                                          : h.status === "partial"
                                            ? "bg-amber-500"
                                            : h.status === "down"
                                              ? "bg-rose-500"
                                              : "bg-muted"
                                      }`}
                                    />
                                  ))}
                                </div>
                                {regions.length > 0 && (
                                  <div className="flex flex-wrap items-center gap-1 text-[10px] leading-tight text-muted-foreground">
                                    <span>{t("overview.probes.accessLabel")}</span>
                                    {blockedRegions.length === 0 && degradedRegions.length === 0 ? (
                                      <span>{t("overview.probes.allRegionsOk", { n: regions.length })}</span>
                                    ) : (
                                      <>
                                        {blockedRegions.map((r) => (
                                          <span
                                            key={r.region}
                                            className="rounded border border-border bg-muted/60 px-1.5 py-0.5 text-muted-foreground"
                                          >
                                            {t("overview.probes.regionBlocked", {
                                              region: tEnum("probeRegion", r.region),
                                            })}
                                          </span>
                                        ))}
                                        {degradedRegions.map((r) => (
                                          <span
                                            key={r.region}
                                            className="rounded border border-border bg-muted/60 px-1.5 py-0.5 text-muted-foreground"
                                          >
                                            {t("overview.probes.regionDegraded", {
                                              region: tEnum("probeRegion", r.region),
                                              pct: r.reachability_pct,
                                            })}
                                          </span>
                                        ))}
                                      </>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <div className="flex flex-col gap-2.5">
                      <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                        {t("ops.health.regionalReachability")}
                      </div>
                      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                        {(healthData?.regions ?? []).map((r) => {
                          const regionKey = r.region ?? r.country.toLowerCase();
                          return (
                            <div
                              key={`${r.host}-${regionKey}`}
                              className="flex min-w-0 flex-col gap-2 rounded-md border border-border bg-sidebar p-3.5"
                            >
                              <div className="flex items-center justify-between gap-2 text-xs">
                                <span className="truncate font-mono font-semibold">
                                  {formatProbeHostLabel(r.host)} · {tEnum("probeRegionFull", regionKey)}
                                </span>
                                <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-muted-foreground">
                                  <span>{r.avg_latency_ms !== null ? `${r.avg_latency_ms}ms` : "—"}</span>
                                  <Badge
                                    variant={
                                      r.uptime_pct === null ? "default" : r.uptime_pct >= 99 ? "success" : "warning"
                                    }
                                  >
                                    {r.uptime_pct !== null ? `${r.uptime_pct}%` : t("common.noData")}
                                  </Badge>
                                </div>
                              </div>
                              <div className="grid grid-cols-24 gap-0.5">
                                {r.hours.map((h) => (
                                  <div
                                    key={h.hour}
                                    title={`${formatDateTime(h.hour)} · ${tEnum("probe", h.status)}${h.latency_ms ? ` (${h.latency_ms}ms)` : ""}`}
                                    className={`h-5 rounded-[2px] ${
                                      h.status === "ok"
                                        ? "bg-emerald-500"
                                        : h.status === "partial"
                                          ? "bg-amber-500"
                                          : h.status === "down"
                                            ? "bg-rose-500"
                                            : "bg-muted"
                                    }`}
                                  />
                                ))}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </CardContent>
                </Card>
              </>
            )}
          </TabsContent>
        )}

        <TabsContent value="audit" className="flex flex-col gap-3.5">
          <div className="flex flex-wrap items-center gap-2">
            {session.abilities.audit_all && (
              <Input
                value={actorFilter}
                onChange={(e) => setActorFilter(e.target.value)}
                placeholder={t("ops.audit.filterActor")}
                className="w-full sm:w-48"
              />
            )}
            <Input
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value)}
              placeholder={t("ops.audit.filterAction")}
              className="w-full font-mono sm:w-44"
            />
            <NativeSelect
              value={targetTypeFilter}
              onChange={(e) => setTargetTypeFilter(e.target.value)}
              className="w-full sm:w-40"
            >
              <option value="">{t("ops.audit.allTargets")}</option>
              {TARGET_TYPES.map((target) => (
                <option key={target} value={target}>
                  {target}
                </option>
              ))}
            </NativeSelect>
            <Input
              value={targetIdFilter}
              onChange={(e) => setTargetIdFilter(e.target.value)}
              placeholder={t("ops.audit.filterTargetId")}
              className="w-full font-mono sm:w-44"
            />
          </div>

          <Table>
            <thead>
              <tr>
                <Th className="w-9 px-2.5" />
                <Th>{t("common.time")}</Th>
                <Th>{t("ops.audit.col.actor")}</Th>
                <Th>{t("common.action")}</Th>
                <Th>{t("ops.audit.col.target")}</Th>
                <Th>{t("ops.audit.col.reason")}</Th>
              </tr>
            </thead>
            <tbody>
              {loadingAudit ? (
                <tr>
                  <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                    {t("ops.audit.loading")}
                  </Td>
                </tr>
              ) : (auditData?.logs ?? []).length === 0 ? (
                <tr>
                  <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                    {t("ops.audit.empty")}
                  </Td>
                </tr>
              ) : (
                (auditData?.logs ?? []).map((row) => {
                  const open = expandedId === row.id;
                  return (
                    <React.Fragment key={row.id}>
                      <tr
                        className="cursor-pointer hover:bg-muted/40"
                        onClick={() => setExpandedId(open ? null : row.id)}
                      >
                        <Td className="w-9 px-2.5 text-muted-foreground">
                          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                        </Td>
                        <Td className="whitespace-nowrap font-mono text-[11px] text-muted-foreground">
                          {formatDateTime(row.created_at)}
                        </Td>
                        <Td>
                          <div className="font-medium">{row.actor_email ?? row.actor_type}</div>
                          <div className="font-mono text-[10.5px] text-muted-foreground">
                            {row.actor_type} · {row.actor_roles.map((r) => tEnum("role", r)).join(", ")}
                          </div>
                        </Td>
                        <Td>
                          <Badge className="font-mono">{row.action}</Badge>
                        </Td>
                        <Td className="font-mono text-[11px]">
                          <span className="text-muted-foreground">{row.target_type}:</span>
                          {row.target_id}
                        </Td>
                        <Td className="max-w-[260px] truncate text-muted-foreground">{row.reason ?? "—"}</Td>
                      </tr>
                      {open && (
                        <tr>
                          <Td colSpan={6} className="bg-sidebar p-4">
                            <div className="mb-2.5 flex flex-wrap gap-3 font-mono text-[10.5px] text-muted-foreground">
                              <span>id: #{row.id}</span>
                              {row.actor_user_id && <span>user_id: {row.actor_user_id}</span>}
                              {row.ip && <span>ip: {row.ip}</span>}
                              {row.user_agent && <span className="max-w-full truncate">ua: {row.user_agent}</span>}
                            </div>
                            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                              <div className="min-w-0">
                                <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
                                  {t("ops.audit.before")}
                                </div>
                                <pre className="max-h-56 overflow-auto rounded border border-border bg-background p-2.5 font-mono text-[11px]">
                                  {row.before === null ? "null" : JSON.stringify(row.before, null, 2)}
                                </pre>
                              </div>
                              <div className="min-w-0">
                                <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
                                  {t("ops.audit.after")}
                                </div>
                                <pre className="max-h-56 overflow-auto rounded border border-border bg-background p-2.5 font-mono text-[11px]">
                                  {row.after === null ? "null" : JSON.stringify(row.after, null, 2)}
                                </pre>
                              </div>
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

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="font-mono">
              {t("ops.audit.showing", {
                from: rangeFrom,
                to: rangeTo,
                more: auditData?.more ? "+" : "",
              })}
            </span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={auditOffset === 0 || loadingAudit}
                onClick={() => setAuditOffset((o) => Math.max(0, o - AUDIT_PAGE_SIZE))}
              >
                {t("common.previous")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!auditData?.more || loadingAudit}
                onClick={() => setAuditOffset((o) => o + AUDIT_PAGE_SIZE)}
              >
                {t("common.next")}
              </Button>
            </div>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
