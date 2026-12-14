import { ShieldAlert, ExternalLink, LogOut } from "lucide-react";
import { ApiError, apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

export function AuthGuard({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const apiErr = error instanceof ApiError ? error : null;
  const isNotStaff = apiErr?.status === 403 && apiErr.code === "not_staff";
  const user = (apiErr?.extra?.user as { name?: string; email?: string } | undefined) ?? null;
  const loginUrl = `https://gizlet.io/login?next=${encodeURIComponent(window.location.href)}`;

  const signOut = async () => {
    await apiFetch("/api/v1/auth/sign-out", { method: "POST" }).catch(() => {});
    onRetry();
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <CardContent className="flex flex-col gap-4 p-6">
          <div className="flex items-center gap-3">
            <div className="grid h-9 w-9 place-items-center rounded-lg bg-primary font-mono text-sm font-bold text-primary-foreground">
              {isNotStaff ? <ShieldAlert className="h-4 w-4" /> : "G"}
            </div>
            <div>
              <h1 className="text-base font-semibold tracking-tight">
                {isNotStaff ? "Access Restricted" : "Sign in to Gizlet Console"}
              </h1>
              <p className="font-mono text-[11px] text-muted-foreground">dashboard.gizlet.io</p>
            </div>
          </div>

          {isNotStaff ? (
            <>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Signed in as <strong className="text-foreground">{user?.email ?? user?.name ?? "your account"}</strong>,
                which does not hold a Gizlet staff role (<code>admin</code>, <code>curator</code>, or <code>editor</code>).
                Ask an administrator to grant access via the Users console or <code>pnpm role</code>.
              </p>
              <div className="flex items-center justify-between gap-2 pt-1">
                <a
                  href="https://gizlet.io"
                  className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                >
                  Return to gizlet.io <ExternalLink className="h-3 w-3" />
                </a>
                <Button variant="outline" onClick={signOut}>
                  <LogOut className="h-3.5 w-3.5" />
                  Sign out
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Gizlet Console uses your existing <code>gizlet.io</code> cross-subdomain session. Sign in on{" "}
                <code>gizlet.io</code> and you will be returned straight here.
              </p>
              <div className="flex items-center justify-between gap-2 pt-1">
                <Button variant="ghost" onClick={onRetry}>
                  Recheck session
                </Button>
                <a
                  href={loginUrl}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground shadow-xs hover:opacity-90"
                >
                  Continue to gizlet.io Sign In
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
