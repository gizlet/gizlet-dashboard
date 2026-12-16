export interface MirrorJob {
  repo: string;
  tag: string;
  revision: number;
}

export interface Waiter {
  waitUntil(promise: Promise<unknown>): void;
}

export interface Env {
  /** Shared gizlet business D1 (R/W, migrations owned by gizlet/gizlet). */
  DB: D1Database;
  /** Dedicated dashboard audit & notes D1 (migrations/d1 owned by this repo). */
  DASHBOARD_DB: D1Database;
  /** Shared status probes D1 (read-only). */
  STATUS_DB: D1Database;
  /** Shared Neon Postgres via Hyperdrive (users, sessions, staffRole, personal_api_key, cloud_*). */
  HYPERDRIVE: Hyperdrive;
  /** Shared R2 gizlet-assets (blog images, release manifests, blocked/deleted cleanup). */
  BUCKET: R2Bucket;
  /** Shared R2 gizlet-cloud (read-only stats). */
  CLOUD: R2Bucket;
  /** Cloudflare Images for blog image WebP transcoding. */
  IMAGES: ImagesBinding;
  /** Shared gizlet-mirror Queue (producer only). */
  MIRROR: Queue<MirrorJob>;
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
  /** "1" enables local dev/test bootstrap helpers; production always "0". */
  DEV_HOST_OVERRIDE?: string;
}
