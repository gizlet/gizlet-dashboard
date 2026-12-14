import { ShieldAlert, ExternalLink, LogOut } from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api";
import { LanguageSwitcher, useI18n } from "@/lib/i18n";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

export function AuthGuard({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { locale, t } = useI18n();
  const apiErr = error instanceof ApiError ? error : null;
  const isNotStaff = apiErr?.status === 403 && apiErr.code === "not_staff";
  const user = (apiErr?.extra?.user as { name?: string; email?: string } | undefined) ?? null;
  const loginUrl =
    locale === "zh-CN"
      ? `https://gizlet.io/login?next=${encodeURIComponent(window.location.href)}&lang=zh-CN`
      : `https://gizlet.io/login?next=${encodeURIComponent(window.location.href)}`;
  const siteUrl = locale === "zh-CN" ? "https://gizlet.io/?lang=zh-CN" : "https://gizlet.io";

  const signOut = async () => {
    await apiFetch("/api/v1/auth/sign-out", { method: "POST" }).catch(() => {});
    onRetry();
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4 sm:p-6">
      <Card className="w-full max-w-md">
        <CardContent className="flex flex-col gap-4 p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-primary font-mono text-sm font-bold text-primary-foreground">
                {isNotStaff ? <ShieldAlert className="h-4 w-4" /> : "G"}
              </div>
              <div className="min-w-0">
                <h1 className="text-base font-semibold leading-snug tracking-tight">
                  {isNotStaff ? t("auth.restrictedTitle") : t("auth.signInTitle")}
                </h1>
                <p className="truncate font-mono text-[11px] text-muted-foreground">dashboard.gizlet.io</p>
              </div>
            </div>
            <LanguageSwitcher />
          </div>

          {isNotStaff ? (
            <>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("auth.restrictedPrefix")}
                <strong className="text-foreground">{user?.email ?? user?.name ?? t("auth.yourAccount")}</strong>
                {t("auth.restrictedMiddle")}
                <code>admin</code>, <code>curator</code>
                {t("auth.restrictedOr")}
                <code>editor</code>
                {t("auth.restrictedSuffix")}
                <code>pnpm role</code>
                {t("auth.restrictedEnd")}
              </p>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <a
                  href={siteUrl}
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                >
                  {t("auth.returnToSite")} <ExternalLink className="h-3 w-3" />
                </a>
                <Button variant="outline" onClick={signOut}>
                  <LogOut className="h-3.5 w-3.5" />
                  {t("auth.signOut")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("auth.signInBodyPrefix")}
                <code>gizlet.io</code>
                {t("auth.signInBodyMiddle")}
                <code>gizlet.io</code>
                {t("auth.signInBodySuffix")}
              </p>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <Button variant="ghost" onClick={onRetry}>
                  {t("auth.recheckSession")}
                </Button>
                <a
                  href={loginUrl}
                  className="inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground shadow-xs hover:opacity-90"
                >
                  {t("auth.continueSignIn")}
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
