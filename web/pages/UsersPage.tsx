import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarPlus, Lock, Play } from "lucide-react";
import { apiFetch, type Role } from "@/lib/api";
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
  roles: Role[];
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
  roles: Role[];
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

export function UsersPage() {
  const [tab, setTab] = React.useState<"users" | "fame">("users");
  const [q, setQ] = React.useState("");
  const [minLenDrafts, setMinLenDrafts] = React.useState<Record<string, string>>({});

  // Fame state
  const [eventRepo, setEventRepo] = React.useState("");
  const [scheduleOpen, setScheduleOpen] = React.useState(false);
  const [seasonNum, setSeasonNum] = React.useState("2");
  const [startsAt, setStartsAt] = React.useState("");
  const [tiersText, setTiersText] = React.useState("0, 20, 60, 150, 400, 1000, 2500");

  const qc = useQueryClient();
  const { toast } = useToast();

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
    mutationFn: ({ userId, role, grant }: { userId: string; role: "editor" | "curator"; grant: boolean }) =>
      apiFetch(`/api/v1/staff/members/${encodeURIComponent(userId)}/roles/${role}`, {
        method: grant ? "PUT" : "DELETE",
      }),
    onSuccess: (_res, vars) => {
      toast(`${vars.grant ? "Granted" : "Revoked"} ${vars.role}`);
      void qc.invalidateQueries({ queryKey: ["users"] });
      void qc.invalidateQueries({ queryKey: ["staff-members"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to update role", "error"),
  });

  const minLenMut = useMutation({
    mutationFn: ({ userId, minLength }: { userId: string; minLength: number }) =>
      apiFetch(`/api/v1/users/${encodeURIComponent(userId)}/link-min-length`, {
        method: "PUT",
        body: { min_length: minLength },
      }),
    onSuccess: (_res, vars) => {
      toast(`Updated link min length to ${vars.minLength}`);
      void qc.invalidateQueries({ queryKey: ["users"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to update link min length", "error"),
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
      toast("Scheduled Fame season");
      setScheduleOpen(false);
      void qc.invalidateQueries({ queryKey: ["fame-seasons"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to schedule season", "error"),
  });

  const maintainMut = useMutation({
    mutationFn: () => apiFetch<{ settled: number; seasons: number }>("/api/v1/fame/maintain", { method: "POST" }),
    onSuccess: (res) => {
      toast(`Fame maintenance complete (${JSON.stringify(res)})`);
      void qc.invalidateQueries({ queryKey: ["fame-seasons"] });
      void qc.invalidateQueries({ queryKey: ["fame-events"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Fame maintenance failed", "error"),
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
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-lg font-bold tracking-tight">Users, Staff & Fame</h1>
        <p className="text-xs text-muted-foreground">
          Manage user quotas, grant/revoke <code>editor</code> and <code>curator</code> roles (changes apply
          immediately), and schedule Fame seasons. <code>admin</code> is CLI-only via <code>pnpm role</code>.
        </p>
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as "users" | "fame")} className="flex flex-col gap-4">
        <TabsList className="w-fit">
          <TabsTrigger value="users">Users & Staff ({staffData?.members.length ?? 0} staff)</TabsTrigger>
          <TabsTrigger value="fame">Fame Seasons & Events</TabsTrigger>
        </TabsList>

        <TabsContent value="users" className="flex flex-col gap-4">
          {staffData && staffData.members.length > 0 && (
            <Card>
              <CardHeader>
                <div>
                  <CardTitle>Active Staff Roster</CardTitle>
                  <CardDescription>Current holders of admin, curator, or editor privileges</CardDescription>
                </div>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-2">
                {staffData.members.map((m) => (
                  <div
                    key={m.user_id}
                    className="flex items-center gap-2 rounded-md border border-border bg-sidebar px-2.5 py-1.5 text-xs"
                  >
                    <span className="font-semibold">{m.name}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">{m.email}</span>
                    <div className="flex gap-1">
                      {m.roles.map((r) => (
                        <Badge key={r} variant={r === "admin" ? "destructive" : r === "curator" ? "warning" : "info"}>
                          {r}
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
              placeholder="Search users by email, handle, GitHub login, or user ID…"
              className="w-80"
            />
          </div>

          <Table>
            <thead>
              <tr>
                <Th>User</Th>
                <Th>Resources</Th>
                <Th>Link Min Length</Th>
                <Th>Editor</Th>
                <Th>Curator</Th>
                <Th>Privilege</Th>
              </tr>
            </thead>
            <tbody>
              {loadingUsers ? (
                <tr>
                  <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                    Loading users…
                  </Td>
                </tr>
              ) : (usersData?.users ?? []).length === 0 ? (
                <tr>
                  <Td colSpan={6} className="py-8 text-center text-muted-foreground">
                    No matching users.
                  </Td>
                </tr>
              ) : (
                (usersData?.users ?? []).map((u) => {
                  const isAdmin = u.roles.includes("admin");
                  const isEditor = u.roles.includes("editor");
                  const isCurator = u.roles.includes("curator");
                  const minLenVal = minLenDrafts[u.id] ?? String(u.link_min_length);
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
                        {u.device_count} dev · {u.cloud_profiles} cloud ({formatBytes(u.cloud_bytes)}) · {u.api_key_count}{" "}
                        keys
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
                            size="sm"
                            variant="outline"
                            disabled={minLenMut.isPending}
                            onClick={() =>
                              minLenMut.mutate({ userId: u.id, minLength: Number.parseInt(minLenVal, 10) || 6 })
                            }
                          >
                            Set
                          </Button>
                        </div>
                      </Td>
                      <Td>
                        <Switch
                          checked={isEditor}
                          disabled={isAdmin || roleMut.isPending}
                          aria-label={`Toggle editor role for ${u.email}`}
                          onCheckedChange={(checked) => roleMut.mutate({ userId: u.id, role: "editor", grant: checked })}
                        />
                      </Td>
                      <Td>
                        <Switch
                          checked={isCurator}
                          disabled={isAdmin || roleMut.isPending}
                          aria-label={`Toggle curator role for ${u.email}`}
                          onCheckedChange={(checked) => roleMut.mutate({ userId: u.id, role: "curator", grant: checked })}
                        />
                      </Td>
                      <Td>
                        {isAdmin ? (
                          <Badge variant="destructive">
                            <Lock className="h-2.5 w-2.5" />
                            admin (CLI)
                          </Badge>
                        ) : u.roles.length > 0 ? (
                          <div className="flex gap-1">
                            {u.roles.map((r) => (
                              <Badge key={r} variant="info">
                                {r}
                              </Badge>
                            ))}
                          </div>
                        ) : (
                          <span className="text-[11px] text-muted-foreground">member</span>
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
                Pending queue: {fameData?.pending_total ?? 0}
              </Badge>
              <Badge className="font-mono">30d events: {fameData?.events_30d ?? 0}</Badge>
              {Object.entries(fameData?.pending ?? {}).map(([k, v]) => (
                <Badge key={k} variant="warning" className="font-mono">
                  {k}: {v}
                </Badge>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="outline" disabled={maintainMut.isPending} onClick={() => maintainMut.mutate()}>
                <Play className="h-3.5 w-3.5" />
                Run maintainFame()
              </Button>
              <Button size="sm" onClick={openScheduleModal}>
                <CalendarPlus className="h-3.5 w-3.5" />
                Schedule Next Season
              </Button>
            </div>
          </div>

          <Table>
            <thead>
              <tr>
                <Th>Season</Th>
                <Th>State</Th>
                <Th>Starts</Th>
                <Th>Ends</Th>
                <Th>Tier Thresholds ({(fameData?.tiers ?? []).map((t) => t.name).join(" / ")})</Th>
              </tr>
            </thead>
            <tbody>
              {loadingFame ? (
                <tr>
                  <Td colSpan={5} className="py-6 text-center text-muted-foreground">
                    Loading seasons…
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
                          {st}
                        </Badge>
                      </Td>
                      <Td className="font-mono text-[11px]">{formatDateTime(s.started_at)}</Td>
                      <Td className="font-mono text-[11px] text-muted-foreground">
                        {s.ends_at ? formatDateTime(s.ends_at) : "ongoing"}
                      </Td>
                      <Td className="font-mono text-[11px]">{s.tiers.join(" · ")}</Td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </Table>

          <Card>
            <CardHeader className="flex-wrap">
              <div>
                <CardTitle>Recent Fame Events (30d)</CardTitle>
                <CardDescription>Auditable scoring log across reviews, releases, and contributions</CardDescription>
              </div>
              <Input
                value={eventRepo}
                onChange={(e) => setEventRepo(e.target.value)}
                placeholder="Filter by repo…"
                className="w-52"
              />
            </CardHeader>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr>
                    <Th>Time</Th>
                    <Th>User</Th>
                    <Th>Repo</Th>
                    <Th>Action</Th>
                    <Th>Outcome</Th>
                    <Th className="text-right">Points (User / Gizlet)</Th>
                  </tr>
                </thead>
                <tbody>
                  {(eventsData?.events ?? []).length === 0 ? (
                    <tr>
                      <Td colSpan={6} className="py-6 text-center text-muted-foreground">
                        No Fame events in the last 30 days.
                      </Td>
                    </tr>
                  ) : (
                    (eventsData?.events ?? []).map((e) => (
                      <tr key={e.id} className="hover:bg-muted/40">
                        <Td className="font-mono text-[11px] text-muted-foreground">{formatRelative(e.at)}</Td>
                        <Td>{e.user_handle ? `@${e.user_handle}` : e.user_name ?? e.user_id ?? "—"}</Td>
                        <Td className="font-mono">{e.repo}</Td>
                        <Td className="font-mono">{e.action}</Td>
                        <Td>
                          <Badge variant={e.outcome === "awarded" ? "success" : "default"}>{e.outcome}</Badge>
                        </Td>
                        <Td className="text-right font-mono">
                          +{e.user_points} / +{e.gizlet_points}
                        </Td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog open={scheduleOpen} onOpenChange={setScheduleOpen}>
        <DialogContent>
          <DialogTitle>Schedule Next Fame Season</DialogTitle>
          <DialogDescription>
            Schedule the upcoming season start timestamp and optional 7-tier strictly rising thresholds starting at 0.
          </DialogDescription>
          <div className="mt-4 flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <label className="text-[11px] font-medium text-muted-foreground">Season Number</label>
                <Input value={seasonNum} onChange={(e) => setSeasonNum(e.target.value)} type="number" min={1} />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-[11px] font-medium text-muted-foreground">Starts At (Local)</label>
                <Input type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-medium text-muted-foreground">7 Tier Thresholds (comma separated)</label>
              <Input value={tiersText} onChange={(e) => setTiersText(e.target.value)} className="font-mono" />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" onClick={() => setScheduleOpen(false)}>
                Cancel
              </Button>
              <Button disabled={!startsAt || scheduleMut.isPending} onClick={() => scheduleMut.mutate()}>
                Schedule Season
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
