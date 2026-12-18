# Gizlet Dashboard

Standalone staff management console for Gizlet (`https://dashboard.gizlet.io`), deployed as a Cloudflare Worker serving a Hono API and a React 19 / Tailwind CSS v4 / shadcn/ui SPA.

## Architecture

- **Worker (`worker/`)**: Hono API under `/api/v1/*` and sandboxed blog preview frame at `/blog-frame/preview`.
- **Frontend (`web/`)**: Vite + React 19 + React Router + Tailwind CSS v4 + shadcn/ui (New York / Zinc).
- **Bindings**: Direct same-account bindings to shared Neon Postgres via Hyperdrive (`public` schema shared with `gizlet/gizlet`, plus isolated `dashboard` schema owned by this repository's `migrations/pg/`), read-only status probes D1 (`gizlet-status`), R2 (`gizlet-assets`, `gizlet-cloud`), Cloudflare Images, and `gizlet-mirror` Queue (producer only).
- **Direct Cloudflare edge**: Bound only to `dashboard.gizlet.io` with `workers_dev: false` and `preview_urls: false`; never deployed on `.cc` mirrors.

## Local Development

```bash
pnpm install
pnpm dev              # Local Wrangler + PGlite + fixture data
pnpm typecheck
pnpm test:unit
pnpm test:hurl
pnpm test:e2e
```

## Managing Roles

Configure permanent super-admins via `vars.BOOTSTRAP_ADMINS` in `wrangler.jsonc` (comma-separated `id:<userId>` or verified `email:<address>`, optionally overridden via the `BOOTSTRAP_ADMINS` GitHub repository variable on deploy). Bootstrap admins can grant and revoke database `admin`, `editor`, and `curator` roles from `/users`, while `pnpm role` remains available for CLI automation:

```bash
pnpm role <user-id> admin|editor|curator [revoke]
```
