# Gizlet Dashboard

Standalone staff management console for Gizlet (`https://dashboard.gizlet.io`), deployed as a Cloudflare Worker serving a Hono API and a React 19 / Tailwind CSS v4 / shadcn/ui SPA.

## Architecture

- **Worker (`worker/`)**: Hono API under `/api/v1/*` and sandboxed blog preview frame at `/blog-frame/preview`.
- **Frontend (`web/`)**: Vite + React 19 + React Router + Tailwind CSS v4 + shadcn/ui (New York / Zinc).
- **Bindings**: Direct same-account bindings to shared Neon Postgres via Hyperdrive (`public` schema shared with `gizlet/gizlet`, plus isolated `dashboard` schema owned by this repository's `migrations/pg/`), read-only status probes D1 (`gizlet-status`), R2 (`gizlet-assets`, `gizlet-cloud`), Cloudflare Images, `gizlet-mirror` Queue (producer only), and the dedicated `gizlet-quality` Queue (producer only).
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

## Quality queue

The `/quality` workspace is staff-only and reads the shared `public.gizlet_review_jobs`, `gizlet_reviews`, `gizlet_review_appeals`, and `quality_scores` records. Release rows expose package-level controls for one `.gzl` file at a time. A formal score and a dry run are separate jobs, and both are sent to the `QUALITY` producer with `{ id }` after the database enqueue function accepts the current package revision and digest.

The queue view supports server-side search and status, source, and Judger filters. It refreshes active jobs, shows attempts, stages, failures, scores, and cost, and provides a retry action only for failed jobs. Statistics use ready package identities and effective formal scores from `quality_scores`. Dry-run neurons are included in the displayed cost estimate and are never used for distribution or ranking. Ranking preview selects the current `latest_tag` package with the web default priority of ARM64 GNU Lite, then file name. Appeals are resolved one at a time through `quality_resolve`, with immutable dashboard audit records. There are no bulk actions, rollback controls, score gates, publisher triggers, or automatic re-scoring when a Judger version changes.

The API operations are authenticated through the existing `withStaff` guard. Curators can read queue, history, statistics, ranking preview, package identities, and appeals. Admins can enqueue a selected package, retry a failed job, and resolve an appeal. Mutations require the existing CSRF origin and JSON checks and append an audit event.
