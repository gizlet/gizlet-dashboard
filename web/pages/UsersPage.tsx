import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarPlus, Lock, Play, ShieldCheck } from "lucide-react";
import { apiFetch, type Role, type SessionInfo } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { formatBytes, formatDateTime, formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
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

interface UserItem {
  id: string;
  name: string;
  email: string;
  email_verified: boolean;
  image: string | null;
  handle: string | null;
  github_login: string | null;
  x_login: string | null;
  discord_username: string | null;
  link_min_length: number;
  app_package_limit_mib: number;
  roles: Role[];
  db_roles: Role[];
  is_bootstrap_admin: boolean;
  providers: string[];
  device_count: number;
  api_key_count: number;
  cloud_profiles: number;
  cloud_bytes: number;
  created_at: string;
}

interface StaffMember {
  user_id: string;
  name: string;
  email: string;
  handle: string | null;
  github_login: string | null;
  roles: Role[];
  db_roles: Role[];
  is_bootstrap_admin: boolean;
}

interface SeasonItem {
  number: number;
  started_at: string;
  ends_at: string | null;
  current: boolean;
  settled: boolean;
  tiers: number[];
}

interface TierDescriptor {
  key: string;
  name: string;
}

function seasonState(s: SeasonItem): "active" | "upcoming" | "settled" | "ended" {
  if (s.current) return "active";
  if (s.settled) return "settled";
  if (Date.parse(s.started_at) > Date.now()) return "upcoming";
  return "ended";
}

interface FameEventItem {
  id: number;
  at: string;
  user_id: string | null;
  user_name: string | null;
  user_handle: string | null;
  repo: string;
  action: string;
  outcome: string;
  user_points: number;
  gizlet_points: number;
}

export function UsersPage({ session }: { session: SessionInfo }) {
  const [tab, setTab] = React.useState<"users" | "fame">("users");
  const [q, setQ] = React.useState("");
  const [minLenDrafts, setMinLenDrafts] = React.useState<Record<string, string>>({});
  const [packageLimitDrafts, setPackageLimitDrafts] = React.useState<Record<string, string>>({});
  const [pendingAdminChange, setPendingAdminChange] = React.useState<{ user: UserItem; grant: boolean } | null>(null);
  const canManageAdmins = session.abilities.manage_admins;

  // Fame state
  const [eventRepo, setEventRepo] = React.useState("");
  const [scheduleOpen, setScheduleOpen] = React.useState(false);
  const [seasonNum, setSeasonNum] = React.useState("2");
  const [startsAt, setStartsAt] = React.useState("");
  const [tiersText, setTiersText] = React.useState("0, 20, 60, 150, 400, 1000, 2500");

  const qc = useQueryClient();
  const { toast } = useToast();
  const { locale, t, tEnum } = useI18n();

  const { data: usersData, isLoading: loadingUsers } = useQuery({
    queryKey: ["users", q],
    queryFn: () =>
      apiFetch<{ users: UserItem[]; next_cursor: string | null }>(
        `/api/v1/users?q=${encodeURIComponent(q.trim())}&limit=50`,
      ),
  });

  const { data: staffData } = useQuery({
    queryKey: ["staff-members"],
    queryFn: () => apiFetch<{ members: StaffMember[] }>("/api/v1/staff/members"),
  });

  const { data: fameData, isLoading: loadingFame } = useQuery({
    queryKey: ["fame-seasons"],
    queryFn: () =>
      apiFetch<{
        seasons: SeasonItem[];
        tiers: TierDescriptor[];
        pending: Record<string, number>;
        pending_total: number;
        events_30d: number;
      }>("/api/v1/fame/seasons"),
    enabled: tab === "fame",
  });

  const { data: eventsData } = useQuery({
    queryKey: ["fame-events", eventRepo],
    queryFn: () =>
      apiFetch<{ events: FameEventItem[]; more: boolean }>(
        `/api/v1/fame/events?limit=50${eventRepo.trim() ? `&repo=${encodeURIComponent(eventRepo.trim())}` : ""}`,
      ),
    enabled: tab === "fame",
  });

  const roleMut = useMutation({
    mutationFn: ({ userId, role, grant }: { userId: string; role: Role; grant: boolean }) =>
      apiFetch(`/api/v1/staff/members/${encodeURIComponent(userId)}/roles/${role}`, {
        method: grant ? "PUT" : "DELETE",
      }),
    onSuccess: (_res, vars) => {
      toast(t(vars.grant ? "users.toast.granted" : "users.toast.revoked", { role: tEnum("role", vars.role) }));
      void qc.invalidateQueries({ queryKey: ["users"] });
      void qc.invalidateQueries({ queryKey: ["staff-members"] });
      void qc.invalidateQueries({ queryKey: ["session"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("users.toast.roleFailed"), "error"),
  });

  const minLenMut = useMutation({
    mutationFn: ({ userId, minLength }: { userId: string; minLength: number }) =>
      apiFetch(`/api/v1/users/${encodeURIComponent(userId)}/link-min-length`, {
        method: "PUT",
        body: { min_length: minLength },
      }),
    onSuccess: (_res, vars) => {
      toast(t("users.toast.minLenUpdated", { n: vars.minLength }));
      void qc.invalidateQueries({ queryKey: ["users"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("users.toast.minLenFailed"), "error"),
  });

  const packageLimitMut = useMutation({
    mutationFn: ({ userId, limitMib }: { userId: string; limitMib: number }) =>
      apiFetch(`/api/v1/users/${encodeURIComponent(userId)}/app-package-limit`, {
        method: "PUT",
        body: { limit_mib: limitMib },
      }),
    onSuccess: (_res, vars) => {
      toast(t("users.toast.packageLimitUpdated", { n: vars.limitMib }));
      void qc.invalidateQueries({ queryKey: ["users"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("users.toast.packageLimitFailed"), "error"),
  });

  const scheduleMut = useMutation({
    mutationFn: () => {
      const num = Number.parseInt(seasonNum, 10);
      const tiers = tiersText
        .split(",")
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n));
      return apiFetch(`/api/v1/fame/seasons/${num}`, {
        method: "PUT",
        body: { starts_at: new Date(startsAt).toISOString(), tiers: tiers.length ? tiers : undefined },
      });
    },
    onSuccess: () => {
      toast(t("users.toast.seasonScheduled"));
      setScheduleOpen(false);
      void qc.invalidateQueries({ queryKey: ["fame-seasons"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("users.toast.seasonFailed"), "error"),
  });

  const maintainMut = useMutation({
    mutationFn: () => apiFetch<{ settled: number; seasons: number }>("/api/v1/fame/maintain", { method: "POST" }),
    onSuccess: (res) => {
      toast(t("users.toast.maintainDone", { summary: JSON.stringify(res) }));
      void qc.invalidateQueries({ queryKey: ["fame-seasons"] });
      void qc.invalidateQueries({ queryKey: ["fame-events"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : t("users.toast.maintainFailed"), "error"),
  });

  const openScheduleModal = () => {
    const seasons = fameData?.seasons ?? [];
    const nextNum = seasons.length ? Math.max(...seasons.map((s) => s.number)) + 1 : 2;
    setSeasonNum(String(nextNum));
    const latest = seasons[seasons.length - 1];
    if (latest?.tiers?.length) setTiersText(latest.tiers.join(", "));
    const in30Days = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 16);
    setStartsAt(in30Days);
    setScheduleOpen(true);
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="space-y-1">
        <h1 className="text-lg font-bold leading-snug tracking-tight">{t("users.title")}</h1>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("users.subtitlePrefix")}
          <code>editor</code>
          {t("users.subtitleMid1")}
          <code>curator</code>
          {t("users.subtitleMid2")}
          <code>admin</code>
          {t("users.subtitleMid3")}
          <code>BOOTSTRAP_ADMINS</code>
          {t("users.subtitleMid4")}
          <code>pnpm role</code>
          {t("users.subtitleSuffix")}
        </p>
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as "users" | "fame")} className="flex flex-col gap-4">
        <TabsList className="w-fit">
          <TabsTrigger value="users">{t("users.tab.users", { n: staffData?.members.length ?? 0 })}</TabsTrigger>
          <TabsTrigger value="fame">{t("users.tab.fame")}</TabsTrigger>
        </TabsList>

        <TabsContent value="users" className="flex flex-col gap-4">
          <div
            className={
              canManageAdmins
                ? "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3.5 py-2.5 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300"
                : "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-200 bg-blue-50/70 px-3.5 py-2.5 text-xs text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/30 dark:text-blue-300"
            }
          >
            <div className="flex min-w-0 items-start gap-2">
              {canManageAdmins ? (
                <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              ) : (
                <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              )}
              <div className="min-w-0 leading-relaxed">
                <span className="font-semibold">
                  {t(canManageAdmins ? "users.mode.bootstrapTitle" : "users.mode.dbAdminTitle")}
                </span>
                <span className="mx-1.5 opacity-60">·</span>
                <span>{t(canManageAdmins ? "users.mode.bootstrapDesc" : "users.mode.dbAdminDesc")}</span>
              </div>
            </div>
            <Badge variant={canManageAdmins ? "warning" : "info"} className="shrink-0">
              {canManageAdmins ? (
                <>
                  <Lock className="h-2.5 w-2.5" />
                  {t("users.badge.configAdmin")}
                </>
              ) : (
                t("users.badge.dbAdmin")
              )}
            </Badge>
          </div>

          {staffData && staffData.members.length > 0 && (
            <Card>
              <CardHeader>
                <div className="min-w-0">
                  <CardTitle>{t("users.roster.title")}</CardTitle>
                  <CardDescription>{t("users.roster.desc")}</CardDescription>
                </div>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-2">
                {staffData.members.map((m) => (
                  <div
                    key={m.user_id}
                    className="flex max-w-full flex-wrap items-center gap-2 rounded-md border border-border bg-sidebar px-3 py-1.5 text-xs"
                  >
                    <span className="font-semibold">{m.name}</span>
                    <span className="break-all font-mono text-[11px] text-muted-foreground">{m.email}</span>
                    <div className="flex flex-wrap gap-1">
                      {m.is_bootstrap_admin && (
                        <Badge variant="warning" title={t("users.admin.configLockedTitle")}>
                          <Lock className="h-2.5 w-2.5" />
                          {t("users.badge.configAdmin")}
                        </Badge>
                      )}
                      {m.roles
                        .filter((r) => !(m.is_bootstrap_admin && r === "admin"))
                        .map((r) => (
                          <Badge key={r} variant={r === "admin" ? "destructive" : r === "curator" ? "warning" : "info"}>
                            {r === "admin" ? t("users.badge.dbAdmin") : tEnum("role", r)}
                          </Badge>
                        ))}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          <div className="flex items-center gap-2">
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("users.searchPlaceholder")}
              className="w-full sm:w-80"
            />
          </div>

          <Table>
            <thead>
              <tr>
                <Th>{t("common.user")}</Th>
                <Th>{t("users.col.resources")}</Th>
                <Th>{t("users.col.linkMinLen")}</Th>
                <Th>{t("users.col.packageLimit")}</Th>
                <Th>{t("users.col.editor")}</Th>
                <Th>{t("users.col.curator")}</Th>
                <Th>{t("users.col.admin")}</Th>
                <Th>{t("users.col.privilege")}</Th>
              </tr>
            </thead>
            <tbody>
              {loadingUsers ? (
                <tr>
                  <Td colSpan={8} className="py-8 text-center text-muted-foreground">
                    {t("users.loading")}
                  </Td>
                </tr>
              ) : (usersData?.users ?? []).length === 0 ? (
                <tr>
                  <Td colSpan={8} className="py-8 text-center text-muted-foreground">
                    {t("users.empty")}
                  </Td>
                </tr>
              ) : (
                (usersData?.users ?? []).map((u) => {
                  const isAdmin = u.roles.includes("admin");
                  const isEditor = u.roles.includes("editor");
                  const isCurator = u.roles.includes("curator");
                  const isSelfAdmin = isAdmin && session.user?.id === u.id;
                  const minLenVal = minLenDrafts[u.id] ?? String(u.link_min_length);
                  const packageLimitVal = packageLimitDrafts[u.id] ?? String(u.app_package_limit_mib);
                  return (
                    <tr key={u.id} className="hover:bg-muted/40">
                      <Td>
                        <div className="font-semibold">{u.name}</div>
                        <div className="font-mono text-[11px] text-muted-foreground">
                          {u.email}
                          {u.handle ? ` · @${u.handle}` : ""}
                          {u.github_login ? ` · gh:${u.github_login}` : ""}
                        </div>
                      </Td>
                      <Td className="font-mono text-[11px] text-muted-foreground">
                        {t("users.resourcesMeta", {
                          dev: u.device_count,
                          cloud: u.cloud_profiles,
                          bytes: formatBytes(u.cloud_bytes),
                          keys: u.api_key_count,
                        })}
                      </Td>
                      <Td>
                        <div className="flex items-center gap-1.5">
                          <Input
                            type="number"
                            min={3}
                            max={32}
                            value={minLenVal}
                            onChange={(e) => setMinLenDrafts((prev) => ({ ...prev, [u.id]: e.target.value }))}
                            className="w-16 font-mono"
                          />
                          <Button
                            variant="outline"
                            className="shrink-0"
                            disabled={minLenMut.isPending}
                            onClick={() =>
                              minLenMut.mutate({ userId: u.id, minLength: Number.parseInt(minLenVal, 10) || 6 })
                            }
                          >
                            {t("common.set")}
                          </Button>
                        </div>
                      </Td>
                      <Td>
                        <div className="flex items-center gap-1.5">
                          <Input
                            type="number"
                            min={1}
                            max={65536}
                            value={packageLimitVal}
                            onChange={(e) => setPackageLimitDrafts((prev) => ({ ...prev, [u.id]: e.target.value }))}
                            className="w-20 font-mono"
                          />
                          <Button
                            variant="outline"
                            className="shrink-0"
                            disabled={packageLimitMut.isPending}
                            onClick={() =>
                              packageLimitMut.mutate({ userId: u.id, limitMib: Number.parseInt(packageLimitVal, 10) || 100 })
                            }
                          >
                            {t("common.set")}
                          </Button>
                        </div>
                      </Td>
                      <Td>
                        <Switch
                          checked={isEditor}
                          disabled={isAdmin || roleMut.isPending}
                          aria-label={t("users.toggleEditorAria", { email: u.email })}
                          title={isAdmin ? t("users.admin.impliesAll") : undefined}
                          onCheckedChange={(checked) => roleMut.mutate({ userId: u.id, role: "editor", grant: checked })}
                        />
                      </Td>
                      <Td>
                        <Switch
                          checked={isCurator}
                          disabled={isAdmin || roleMut.isPending}
                          aria-label={t("users.toggleCuratorAria", { email: u.email })}
                          title={isAdmin ? t("users.admin.impliesAll") : undefined}
                          onCheckedChange={(checked) => roleMut.mutate({ userId: u.id, role: "curator", grant: checked })}
                        />
                      </Td>
                      <Td>
                        {u.is_bootstrap_admin ? (
                          <Badge variant="warning" title={t("users.admin.configLockedTitle")}>
                            <Lock className="h-2.5 w-2.5" />
                            {t("users.badge.configLocked")}
                          </Badge>
                        ) : (
                          <Switch
                            checked={isAdmin}
                            disabled={!canManageAdmins || isSelfAdmin || roleMut.isPending}
                            aria-label={t("users.toggleAdminAria", { email: u.email })}
                            title={!canManageAdmins ? t("users.admin.onlyBootstrapHint") : undefined}
                            className="data-[state=checked]:border-destructive data-[state=checked]:bg-destructive"
                            onCheckedChange={(checked) => setPendingAdminChange({ user: u, grant: checked })}
                          />
                        )}
                      </Td>
                      <Td>
                        {u.is_bootstrap_admin ? (
                          <Badge variant="warning" title={t("users.admin.configLockedTitle")}>
                            <Lock className="h-2.5 w-2.5" />
                            {t("users.badge.configAdmin")}
                          </Badge>
                        ) : isAdmin ? (
                          <Badge variant="destructive">{t("users.badge.dbAdmin")}</Badge>
                        ) : u.roles.length > 0 ? (
                          <div className="flex flex-wrap gap-1">
                            {u.roles.map((r) => (
                              <Badge key={r} variant={r === "curator" ? "warning" : "info"}>
                                {tEnum("role", r)}
                              </Badge>
                            ))}
                          </div>
                        ) : (
                          <span className="text-[11px] text-muted-foreground">{t("common.member")}</span>
                        )}
                      </Td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </Table>
        </TabsContent>

        <TabsContent value="fame" className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="info" className="font-mono">
                {t("users.fame.pendingQueue", { n: fameData?.pending_total ?? 0 })}
              </Badge>
              <Badge className="font-mono">{t("users.fame.events30d", { n: fameData?.events_30d ?? 0 })}</Badge>
              {Object.entries(fameData?.pending ?? {}).map(([k, v]) => (
                <Badge key={k} variant="warning" className="font-mono">
                  {k}: {v}
                </Badge>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" disabled={maintainMut.isPending} onClick={() => maintainMut.mutate()}>
                <Play className="h-3.5 w-3.5" />
                {t("users.fame.runMaintain")}
              </Button>
              <Button variant="default" onClick={openScheduleModal}>
                <CalendarPlus className="h-3.5 w-3.5" />
                {t("users.fame.scheduleNext")}
              </Button>
            </div>
          </div>

          <Table>
            <thead>
              <tr>
                <Th>{t("users.fame.col.season")}</Th>
                <Th>{t("users.fame.col.state")}</Th>
                <Th>{t("users.fame.col.starts")}</Th>
                <Th>{t("users.fame.col.ends")}</Th>
                <Th>{t("users.fame.col.thresholds", { tiers: (fameData?.tiers ?? []).map((tier) => tier.name).join(" / ") })}</Th>
              </tr>
            </thead>
            <tbody>
              {loadingFame ? (
                <tr>
                  <Td colSpan={5} className="py-6 text-center text-muted-foreground">
                    {t("users.fame.loadingSeasons")}
                  </Td>
                </tr>
              ) : (
                (fameData?.seasons ?? []).map((s) => {
                  const st = seasonState(s);
                  return (
                    <tr key={s.number} className="hover:bg-muted/40">
                      <Td className="font-mono font-semibold">S{s.number}</Td>
                      <Td>
                        <Badge variant={st === "active" ? "success" : st === "upcoming" ? "info" : "default"}>
                          {tEnum("seasonState", st)}
                        </Badge>
                      </Td>
                      <Td className="font-mono text-[11px]">{formatDateTime(s.started_at)}</Td>
                      <Td className="font-mono text-[11px] text-muted-foreground">
                        {s.ends_at ? formatDateTime(s.ends_at) : t("users.fame.ongoing")}
                      </Td>
                      <Td className="font-mono text-[11px]">{s.tiers.join(" · ")}</Td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </Table>

          <Card>
            <CardHeader>
              <div className="min-w-0">
                <CardTitle>{t("users.fame.recentTitle")}</CardTitle>
                <CardDescription>{t("users.fame.recentDesc")}</CardDescription>
              </div>
              <Input
                value={eventRepo}
                onChange={(e) => setEventRepo(e.target.value)}
                placeholder={t("users.fame.filterRepo")}
                className="w-full sm:w-56"
              />
            </CardHeader>
            <CardContent className="p-0">
              <Table embedded>
                <thead>
                  <tr>
                    <Th>{t("common.time")}</Th>
                    <Th>{t("common.user")}</Th>
                    <Th>{t("users.fame.col.repo")}</Th>
                    <Th>{t("common.action")}</Th>
                    <Th>{t("users.fame.col.outcome")}</Th>
                    <Th className="text-right">{t("users.fame.col.points")}</Th>
                  </tr>
                </thead>
                <tbody>
                  {(eventsData?.events ?? []).length === 0 ? (
                    <tr>
                      <Td colSpan={6} className="py-6 text-center text-muted-foreground">
                        {t("users.fame.emptyEvents")}
                      </Td>
                    </tr>
                  ) : (
                    (eventsData?.events ?? []).map((e) => (
                      <tr key={e.id} className="hover:bg-muted/40">
                        <Td className="whitespace-nowrap font-mono text-[11px] text-muted-foreground">
                          {formatRelative(e.at, locale)}
                        </Td>
                        <Td>{e.user_handle ? `@${e.user_handle}` : e.user_name ?? e.user_id ?? "—"}</Td>
                        <Td className="font-mono">{e.repo}</Td>
                        <Td className="font-mono">{e.action}</Td>
                        <Td>
                          <Badge variant={e.outcome === "awarded" ? "success" : "default"}>{e.outcome}</Badge>
                        </Td>
                        <Td className="tnum whitespace-nowrap text-right font-mono">
                          +{e.user_points} / +{e.gizlet_points}
                        </Td>
                      </tr>
                    ))
                  )}
                </tbody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog
        open={pendingAdminChange !== null}
        onOpenChange={(open) => {
          if (!open && !roleMut.isPending) setPendingAdminChange(null);
        }}
      >
        <DialogContent>
          {pendingAdminChange && (
            <>
              <DialogTitle>
                {t(
                  pendingAdminChange.grant ? "users.confirmAdmin.grantTitle" : "users.confirmAdmin.revokeTitle",
                  { name: pendingAdminChange.user.name },
                )}
              </DialogTitle>
              <DialogDescription>
                {t(
                  pendingAdminChange.grant ? "users.confirmAdmin.grantDesc" : "users.confirmAdmin.revokeDesc",
                  { email: pendingAdminChange.user.email },
                )}
              </DialogDescription>
              <div className="mt-4 flex justify-end gap-2">
                <Button
                  variant="outline"
                  disabled={roleMut.isPending}
                  onClick={() => setPendingAdminChange(null)}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  variant={pendingAdminChange.grant ? "default" : "destructive"}
                  disabled={roleMut.isPending}
                  onClick={() =>
                    roleMut.mutate(
                      { userId: pendingAdminChange.user.id, role: "admin", grant: pendingAdminChange.grant },
                      { onSettled: () => setPendingAdminChange(null) },
                    )
                  }
                >
                  {t(pendingAdminChange.grant ? "users.confirmAdmin.grantBtn" : "users.confirmAdmin.revokeBtn")}
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={scheduleOpen} onOpenChange={setScheduleOpen}>
        <DialogContent>
          <DialogTitle>{t("users.dialog.title")}</DialogTitle>
          <DialogDescription>{t("users.dialog.desc")}</DialogDescription>
          <div className="mt-4 flex flex-col gap-3">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label className="text-[11px] font-medium text-muted-foreground">{t("users.dialog.seasonNum")}</label>
                <Input value={seasonNum} onChange={(e) => setSeasonNum(e.target.value)} type="number" min={1} />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-[11px] font-medium text-muted-foreground">{t("users.dialog.startsAt")}</label>
                <Input type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-medium text-muted-foreground">{t("users.dialog.tiers")}</label>
              <Input value={tiersText} onChange={(e) => setTiersText(e.target.value)} className="font-mono" />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" onClick={() => setScheduleOpen(false)}>
                {t("common.cancel")}
              </Button>
              <Button disabled={!startsAt || scheduleMut.isPending} onClick={() => scheduleMut.mutate()}>
                {t("users.dialog.submit")}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
