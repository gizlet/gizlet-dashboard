# Gizlet Dashboard Agent Guide

`gizlet/gizlet-dashboard` is the standalone staff dashboard Worker (`https://dashboard.gizlet.io`).

## Invariants

- **Single migration owner**: `migrations/d1/` belongs exclusively to `DASHBOARD_DB` (`gizlet-dashboard`). Never run migrations against `DB` (`gizlet`) or Neon Postgres from this repo.
- **No mirror / no workers.dev**: `wrangler.jsonc` keeps `workers_dev: false`, `preview_urls: false`, and binds only `dashboard.gizlet.io`.
- **Authentication & RBAC**:
  - Browser SSO verifies Better Auth sessions on `HYPERDRIVE` (read-only verification; no signup/OAuth endpoints).
  - Personal API keys (`Authorization: Bearer gzk_...`) must carry the `account` scope; `gizlet-publish` sessions are rejected.
  - Operator `ADMIN_TOKEN` uses SHA-256 + `crypto.subtle.timingSafeEqual` and is the only credential allowed to grant or revoke the `admin` role.
  - Roles (`admin`, `editor`, `curator`) are queried live from Postgres `"staffRole"` with `FOR SHARE` on every request so revocations take effect immediately.
- **CSRF & Headers**:
  - Cookie-authenticated mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) require `Origin === env.DASHBOARD_ORIGIN` (rejecting `Origin: null` and missing/mismatched origins with `403 invalid_origin`) and `application/json` (except `POST /api/v1/blog/images` which requires `image/*`).
  - Never emit `Access-Control-Allow-Origin: *`. All API and HTML responses carry `X-Robots-Tag: noindex, nofollow`, `X-Frame-Options: DENY` (except `/blog-frame/preview` which uses `frame-ancestors`), and `Cache-Control: no-store`.
- **Sandboxed Preview Frame**: `/blog-frame/preview` must enforce CSP `sandbox` without `allow-same-origin` and `frame-ancestors` restricted to `DASHBOARD_ORIGIN`.
- **Audit Logging**: Every mutating endpoint records an immutable row in `DASHBOARD_DB.audit_logs`.
- **Secrets**: Encrypted with SOPS in `secrets/*.enc.yaml` using the `gizlet` org age key. Never commit or log decrypted values.
