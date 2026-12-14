import * as React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  ExternalLink,
  FileText,
  Gamepad2,
  LayoutDashboard,
  LogOut,
  Moon,
  Package,
  PanelLeft,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Users,
} from "lucide-react";
import { apiFetch, type SessionInfo } from "@/lib/api";
import { type I18nKey, LanguageSwitcher, useI18n } from "@/lib/i18n";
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
      { to: "/users", labelKey: "nav.users", keywords: "users staff fame roles 用户 角色 声望", icon: Users, visible: (s) => s.abilities.users },
      { to: "/ops", labelKey: "nav.ops", keywords: "ops health audit log 健康 审计 日志", icon: Activity, visible: () => true },
    ],
  },
];

const ROUTE_TITLE_KEYS: Record<string, I18nKey> = {
  "/overview": "nav.overview",
  "/gizlets": "nav.gizlets",
  "/releases": "nav.releases",
  "/blog": "nav.blog",
  "/moderation": "nav.moderation",
  "/handhelds": "nav.handhelds",
  "/users": "nav.users",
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
  const [cmdOpen, setCmdOpen] = React.useState(false);
  const [cmdQuery, setCmdQuery] = React.useState("");
  const location = useLocation();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { locale, t, tEnum } = useI18n();

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const { data: gizletSearch } = useQuery({
    queryKey: ["cmd-gizlets", cmdQuery],
    queryFn: () =>
      apiFetch<{ gizlets: { repo: string; name: string; visibility: string }[] }>(
        `/api/v1/gizlets?q=${encodeURIComponent(cmdQuery)}&limit=8`,
      ),
    enabled: cmdOpen && session.abilities.gizlets,
  });

  const { data: probeOverview } = useQuery({
    queryKey: ["topbar-probes"],
    queryFn: () =>
      apiFetch<{ probes: { host: string; uptime_pct: number | null }[] }>("/api/v1/overview?range=7d"),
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

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      {/* Sidebar */}
      <aside
        className={cn(
          "flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar transition-[width] duration-150",
          collapsed ? "w-14" : "w-60",
        )}
      >
        <div className="flex h-12 items-center gap-2.5 border-b border-sidebar-border px-3">
          <div className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-primary font-mono text-xs font-bold text-primary-foreground">
            G
          </div>
          {!collapsed && (
            <div className="min-w-0">
              <div className="truncate text-[13px] font-semibold leading-tight text-foreground">{t("app.name")}</div>
              <div className="truncate font-mono text-[10.5px] text-muted-foreground">dashboard.gizlet.io</div>
            </div>
          )}
        </div>

        <div className="px-2.5 pt-2.5">
          <button
            type="button"
            onClick={() => {
              setCmdQuery("");
              setCmdOpen(true);
            }}
            className={cn(
              "flex h-8 w-full cursor-pointer items-center justify-between rounded-md border border-border bg-background px-2 text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground",
              collapsed && "justify-center px-0",
            )}
            title={t("layout.quickJumpTitle")}
          >
            <span className="flex items-center gap-1.5">
              <Search className="h-3.5 w-3.5 shrink-0" />
              {!collapsed && <span>{t("layout.quickJump")}</span>}
            </span>
            {!collapsed && (
              <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px]">⌘K</kbd>
            )}
          </button>
        </div>

        <nav className="flex flex-1 flex-col gap-3 overflow-y-auto px-2 py-3" aria-label={t("nav.aria")}>
          {NAV_GROUPS.map((group) => {
            const items = group.items.filter((i) => i.visible(session));
            if (!items.length) return null;
            const groupLabel = t(group.labelKey);
            return (
              <div key={group.labelKey}>
                {!collapsed && (
                  <div className="px-2 pb-1 text-[11px] font-medium text-muted-foreground">{groupLabel}</div>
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
                        onClick={() => navigate(item.to)}
                        title={collapsed ? label : undefined}
                        className={cn(
                          "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-[12.5px] font-medium transition-colors",
                          active
                            ? "bg-accent font-semibold text-foreground"
                            : "text-muted-foreground hover:bg-accent hover:text-foreground",
                          collapsed && "justify-center px-0",
                        )}
                      >
                        <Icon className="h-4 w-4 shrink-0" />
                        {!collapsed && <span className="truncate">{label}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </nav>

        <div className="flex items-center gap-2 border-t border-sidebar-border p-2.5">
          <div className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-primary text-[11px] font-semibold text-primary-foreground">
            {initials}
          </div>
          {!collapsed && (
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-semibold text-foreground">
                  {session.user?.name ?? t("common.operator")}
                </span>
                <Badge variant="success" className="px-1.5 py-0 text-[10px]">
                  {tEnum("role", session.roles[0] ?? "staff")}
                </Badge>
              </div>
              <div className="truncate font-mono text-[10.5px] text-muted-foreground">
                {session.user?.email ?? session.actor_type}
              </div>
            </div>
          )}
          {!collapsed && (
            <Button
              variant="ghost"
              size="icon"
              onClick={handleSignOut}
              title={t("layout.signOut")}
              aria-label={t("layout.signOut")}
            >
              <LogOut className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-12 items-center justify-between gap-3 border-b border-border bg-background/90 px-4 backdrop-blur-md">
          <div className="flex min-w-0 items-center gap-2.5">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setCollapsed((c) => !c)}
              title={t("layout.toggleSidebar")}
              aria-label={t("layout.toggleSidebar")}
            >
              <PanelLeft className="h-4 w-4" />
            </Button>
            <div className="h-4 w-px bg-border" />
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span>{t("app.brandShort")}</span>
              <span>/</span>
              <span className="font-semibold text-foreground">{currentTitle}</span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {(probeOverview?.probes ?? []).map((p) => (
              <Badge
                key={p.host}
                variant={p.uptime_pct === null ? "default" : p.uptime_pct >= 99 ? "success" : "warning"}
                dot
                className="hidden md:inline-flex font-mono"
              >
                {p.host} {p.uptime_pct !== null ? `${p.uptime_pct}%` : "—"}
              </Badge>
            ))}
            <LanguageSwitcher />
            <Button
              variant="ghost"
              size="icon"
              onClick={onToggleDark}
              aria-label={t("layout.toggleTheme")}
              title={t("layout.toggleTheme")}
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </Button>
            <a
              href={siteLink}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground shadow-xs hover:bg-accent"
            >
              <span>gizlet.io</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </header>

        <main className="mx-auto flex w-full max-w-[1360px] flex-1 flex-col gap-5 p-5">{children}</main>
      </div>

      {/* Command Palette (⌘K) */}
      <Dialog open={cmdOpen} onOpenChange={setCmdOpen}>
        <DialogContent className="p-0 overflow-hidden">
          <DialogTitle className="sr-only">{t("layout.cmdTitle")}</DialogTitle>
          <div className="flex items-center gap-2 border-b border-border px-3.5 py-2.5">
            <Search className="h-4 w-4 text-muted-foreground" />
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
                    <span className="truncate font-medium">{g.name}</span>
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
