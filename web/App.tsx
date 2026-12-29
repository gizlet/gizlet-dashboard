import * as React from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, apiFetch, type SessionInfo } from "@/lib/api";
import { I18nProvider, useI18n } from "@/lib/i18n";
import { Layout } from "@/components/Layout";
import { ToastProvider } from "@/components/ui/toast";
import { AuthGuard } from "@/pages/AuthGuard";
import { OverviewPage } from "@/pages/OverviewPage";
import { GizletsPage } from "@/pages/GizletsPage";
import { ReleasesPage } from "@/pages/ReleasesPage";
import { QueuesPage } from "@/pages/QueuesPage";
import { BlogPage } from "@/pages/BlogPage";
import { ModerationPage } from "@/pages/ModerationPage";
import { HandheldsPage } from "@/pages/HandheldsPage";
import { PlatformsPage } from "@/pages/PlatformsPage";
import { UsersPage } from "@/pages/UsersPage";
import { AnalyticsPage } from "@/pages/AnalyticsPage";
import { OpsPage } from "@/pages/OpsPage";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: (count, error) => {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404)) {
          return false;
        }
        return count < 1;
      },
    },
  },
});

function DashboardShell({ dark, onToggleDark }: { dark: boolean; onToggleDark: () => void }) {
  const qc = useQueryClient();
  const { t } = useI18n();
  const {
    data: session,
    error,
    isLoading,
    refetch,
  } = useQuery({
    queryKey: ["session"],
    queryFn: () => apiFetch<SessionInfo>("/api/v1/session"),
  });

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background text-xs text-muted-foreground">
        {t("app.loading")}
      </div>
    );
  }

  if (error || !session) {
    return <AuthGuard error={error} onRetry={() => void refetch()} />;
  }

  const handleSignedOut = () => {
    qc.clear();
    void refetch();
  };

  return (
    <Layout session={session} dark={dark} onToggleDark={onToggleDark} onSignedOut={handleSignedOut}>
      <Routes>
        <Route path="/" element={<Navigate to="/overview" replace />} />
        <Route path="/overview" element={<OverviewPage session={session} />} />
        <Route
          path="/gizlets"
          element={session.abilities.gizlets ? <GizletsPage session={session} /> : <Navigate to="/overview" replace />}
        />
        <Route
          path="/releases"
          element={
            session.abilities.releases_read ? <ReleasesPage session={session} /> : <Navigate to="/overview" replace />
          }
        />
        <Route
          path="/queues"
          element={
            session.abilities.releases_read || session.abilities.quality ? (
              <QueuesPage session={session} />
            ) : (
              <Navigate to="/overview" replace />
            )
          }
        />
        <Route
          path="/quality"
          element={
            session.abilities.quality ? (
              <Navigate to="/queues?tab=quality" replace />
            ) : (
              <Navigate to="/overview" replace />
            )
          }
        />
        <Route
          path="/blog"
          element={session.abilities.blog ? <BlogPage dark={dark} /> : <Navigate to="/overview" replace />}
        />
        <Route
          path="/moderation"
          element={
            session.abilities.moderation ? <ModerationPage session={session} /> : <Navigate to="/overview" replace />
          }
        />
        <Route
          path="/handhelds"
          element={
            session.abilities.handhelds ? <HandheldsPage session={session} /> : <Navigate to="/overview" replace />
          }
        />
        <Route
          path="/platforms"
          element={
            session.abilities.platforms_read ? <PlatformsPage session={session} /> : <Navigate to="/overview" replace />
          }
        />
        <Route
          path="/users"
          element={session.abilities.users ? <UsersPage session={session} /> : <Navigate to="/overview" replace />}
        />
        <Route
          path="/analytics"
          element={session.abilities.analytics ? <AnalyticsPage /> : <Navigate to="/overview" replace />}
        />
        <Route path="/ops" element={<OpsPage session={session} />} />
        <Route path="*" element={<Navigate to="/overview" replace />} />
      </Routes>
    </Layout>
  );
}

export function App() {
  const [dark, setDark] = React.useState<boolean>(() => {
    const saved = window.localStorage.getItem("gizlet-console-theme");
    if (saved === "dark") return true;
    if (saved === "light") return false;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  });

  React.useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    window.localStorage.setItem("gizlet-console-theme", dark ? "dark" : "light");
  }, [dark]);

  return (
    <I18nProvider>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <BrowserRouter>
            <DashboardShell dark={dark} onToggleDark={() => setDark((d) => !d)} />
          </BrowserRouter>
        </ToastProvider>
      </QueryClientProvider>
    </I18nProvider>
  );
}
