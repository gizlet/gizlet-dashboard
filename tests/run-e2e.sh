#!/usr/bin/env bash
# Run Playwright Chromium E2E tests against local wrangler dev + PGlite + fixture server.
set -euo pipefail
cd "$(dirname "$0")/.."

STATE=$(mktemp -d "${TMPDIR:-/tmp}/gizlet-dashboard-e2e.XXXXXX")
ADMIN_TOKEN="e2e-admin-$(date +%s)-$$"
BETTER_AUTH_SECRET="e2e-secret-$(openssl rand -hex 16)"

source scripts/local-env.sh
start_local_services
init_local_d1 "$STATE/wrangler"

if [[ ! -f dist/client/index.html ]]; then
  pnpm build
fi

DEV_PORT="${DEV_PORT:-$(pick_free_port)}"
DASHBOARD_ORIGIN="http://127.0.0.1:$DEV_PORT"

pnpm exec wrangler dev --port "$DEV_PORT" --inspector-port 0 --ip 127.0.0.1 --local-upstream "127.0.0.1:$DEV_PORT" --persist-to "$STATE/wrangler" \
  --show-interactive-dev-session=false --log-level info \
  --var DEV_HOST_OVERRIDE:1 \
  --var "DASHBOARD_ORIGIN:$DASHBOARD_ORIGIN" \
  --var "SITE_ORIGIN:$FIXTURE" \
  --var "GITHUB_API:$FIXTURE" \
  --var "ADMIN_TOKEN:$ADMIN_TOKEN" \
  --var "BOOTSTRAP_ADMINS:id:e2e_boot_admin" \
  --var "CF_ACCOUNT_ID:fixture-acc" \
  --var "CF_ANALYTICS_TOKEN:fixture-token" \
  --var "CF_ANALYTICS_API:$FIXTURE" \
  --var "BETTER_AUTH_SECRET:$BETTER_AUTH_SECRET" \
  >"$STATE/dev.log" 2>&1 &
worker_job=$!
LOCAL_JOBS+=("$worker_job")
API=$(worker_address "$worker_job")

status=0
DASHBOARD_E2E_URL="$API" pnpm exec playwright test "$@" || status=$?
if [[ $status -ne 0 ]]; then
  echo "--- wrangler dev log (tail) ---"
  tail -100 "$STATE/dev.log"
fi
exit $status
