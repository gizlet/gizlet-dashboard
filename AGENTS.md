# Gizlet Dashboard Agent Guide

`gizlet/gizlet-dashboard` is the standalone staff dashboard Worker (`https://dashboard.gizlet.io`).

## Invariants

- **Single migration owner**: `migrations/pg/` belongs exclusively to the isolated `dashboard` schema in Neon Postgres (`dashboard.audit_logs`, `dashboard.operator_notes`, `dashboard._migrations`). Never run migrations against `public` schema or `STATUS_DB` (`gizlet-status`) from this repo.
- **No mirror / no workers.dev**: `wrangler.jsonc` keeps `workers_dev: false`, `preview_urls: false`, and binds only `dashboard.gizlet.io`.
- **Authentication & RBAC**:
  - Browser SSO verifies Better Auth sessions on `HYPERDRIVE` (read-only verification; no signup/OAuth endpoints).
  - Personal API keys (`Authorization: Bearer gzk_...`) must carry the `account` scope; `gizlet-publish` sessions are rejected.
  - Operator `ADMIN_TOKEN` uses SHA-256 + `crypto.subtle.timingSafeEqual`. Only `BOOTSTRAP_ADMINS` (`id:<userId>` or verified `email:<address>` in `wrangler.jsonc` / deploy var) and `ADMIN_TOKEN` may grant or revoke database `admin` roles; `BOOTSTRAP_ADMINS` members are config-locked (`409 protected_bootstrap_admin`) and cannot be modified via API or CLI.
  - Roles (`admin`, `editor`, `curator`) overlay `BOOTSTRAP_ADMINS` onto live Postgres `"staffRole"` queries with `FOR SHARE` on every request so revocations take effect immediately.
- **CSRF & Headers**:
  - Cookie-authenticated mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) require `Origin === env.DASHBOARD_ORIGIN` (rejecting `Origin: null` and missing/mismatched origins with `403 invalid_origin`) and `application/json` (except `POST /api/v1/blog/images` which requires `image/*`, and raw binary `PUT /api/v1/blog/posts/:id/assets/:name`).
  - Never emit `Access-Control-Allow-Origin: *`. All API and HTML responses carry `X-Robots-Tag: noindex, nofollow`, `X-Frame-Options: DENY` (except `/blog-frame/preview` which uses `frame-ancestors`), and `Cache-Control: no-store`.
- **Sandboxed Preview Frame**: `/blog-frame/preview` must enforce CSP `sandbox` without `allow-same-origin` and `frame-ancestors` restricted to `DASHBOARD_ORIGIN`.
- **Audit Logging**: Every mutating endpoint records an immutable row in `dashboard.audit_logs`.
- **Secrets**: Encrypted with SOPS in `secrets/*.enc.yaml` using the `gizlet` org age key. Never commit or log decrypted values.
