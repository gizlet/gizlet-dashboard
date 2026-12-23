export interface MirrorJob {
  repo: string;
  tag: string;
  revision: number;
}

export interface Waiter {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  /** Shared status probes D1 (read-only). */
  STATUS_DB: D1Database;
  /** Shared Neon Postgres via Hyperdrive (public business & auth tables + isolated dashboard schema). */
  HYPERDRIVE: Hyperdrive;
  /** Shared R2 gizlet-assets (blog images, release manifests, blocked/deleted cleanup). */
  BUCKET: R2Bucket;
  /** Shared R2 gizlet-cloud (read-only stats). */
  CLOUD: R2Bucket;
  /** Cloudflare Images for blog image WebP transcoding. */
  IMAGES: ImagesBinding;
  /** Shared gizlet-mirror Queue (producer only). */
  MIRROR: Queue<MirrorJob>;
  /** Dedicated malware scan Queue (producer only). */
  SCAN?: Queue<{ id: string; repo: string; tag: string; revision: number }>;
  /** Dedicated quality judger Queue (producer only). */
  QUALITY: Queue<{ id: string }>;
  /** Static SPA assets (dist/client). */
  ASSETS: Fetcher;

  DASHBOARD_ORIGIN: string;
  SITE_ORIGIN: string;
  DL_ORIGIN: string;
  GITHUB_API: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  BETTER_AUTH_SECRET: string;
  ADMIN_TOKEN?: string;
  /** Comma-separated bootstrap super-admins (`id:<userId>` or verified `email:<address>`). */
  BOOTSTRAP_ADMINS?: string;
  /** Cloudflare account ID for Workers Analytics Engine SQL API queries. */
  CF_ACCOUNT_ID?: string;
  /** Cloudflare API token with Account Analytics: Read permission. */
  CF_ANALYTICS_TOKEN?: string;
  /** Analytics Engine dataset written by gizlet.io (defaults to `gizlet_http_v1`). */
  ANALYTICS_DATASET?: string;
  /** Local test override for Cloudflare API origin (only honored when DEV_HOST_OVERRIDE === "1"). */
  CF_ANALYTICS_API?: string;
  /** "1" enables local dev/test bootstrap helpers; production always "0". */
  DEV_HOST_OVERRIDE?: string;
  /** "1" rejects non-GET/HEAD requests to /api/* with 503 during maintenance. */
  READ_ONLY_MAINTENANCE?: string;
}
