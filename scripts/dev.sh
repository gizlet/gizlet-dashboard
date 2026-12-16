#!/usr/bin/env bash
# Local full-stack development server:
#   - Mock gizlet.io catalog + GitHub API (tests/fixtures/server.mjs)
#   - Local PGlite + D1 (gizlet, gizlet-dashboard, gizlet-status)
#   - Wrangler Worker on http://127.0.0.1:8788 (with DEV_HOST_OVERRIDE=1)
#   - Vite HMR dev server on http://127.0.0.1:5173 (proxying /api and /blog-frame to :8788)
set -euo pipefail
cd "$(dirname "$0")/.."

STATE=$(mktemp -d "${TMPDIR:-/tmp}/gizlet-dashboard-dev.XXXXXX")
WORKER_PORT="${WORKER_PORT:-8788}"
VITE_PORT="${VITE_PORT:-5173}"
ADMIN_TOKEN="${ADMIN_TOKEN:-dev-admin-token}"
BOOTSTRAP_ADMINS="${BOOTSTRAP_ADMINS:-id:usr_dev_admin}"
BETTER_AUTH_SECRET="${BETTER_AUTH_SECRET:-dev-secret-0123456789abcdef0123456789abcdef}"

source scripts/local-env.sh
start_local_services
init_local_d1 "$STATE/wrangler"

if [[ ! -f dist/client/index.html ]]; then
  pnpm build
fi

pnpm exec wrangler dev --port "$WORKER_PORT" --inspector-port 0 --ip 127.0.0.1 --local-upstream "127.0.0.1:$VITE_PORT" --persist-to "$STATE/wrangler" \
  --show-interactive-dev-session=false --log-level info \
  --var DEV_HOST_OVERRIDE:1 \
  --var "DASHBOARD_ORIGIN:http://127.0.0.1:$VITE_PORT" \
  --var "SITE_ORIGIN:$FIXTURE" \
  --var "GITHUB_API:$FIXTURE" \
  --var "ADMIN_TOKEN:$ADMIN_TOKEN" \
  --var "BOOTSTRAP_ADMINS:$BOOTSTRAP_ADMINS" \
  --var "BETTER_AUTH_SECRET:$BETTER_AUTH_SECRET" \
  >"$STATE/dev.log" 2>&1 &
worker_job=$!
LOCAL_JOBS+=("$worker_job")
API=$(worker_address "$worker_job")

# Seed sample data + a local admin user
curl -fsS -X POST "$API/api/v1/dev/seed" >/dev/null
USER_JSON=$(curl -fsS -X POST "$API/api/v1/dev/user" -H "content-type: application/json" \
  -d '{"id":"usr_dev_admin","name":"Local Admin","email":"admin@gizlet.test","handle":"admin","roles":["admin"]}')

echo "Worker ready: $API"
echo "Admin token:  $ADMIN_TOKEN"
echo "Dev user:     $USER_JSON"
echo "Starting Vite on http://127.0.0.1:$VITE_PORT ..."

pnpm exec vite --host 127.0.0.1 --port "$VITE_PORT"
