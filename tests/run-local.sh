#!/usr/bin/env bash
# Run the Hurl API & security integration suite against local wrangler dev + PGlite + fixture server.
#   pnpm test:hurl          # all tests/hurl/*.hurl files
#   pnpm test:hurl 01-auth  # matching files only
set -euo pipefail
cd "$(dirname "$0")/.."

STATE=$(mktemp -d "${TMPDIR:-/tmp}/gizlet-dashboard-test.XXXXXX")
ADMIN_TOKEN="test-admin-$(date +%s)-$$"
BETTER_AUTH_SECRET="test-secret-$(openssl rand -hex 16)"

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
  --var "BOOTSTRAP_ADMINS:id:usr_boot_id,id:usr_boot_pub,email:boot-email@gizlet.test,email:unverified-boot@gizlet.test" \
  --var "CF_ACCOUNT_ID:fixture-acc" \
  --var "CF_ANALYTICS_TOKEN:fixture-token" \
  --var "CF_ANALYTICS_API:$FIXTURE" \
  --var "BETTER_AUTH_SECRET:$BETTER_AUTH_SECRET" \
  >"$STATE/dev.log" 2>&1 &
worker_job=$!
LOCAL_JOBS+=("$worker_job")
API=$(worker_address "$worker_job")

pattern=${1:-}
status=0
shopt -s nullglob
files=(tests/hurl/*${pattern}*.hurl)
if [[ ${#files[@]} -eq 0 ]]; then
  echo "No hurl files matched pattern '$pattern'" >&2
  exit 1
fi

hurl --test --jobs 1 --file-root tests \
  --variable "base=$API" \
  --variable "origin=$DASHBOARD_ORIGIN" \
  --variable "fixture=$FIXTURE" \
  --variable "admin_token=$ADMIN_TOKEN" \
  --variable "run=$(date +%s)" \
  "${files[@]}" || status=$?

if [[ $status -ne 0 ]]; then
  echo "--- wrangler dev log (tail) ---"
  tail -100 "$STATE/dev.log"
fi
exit $status
