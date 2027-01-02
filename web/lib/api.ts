export class ApiError extends Error {
  status: number;
  code: string;
  extra?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export async function apiFetch<T>(
  path: string,
  options: { method?: string; body?: unknown } = {},
): Promise<T> {
  const method = options.method ?? (options.body !== undefined ? "POST" : "GET");
  const isMutating = !["GET", "HEAD"].includes(method.toUpperCase());
  const headers: Record<string, string> = {};
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  } else if (isMutating) {
    headers["content-type"] = "application/json";
    body = "{}";
  }

  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers,
    body: isMutating ? body : undefined,
  });

  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const errObj = (data?.error && typeof data.error === "object" ? data.error : {}) as Record<string, unknown>;
    throw new ApiError(
      res.status,
      typeof errObj.code === "string" ? errObj.code : "request_failed",
      typeof errObj.message === "string" ? errObj.message : `HTTP ${res.status}`,
      errObj,
    );
  }
  return data as T;
}

export async function apiUploadImage(file: File): Promise<{ name: string; path: string; type: string }> {
  const res = await fetch("/api/v1/blog/images", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": file.type || "image/png" },
    body: await file.arrayBuffer(),
  });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const errObj = (data?.error && typeof data.error === "object" ? data.error : {}) as Record<string, unknown>;
    throw new ApiError(
      res.status,
      typeof errObj.code === "string" ? errObj.code : "upload_failed",
      typeof errObj.message === "string" ? errObj.message : `HTTP ${res.status}`,
      errObj,
    );
  }
  return data as { name: string; path: string; type: string };
}

export interface BlogPostAsset {
  name: string;
  path: string;
  size_bytes: number;
  content_type: string;
  sha256: string;
  created_at: string;
}

export interface BlogPostAssetList {
  post_id: number;
  used_bytes: number;
  limit_bytes: number;
  remaining_bytes: number;
  active_count: number;
  max_active_count: number;
  assets: BlogPostAsset[];
}

export async function apiUploadPostAsset(
  postId: number,
  name: string,
  file: File,
): Promise<{ asset: BlogPostAsset; used_bytes: number; limit_bytes: number; remaining_bytes: number }> {
  const res = await fetch(`/api/v1/blog/posts/${postId}/assets/${encodeURIComponent(name)}`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/octet-stream" },
    body: await file.arrayBuffer(),
  });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const errObj = (data?.error && typeof data.error === "object" ? data.error : {}) as Record<string, unknown>;
    throw new ApiError(
      res.status,
      typeof errObj.code === "string" ? errObj.code : "upload_failed",
      typeof errObj.message === "string" ? errObj.message : `HTTP ${res.status}`,
      errObj,
    );
  }
  return data as { asset: BlogPostAsset; used_bytes: number; limit_bytes: number; remaining_bytes: number };
}

export async function apiDeletePostAsset(
  postId: number,
  name: string,
): Promise<{ deleted: string; freed_bytes: number; used_bytes: number; limit_bytes: number; remaining_bytes: number }> {
  return apiFetch(`/api/v1/blog/posts/${postId}/assets/${encodeURIComponent(name)}`, { method: "DELETE" });
}

export type Role = "admin" | "editor" | "curator";

export interface SessionInfo {
  actor_type: "session" | "api_key" | "admin_token";
  user: {
    id: string;
    name: string;
    email: string;
    emailVerified?: boolean;
    image: string | null;
    handle: string | null;
    githubLogin: string | null;
  } | null;
  roles: Role[];
  is_bootstrap_admin: boolean;
  site_origin: string;
  dashboard_origin: string;
  abilities: {
    overview: boolean;
    gizlets: boolean;
    featured: boolean;
    releases_read: boolean;
    releases_write: boolean;
    quality: boolean;
    blog: boolean;
    moderation: boolean;
    dmca_reverse: boolean;
    handhelds: boolean;
    platforms_read: boolean;
    platforms_write: boolean;
    links: boolean;
    users: boolean;
    manage_admins: boolean;
    fame: boolean;
    analytics: boolean;
    ops_health: boolean;
    audit_all: boolean;
  };
}
