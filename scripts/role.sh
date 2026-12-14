#!/usr/bin/env bash
# Grant or revoke a staff role on dashboard.gizlet.io using the operator ADMIN_TOKEN.
#
#   pnpm role <user-id> admin
#   pnpm role <user-id> editor
#   pnpm role <user-id> curator revoke
#
# Against production, ADMIN_TOKEN is decrypted on the fly from secrets/worker.enc.yaml.
# Override DASHBOARD_ORIGIN (or GIZLET_ORIGIN) and ADMIN_TOKEN for local dev:
#   DASHBOARD_ORIGIN=http://localhost:8788 ADMIN_TOKEN=dev-admin pnpm role <user-id> admin
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ $# -lt 2 || $# -gt 3 || ! $2 =~ ^(admin|editor|curator)$ || ( $# -eq 3 && $3 != revoke ) ]]; then
  echo "usage: pnpm role <user-id> admin|editor|curator [revoke]" >&2
  exit 2
fi

method=$([[ ${3:-} == revoke ]] && echo DELETE || echo PUT)
origin=${DASHBOARD_ORIGIN:-${GIZLET_ORIGIN:-https://dashboard.gizlet.io}}
token=${ADMIN_TOKEN:-$(scripts/sops.sh decrypt --extract '["ADMIN_TOKEN"]' secrets/worker.enc.yaml)}
user=$(node -p 'encodeURIComponent(process.argv[1])' "$1")

curl -fsS -X "$method" "${origin%/}/api/v1/admin/users/$user/roles/$2" \
  -H @<(printf 'authorization: Bearer %s\n' "$token")
echo
