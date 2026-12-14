import * as React from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { formatRelative } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, Td, Th } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";

interface OverviewResponse {
  range: "7d" | "30d" | "90d";
  gizlets: {
    total: number;
    listed: number;
    published: number;
    runtimes: number;
    unpublished: number;
    blocked: number;
    total_downloads: number;
    awaiting_review: number;
  } | null;
  accounts: { users: number; active_devices: number; cloud_profiles: number } | null;
  blog: {
    total: number;
    published: number;
    drafts: number;
    changed: number;
    recent: { id: number; slug: string; title: string; category: string; state: string; updated_at: string }[];
  } | null;
  trend: { day: string; downloads: number; events: number }[];
  awaiting: {
    repo: string;
    name: string;
    owner: string;
    kind: string;
    platform: string | null;
    source: string;
    version: string | null;
    warnings: string[];
    updated_at: string;
  }[];
  probes: {
    host: string;
    uptime_pct: number | null;
    avg_latency_ms: number | null;
    hours: { hour: string; status: "ok" | "partial" | "down" | "empty"; latency_ms: number | null }[];
  }[];
}

export function OverviewPage({ session }: { session: SessionInfo }) {
  const [range, setRange] = React.useState<"7d" | "30d" | "90d">("30d");
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { toast } = useToast();

  const { data, isLoading } = useQuery({
    queryKey: ["overview", range],
    queryFn: () => apiFetch<OverviewResponse>(`/api/v1/overview?range=${range}`),
  });

  const approveMutation = useMutation({
    mutationFn: (repo: string) =>
      apiFetch(`/api/v1/gizlets/${repo}/visibility`, {
        method: "POST",
        body: { visibility: "listed", reason: "Approved from Overview queue" },
      }),
    onSuccess: (_res, repo) => {
      toast(`Approved ${repo} as listed`);
      void qc.invalidateQueries({ queryKey: ["overview"] });
      void qc.invalidateQueries({ queryKey: ["gizlets"] });
    },
    onError: (err) => toast(err instanceof Error ? err.message : "Failed to approve", "error"),
  });

  const editorOnly = !session.abilities.gizlets && session.abilities.blog;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold tracking-tight">Overview</h1>
          <p className="text-xs text-muted-foreground">
            Live metrics across D1 <code>gizlet</code>, Neon Postgres, and <code>STATUS_DB</code> (role:{" "}
            <code>{session.roles.join(", ")}</code>)
          </p>
        </div>
        <div className="inline-flex rounded-md border border-border bg-muted p-0.5">
          {(["7d", "30d", "90d"] as const).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRange(r)}
              className={`cursor-pointer rounded-sm px-2.5 py-1 text-xs font-medium ${
                range === r ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {r}
            </button>
          ))}
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {data?.gizlets && (
          <>
            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Indexed Gizlets</span>
                  <Badge variant="success">{data.gizlets.listed} listed</Badge>
                </div>
                <div className="tnum mt-2 text-2xl font-bold tracking-tight">{data.gizlets.total.toLocaleString()}</div>
                <div className="mt-1 text-[11px] text-muted-foreground">
                  {data.gizlets.published} published · {data.gizlets.runtimes} runtimes · {data.gizlets.blocked} blocked
                </div>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-4">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>Awaiting Review</span>
                  <Badge variant={data.gizlets.awaiting_review ? "warning" : "success"}>
                    {data.gizlets.awaiting_review} queue
                  </Badge>
                </div>
                <div className="tnum mt-2 text-2xl font-bold tracking-tight">{data.gizlets.awaiting_review}</div>
                <div className="mt-1 text-[11px] text-muted-foreground">ready release · unlocked visibility</div>
              </CardContent>
            </Card>
          </>
        )}
        {data?.accounts && (
          <Card>
            <CardContent className="p-4">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Registered Accounts</span>
                <Badge variant="info">{data.accounts.active_devices} active dev</Badge>
              </div>
              <div className="tnum mt-2 text-2xl font-bold tracking-tight">{data.accounts.users.toLocaleString()}</div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {data.accounts.cloud_profiles} cloud save profiles
              </div>
            </CardContent>
          </Card>
        )}
        {data?.blog && (
          <Card>
            <CardContent className="p-4">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Blog Posts</span>
                <Badge variant="violet">{data.blog.published} live</Badge>
              </div>
              <div className="tnum mt-2 text-2xl font-bold tracking-tight">{data.blog.total}</div>
              <div className="mt-1 text-[11px] text-muted-foreground">
                {data.blog.drafts} draft · {data.blog.changed} unpublished changes
              </div>
            </CardContent>
          </Card>
        )}
      </div>

      {/* Chart + Probes */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {session.abilities.gizlets && (
          <Card className="lg:col-span-2">
            <CardHeader>
              <div>
                <CardTitle>Downloads &amp; Fame Events ({range})</CardTitle>
                <CardDescription>Daily UTC aggregates from DB.fame_events</CardDescription>
              </div>
              <Badge className="font-mono">DB.fame_events</Badge>
            </CardHeader>
            <CardContent className="h-56 pt-4">
              {isLoading ? (
                <div className="grid h-full place-items-center text-xs text-muted-foreground">Loading chart…</div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={data?.trend ?? []} margin={{ top: 6, right: 8, left: -16, bottom: 0 }}>
                    <defs>
                      <linearGradient id="eventsGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="currentColor" stopOpacity={0.22} />
                        <stop offset="95%" stopColor="currentColor" stopOpacity={0.01} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                    <XAxis dataKey="day" tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} tickFormatter={(v: string) => v.slice(5)} />
                    <YAxis tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} allowDecimals={false} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: "var(--popover)",
                        border: "1px solid var(--border)",
                        borderRadius: "6px",
                        fontSize: "11px",
                      }}
                    />
                    <Area type="monotone" dataKey="events" name="Fame Events" stroke="var(--foreground)" fill="url(#eventsGrad)" strokeWidth={1.8} />
                    <Area type="monotone" dataKey="downloads" name="Downloads" stroke="#2563eb" fillOpacity={0} strokeWidth={1.6} />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </CardContent>
          </Card>
        )}

        <Card className={session.abilities.gizlets ? "" : "lg:col-span-3"}>
          <CardHeader>
            <div>
              <CardTitle>Edge Probes (24h)</CardTitle>
              <CardDescription>Read-only from STATUS_DB.status_probes</CardDescription>
            </div>
            <Badge variant="success">Direct CF</Badge>
          </CardHeader>
          <CardContent className="flex flex-col gap-3.5">
            {(data?.probes ?? []).map((p) => (
              <div key={p.host}>
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span className="font-mono font-semibold">{p.host}</span>
                  <span className="tnum text-[11px] text-muted-foreground">
                    {p.uptime_pct !== null ? `${p.uptime_pct}%` : "no data"}
                    {p.avg_latency_ms !== null ? ` · ${p.avg_latency_ms}ms` : ""}
                  </span>
                </div>
                <div className="flex h-5 gap-0.5">
                  {p.hours.map((h) => (
                    <span
                      key={h.hour}
                      title={`${h.hour.slice(0, 16)}Z · ${h.status}${h.latency_ms ? ` (${h.latency_ms}ms)` : ""}`}
                      className={`flex-1 rounded-[2px] ${
                        h.status === "ok"
                          ? "bg-emerald-500/90"
                          : h.status === "partial"
                            ? "bg-amber-500/90"
                            : h.status === "down"
                              ? "bg-red-500/90"
                              : "bg-muted"
                      }`}
                    />
                  ))}
                </div>
              </div>
            ))}
            <div className="border-t border-border pt-2.5 text-[11px] text-muted-foreground">
              <code>dashboard.gizlet.io</code> connects directly to Cloudflare and does not route through{" "}
              <code>gizlet.cc</code>.
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Role-scoped action queue */}
      {editorOnly ? (
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Recent Blog Posts</CardTitle>
              <CardDescription>Editor working queue</CardDescription>
            </div>
            <Button variant="default" size="sm" onClick={() => navigate("/blog")}>
              Open Blog CMS
            </Button>
          </CardHeader>
          <CardContent className="p-0">
            <Table className="border-0 rounded-none">
              <thead>
                <tr>
                  <Th>Post</Th>
                  <Th>Category</Th>
                  <Th>State</Th>
                  <Th>Updated</Th>
                </tr>
              </thead>
              <tbody>
                {(data?.blog?.recent ?? []).map((p) => (
                  <tr
                    key={p.id}
                    onClick={() => navigate(`/blog?post=${p.id}`)}
                    className="cursor-pointer hover:bg-muted/60"
                  >
                    <Td>
                      <div className="font-medium">{p.title}</div>
                      <div className="font-mono text-[11px] text-muted-foreground">/blog/{p.slug}</div>
                    </Td>
                    <Td>
                      <Badge>{p.category}</Badge>
                    </Td>
                    <Td>
                      <Badge variant={p.state === "published" ? "success" : p.state === "changed" ? "warning" : "info"}>
                        {p.state}
                      </Badge>
                    </Td>
                    <Td className="text-muted-foreground">{formatRelative(p.updated_at)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </CardContent>
        </Card>
      ) : (
        session.abilities.gizlets && (
          <Card>
            <CardHeader>
              <div>
                <CardTitle>Awaiting Editorial Approval</CardTitle>
                <CardDescription>Ready releases with unlocked visibility awaiting listing decision</CardDescription>
              </div>
              <Button variant="outline" size="sm" onClick={() => navigate("/gizlets")}>
                All Gizlets
              </Button>
            </CardHeader>
            <CardContent className="p-0">
              {(data?.awaiting ?? []).length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  No Gizlets currently awaiting editorial approval.
                </div>
              ) : (
                <Table className="border-0 rounded-none">
                  <thead>
                    <tr>
                      <Th>Gizlet</Th>
                      <Th>Source</Th>
                      <Th>Version</Th>
                      <Th>Warnings</Th>
                      <Th className="text-right">Actions</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {(data?.awaiting ?? []).map((g) => (
                      <tr key={g.repo} className="hover:bg-muted/60">
                        <Td>
                          <div className="font-medium">{g.name}</div>
                          <div className="font-mono text-[11px] text-muted-foreground">{g.repo}</div>
                        </Td>
                        <Td>
                          <Badge>{g.source}</Badge>
                        </Td>
                        <Td className="font-mono">{g.version ? `v${g.version}` : "—"}</Td>
                        <Td>
                          {g.warnings.length ? (
                            <Badge variant="warning">{g.warnings.join(", ")}</Badge>
                          ) : (
                            <Badge variant="success">0 warnings</Badge>
                          )}
                        </Td>
                        <Td className="text-right whitespace-nowrap">
                          <div className="inline-flex gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => navigate(`/gizlets?inspect=${encodeURIComponent(g.repo)}`)}
                            >
                              Inspect
                            </Button>
                            <Button
                              size="sm"
                              variant="default"
                              disabled={approveMutation.isPending}
                              onClick={() => approveMutation.mutate(g.repo)}
                            >
                              Approve Listed
                            </Button>
                          </div>
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              )}
            </CardContent>
          </Card>
        )
      )}
    </div>
  );
}
