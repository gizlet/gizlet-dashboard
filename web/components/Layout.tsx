import * as React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  BarChart3,
  ExternalLink,
  FileText,
  Gamepad2,
  Layers,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Moon,
  Package,
  PanelLeft,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Users,
  X,
} from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { type I18nKey, LanguageSwitcher, useI18n } from "@/lib/i18n";
import { formatProbeHostLabel, type ProbeHostSummaryDto } from "@/lib/probes";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";

interface NavItem {
  to: string;
  labelKey: I18nKey;
  keywords: string;
  icon: React.ComponentType<{ className?: string }>;
  visible: (s: SessionInfo) => boolean;
}

const NAV_GROUPS: { labelKey: I18nKey; items: NavItem[] }[] = [
  {
    labelKey: "nav.group.overview",
    items: [
      { to: "/overview", labelKey: "nav.overview", keywords: "overview dashboard 总览", icon: LayoutDashboard, visible: () => true },
    ],
  },
  {
    labelKey: "nav.group.content",
    items: [
      { to: "/gizlets", labelKey: "nav.gizlets", keywords: "gizlets featured store 应用 精选", icon: Package, visible: (s) => s.abilities.gizlets },
      { to: "/releases", labelKey: "nav.releases", keywords: "releases scans mirror 发布 扫描", icon: ShieldCheck, visible: (s) => s.abilities.releases_read },
      { to: "/queues", labelKey: "nav.queues", keywords: "queues quality backlog mirror scan firefly deep_ai device_perf judge score review formula appeal 队列 质量 评分 公式 申诉 积压 任务", icon: ListChecks, visible: (s) => s.abilities.releases_read || s.abilities.quality },
      { to: "/blog", labelKey: "nav.blog", keywords: "blog cms posts 博客 文章", icon: FileText, visible: (s) => s.abilities.blog },
    ],
  },
  {
    labelKey: "nav.group.trust",
    items: [
      { to: "/moderation", labelKey: "nav.moderation", keywords: "dmca comments moderation 审核 评论", icon: ShieldAlert, visible: (s) => s.abilities.moderation },
    ],
  },
  {
    labelKey: "nav.group.platform",
    items: [
      { to: "/handhelds", labelKey: "nav.handhelds", keywords: "handhelds ports links 掌机 短链", icon: Gamepad2, visible: (s) => s.abilities.handhelds },
      { to: "/platforms", labelKey: "nav.platforms", keywords: "platforms roms emulators aliases 平台 模拟器", icon: Layers, visible: (s) => s.abilities.platforms_read },
      { to: "/users", labelKey: "nav.users", keywords: "users staff fame roles 用户 角色 声望", icon: Users, visible: (s) => s.abilities.users },
      { to: "/analytics", labelKey: "nav.analytics", keywords: "analytics traffic activity ip geo region agent installs funnel users unregistered bots 流量 活跃 地域 机型 装机量 漏斗 真实用户 未注册 匿名", icon: BarChart3, visible: (s) => s.abilities.analytics },
      { to: "/ops", labelKey: "nav.ops", keywords: "ops health audit log 健康 审计 日志", icon: Activity, visible: () => true },
    ],
  },
];

const ROUTE_TITLE_KEYS: Record<string, I18nKey> = {
  "/overview": "nav.overview",
  "/gizlets": "nav.gizlets",
  "/releases": "nav.releases",
  "/queues": "nav.queues",
  "/blog": "nav.blog",
  "/moderation": "nav.moderation",
  "/handhelds": "nav.handhelds",
  "/platforms": "nav.platforms",
  "/users": "nav.users",
  "/analytics": "nav.analytics",
  "/ops": "nav.ops",
};

interface LayoutProps {
  session: SessionInfo;
  dark: boolean;
  onToggleDark: () => void;
  onSignedOut: () => void;
  children: React.ReactNode;
}

export function Layout({ session, dark, onToggleDark, onSignedOut, children }: LayoutProps) {
  const [collapsed, setCollapsed] = React.useState(false);
  const [mobileNavOpen, setMobileNavOpen] = React.useState(false);
  const [cmdOpen, setCmdOpen] = React.useState(false);
  const [cmdQuery, setCmdQuery] = React.useState("");
  const location = useLocation();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { locale, t, tEnum, localizedName } = useI18n();

  React.useEffect(() => {
    setMobileNavOpen(false);
  }, [location.pathname]);

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((open) => !open);
      } else if (e.key === "Escape" && mobileNavOpen) {
        setMobileNavOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileNavOpen]);

  const { data: gizletSearch } = useQuery({
    queryKey: ["cmd-gizlets", cmdQuery],
    queryFn: () =>
      apiFetch<{ gizlets: { repo: string; name: string; names?: Record<string, string>; visibility: string }[] }>(
        `/api/v1/gizlets?q=${encodeURIComponent(cmdQuery)}&limit=8`,
      ),
    enabled: cmdOpen && session.abilities.gizlets,
  });

  const { data: probeOverview } = useQuery({
    queryKey: ["topbar-probes"],
    queryFn: () => apiFetch<{ probes: ProbeHostSummaryDto[] }>("/api/v1/overview?range=7d"),
    staleTime: 60_000,
  });

  const visibleItems = NAV_GROUPS.flatMap((g) => g.items.filter((i) => i.visible(session)));
  const currentTitleKey = ROUTE_TITLE_KEYS[location.pathname];
  const currentTitle = currentTitleKey ? t(currentTitleKey) : t("app.name");

  const filteredNav = visibleItems.filter((item) => {
    const q = cmdQuery.trim().toLowerCase();
    if (!q) return true;
    return `${t(item.labelKey)} ${item.keywords} ${item.to}`.toLowerCase().includes(q);
  });

  const handleSignOut = async () => {
    try {
      await apiFetch("/api/v1/auth/sign-out", { method: "POST" });
      onSignedOut();
    } catch (err) {
      toast(err instanceof Error ? err.message : t("layout.signOutFailed"), "error");
    }
  };

  const initials = (session.user?.name ?? "OP")
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  const siteLink = locale === "zh-CN" ? `${session.site_origin}/?lang=zh-CN` : session.site_origin;

  const handleToggleSidebar = () => {
    if (window.matchMedia("(min-width: 1024px)").matches) {
      setCollapsed((c) => !c);
    } else {
      setMobileNavOpen((o) => !o);
    }
  };

  const renderSidebarBody = (isCollapsed: boolean, showMobileClose: boolean) => (
    <>
      <div
        className={cn(
          "flex h-12 shrink-0 items-center border-b border-sidebar-border",
          isCollapsed ? "justify-center px-0" : "justify-between gap-2.5 px-3.5",
        )}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-primary font-mono text-xs font-bold text-primary-foreground">
            G
          </div>
          {!isCollapsed && (
            <div className="min-w-0">
              <div className="truncate text-[13px] font-semibold leading-tight text-foreground">{t("app.name")}</div>
              <div className="truncate font-mono text-[10.5px] text-muted-foreground">dashboard.gizlet.io</div>
            </div>
          )}
        </div>
        {showMobileClose && (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setMobileNavOpen(false)}
            aria-label={t("common.close")}
            className="shrink-0"
          >
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>

      <div className={cn("shrink-0 pt-3", isCollapsed ? "px-2" : "px-3")}>
        <button
          type="button"
          onClick={() => {
            setMobileNavOpen(false);
            setCmdQuery("");
            setCmdOpen(true);
          }}
          className={cn(
            "flex h-8 w-full cursor-pointer items-center justify-between rounded-md border border-border bg-background px-2.5 text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground",
            isCollapsed && "justify-center px-0",
          )}
          title={t("layout.quickJumpTitle")}
        >
          <span className="flex min-w-0 items-center gap-2">
            <Search className="h-3.5 w-3.5 shrink-0" />
            {!isCollapsed && <span className="truncate">{t("layout.quickJump")}</span>}
          </span>
          {!isCollapsed && (
            <kbd className="shrink-0 rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px] leading-none">
              ⌘K
            </kbd>
          )}
        </button>
      </div>

      <nav
        className={cn("flex flex-1 flex-col gap-3.5 overflow-y-auto py-3", isCollapsed ? "px-2" : "px-2.5")}
        aria-label={t("nav.aria")}
      >
        {NAV_GROUPS.map((group) => {
          const items = group.items.filter((i) => i.visible(session));
          if (!items.length) return null;
          const groupLabel = t(group.labelKey);
          return (
            <div key={group.labelKey}>
              {!isCollapsed && (
                <div className="px-2 pb-1.5 text-[11px] font-medium text-muted-foreground">{groupLabel}</div>
              )}
              <div className="flex flex-col gap-0.5">
                {items.map((item) => {
                  const active = location.pathname === item.to;
                  const Icon = item.icon;
                  const label = t(item.labelKey);
                  return (
                    <button
                      key={item.to}
                      type="button"
                      onClick={() => {
                        navigate(item.to);
                        setMobileNavOpen(false);
                      }}
                      title={isCollapsed ? label : undefined}
                      className={cn(
                        "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-[12.5px] font-medium transition-colors",
                        active
                          ? "bg-accent font-semibold text-foreground"
                          : "text-muted-foreground hover:bg-accent hover:text-foreground",
                        isCollapsed && "justify-center px-0",
                      )}
                    >
                      <Icon className="h-4 w-4 shrink-0" />
                      {!isCollapsed && <span className="truncate">{label}</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </nav>

      <div
        className={cn(
          "flex shrink-0 border-t border-sidebar-border",
          isCollapsed ? "flex-col items-center gap-2 px-0 py-2.5" : "items-center gap-2.5 p-3",
        )}
      >
        <div
          title={isCollapsed ? `${session.user?.name ?? t("common.operator")} (${session.user?.email ?? session.actor_type})` : undefined}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-primary text-[11px] font-semibold text-primary-foreground"
        >
          {initials}
        </div>
        {!isCollapsed && (
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-xs font-semibold text-foreground">
                {session.user?.name ?? t("common.operator")}
              </span>
              <Badge
                variant={session.is_bootstrap_admin ? "warning" : "success"}
                className="shrink-0 px-1.5 py-0 text-[10px]"
              >
                {session.is_bootstrap_admin ? t("role.bootstrapAdmin") : tEnum("role", session.roles[0] ?? "staff")}
              </Badge>
            </div>
            <div className="truncate font-mono text-[10.5px] text-muted-foreground">
              {session.user?.email ?? session.actor_type}
            </div>
          </div>
        )}
        <Button
          variant="ghost"
          size="icon"
          onClick={handleSignOut}
          title={t("layout.signOut")}
          aria-label={t("layout.signOut")}
          className="shrink-0"
        >
          <LogOut className="h-3.5 w-3.5" />
        </Button>
      </div>
    </>
  );

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      {/* Desktop Sticky Sidebar */}
      <aside
        className={cn(
          "hidden lg:sticky lg:top-0 lg:flex lg:h-screen lg:shrink-0 lg:flex-col border-r border-sidebar-border bg-sidebar transition-[width] duration-150",
          collapsed ? "w-14" : "w-60",
        )}
      >
        {renderSidebarBody(collapsed, false)}
      </aside>

      {/* Mobile / Tablet Off-canvas Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div
            className="fixed inset-0 bg-black/45 backdrop-blur-[1px]"
            aria-hidden="true"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="fixed inset-y-0 left-0 z-50 flex w-64 max-w-[82vw] flex-col border-r border-sidebar-border bg-sidebar shadow-2xl">
            {renderSidebarBody(false, true)}
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-background/90 px-4 backdrop-blur-md sm:px-6">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Button
              variant="ghost"
              size="icon"
              onClick={handleToggleSidebar}
              title={t("layout.toggleSidebar")}
              aria-label={t("layout.toggleSidebar")}
              className="shrink-0"
            >
              <PanelLeft className="h-4 w-4" />
            </Button>
            <div className="h-4 w-px shrink-0 bg-border" />
            <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <span className="hidden shrink-0 sm:inline">{t("app.brandShort")}</span>
              <span className="hidden shrink-0 sm:inline">/</span>
              <span className="truncate font-semibold text-foreground">{currentTitle}</span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {(probeOverview?.probes ?? []).map((p) => {
              const blocked = (p.regions ?? []).filter((r) => r.status === "blocked");
              const degraded = (p.regions ?? []).filter((r) => r.status === "degraded");
              const notes: string[] = [];
              if (blocked.length > 0) {
                notes.push(
                  t("overview.probes.tooltipBlocked", {
                    regions: blocked.map((r) => tEnum("probeRegion", r.region)).join(", "),
                  }),
                );
              }
              if (degraded.length > 0) {
                notes.push(
                  t("overview.probes.tooltipDegraded", {
                    regions: degraded.map((r) => tEnum("probeRegion", r.region)).join(", "),
                  }),
                );
              }
              return (
                <Badge
                  key={p.host}
                  title={
                    notes.length > 0
                      ? `${formatProbeHostLabel(p.host)} · ${notes.join(" · ")}`
                      : formatProbeHostLabel(p.host)
                  }
                  variant={p.uptime_pct === null ? "default" : p.uptime_pct >= 99 ? "success" : "warning"}
                  dot
                  className="hidden xl:inline-flex font-mono"
                >
                  {formatProbeHostLabel(p.host, true)} {p.uptime_pct !== null ? `${p.uptime_pct}%` : "—"}
                </Badge>
              );
            })}
            <LanguageSwitcher />
            <Button
              variant="ghost"
              size="icon"
              onClick={onToggleDark}
              aria-label={t("layout.toggleTheme")}
              title={t("layout.toggleTheme")}
              className="shrink-0"
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </Button>
            <a
              href={siteLink}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-accent"
            >
              <span className="hidden sm:inline">gizlet.io</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
        </header>

        <main className="mx-auto flex w-full max-w-[1360px] flex-1 flex-col gap-6 px-4 py-5 sm:px-6 sm:py-6">
          {children}
        </main>
      </div>

      {/* Command Palette (⌘K) */}
      <Dialog open={cmdOpen} onOpenChange={setCmdOpen}>
        <DialogContent className="overflow-hidden p-0 sm:p-0">
          <DialogTitle className="sr-only">{t("layout.cmdTitle")}</DialogTitle>
          <div className="flex items-center gap-2 border-b border-border py-3 pl-4 pr-11">
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
            <input
              autoFocus
              value={cmdQuery}
              onChange={(e) => setCmdQuery(e.target.value)}
              placeholder={t("layout.cmdPlaceholder")}
              className="flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
            />
          </div>
          <div className="max-h-72 overflow-y-auto p-1.5">
            {filteredNav.map((item) => (
              <button
                key={item.to}
                type="button"
                onClick={() => {
                  navigate(item.to);
                  setCmdOpen(false);
                }}
                className="flex w-full cursor-pointer items-center justify-between rounded-md px-2.5 py-2 text-xs hover:bg-accent"
              >
                <span className="flex items-center gap-2">
                  <item.icon className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>{t("layout.cmdGoTo", { label: t(item.labelKey) })}</span>
                </span>
                <span className="font-mono text-[11px] text-muted-foreground">{item.to}</span>
              </button>
            ))}
            {session.abilities.gizlets && (gizletSearch?.gizlets ?? []).length > 0 && (
              <>
                <div className="px-2.5 pb-1 pt-2 text-[10.5px] font-medium text-muted-foreground">
                  {t("layout.cmdGizlets")}
                </div>
                {(gizletSearch?.gizlets ?? []).map((g) => (
                  <button
                    key={g.repo}
                    type="button"
                    onClick={() => {
                      navigate(`/gizlets?inspect=${encodeURIComponent(g.repo)}`);
                      setCmdOpen(false);
                    }}
                    className="flex w-full cursor-pointer items-center justify-between rounded-md px-2.5 py-2 text-xs hover:bg-accent"
                  >
                    <span className="truncate font-medium">{localizedName(g.names, g.name)}</span>
                    <span className="ml-2 truncate font-mono text-[11px] text-muted-foreground">{g.repo}</span>
                  </button>
                ))}
              </>
            )}
            {filteredNav.length === 0 && (gizletSearch?.gizlets ?? []).length === 0 && (
              <div className="py-6 text-center text-xs text-muted-foreground">{t("layout.cmdEmpty")}</div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
