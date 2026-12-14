import type { Env } from "../env.ts";

export const LOCALES = ["en", "zh-CN", "zh-TW", "ja"] as const;
export type Locale = (typeof LOCALES)[number];
export const isLocale = (v: unknown): v is Locale => typeof v === "string" && (LOCALES as readonly string[]).includes(v);

export const CATEGORIES = ["news", "users", "developers", "agents"] as const;
export type Category = (typeof CATEGORIES)[number];
export const isCategory = (v: unknown): v is Category => typeof v === "string" && (CATEGORIES as readonly string[]).includes(v);

export const FORMATS = ["markdown", "html"] as const;
export type Format = (typeof FORMATS)[number];
export const isFormat = (v: unknown): v is Format => typeof v === "string" && (FORMATS as readonly string[]).includes(v);

export const BLOG_PAGES = ["map"] as const;
export const RESERVED_SLUGS: readonly string[] = [...CATEGORIES, ...BLOG_PAGES];

export const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const POST_LIMITS = { slug: 80, title: 200, summary: 500, body: 200_000 } as const;
export const FEATURED_MAX = 12;

export type Copy = { title: string; summary: string; body: string };
export type Translations = Partial<Record<Locale, Copy>>;

export interface PostRow {
  id: number;
  slug: string;
  title: string;
  summary: string;
  body: string;
  source_locale: Locale;
  translations?: Translations;
  translation_key: string;
  category: string;
  tags: string;
  format: Format;
  published_source_locale: Locale | null;
  published_translation_key: string | null;
  published_category: string | null;
  published_tags: string | null;
  published_format: Format;
  revision: number;
  published_slug: string | null;
  published_title: string | null;
  published_summary: string | null;
  published_body: string | null;
  published_at: number | null;
  revised_at: number | null;
  created_by: string;
  updated_by: string;
  published_by: string | null;
  created_at: number;
  updated_at: number;
}

export type PostState = "draft" | "published" | "changed";

export function postState(p: PostRow): PostState {
  if (p.published_slug === null) return "draft";
  const same =
    p.slug === p.published_slug &&
    p.title === p.published_title &&
    p.summary === p.published_summary &&
    p.body === p.published_body;
  return same &&
    p.source_locale === p.published_source_locale &&
    p.translation_key === p.published_translation_key &&
    p.category === p.published_category &&
    p.tags === p.published_tags &&
    p.format === p.published_format
    ? "published"
    : "changed";
}

export interface PostInput extends Copy {
  slug: string;
  source_locale?: Locale;
  translations?: Translations;
  category?: Category;
  tags?: string[];
  format?: Format;
}

export type PostProblem = { code: "bad_slug" | "no_title" | "too_long" | "bad_value"; field: string };

const text = (v: unknown) => (typeof v === "string" ? v : "");
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function parseCopy(fields: Record<string, unknown>, prefix = ""): Copy | PostProblem {
  const copy = {
    title: text(fields.title).trim(),
    summary: text(fields.summary).trim(),
    body: text(fields.body).replace(/\r\n?/g, "\n"),
  };
  for (const field of ["title", "summary", "body"] as const) {
    if (fields[field] !== undefined && typeof fields[field] !== "string") return { code: "bad_value", field: prefix + field };
    if (copy[field].length > POST_LIMITS[field]) return { code: "too_long", field: prefix + field };
  }
  if (!copy.title) return { code: "no_title", field: prefix + "title" };
  return copy;
}

export function parsePostInput(b: unknown): PostInput | PostProblem {
  const o = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
  const slug = text(o.slug).trim().toLowerCase();
  if (slug.length > POST_LIMITS.slug) return { code: "too_long", field: "slug" };
  if (!SLUG.test(slug) || RESERVED_SLUGS.includes(slug)) return { code: "bad_slug", field: "slug" };
  const original = parseCopy(o);
  if ("code" in original) return original;
  const input: PostInput = { slug, ...original };
  if (o.source_locale !== undefined || o.translations !== undefined) {
    if (!isLocale(o.source_locale)) return { code: "bad_value", field: "source_locale" };
    const versions = o.translations === undefined ? {} : o.translations;
    if (!record(versions) || Object.keys(versions).some((k) => !isLocale(k) || k === o.source_locale)) {
      return { code: "bad_value", field: "translations" };
    }
    input.source_locale = o.source_locale;
    input.translations = {};
    for (const locale of LOCALES) {
      const fields = versions[locale];
      if (fields === undefined) continue;
      if (!record(fields)) return { code: "bad_value", field: "translations" };
      const copy = parseCopy(fields, `translations.${locale}.`);
      if ("code" in copy) return copy;
      input.translations[locale] = copy;
    }
  }
  if (o.category !== undefined) {
    if (!isCategory(o.category)) return { code: "bad_value", field: "category" };
    input.category = o.category;
  }
  if (o.format !== undefined) {
    if (!isFormat(o.format)) return { code: "bad_value", field: "format" };
    input.format = o.format;
  }
  if (o.tags !== undefined) {
    if (!Array.isArray(o.tags) || o.tags.some((t) => typeof t !== "string" || /[,，\n\r]/u.test(t))) {
      return { code: "bad_value", field: "tags" };
    }
    input.tags = [...new Set<string>(o.tags.map((t: string) => t.trim().normalize()).filter(Boolean))];
    if (input.tags.length > 32 || input.tags.some((t) => t.length > 80)) return { code: "too_long", field: "tags" };
  }
  return input;
}

export const isPostProblem = (v: PostInput | PostProblem): v is PostProblem => "code" in v;

export type PostWrite = { post: PostRow } | { problem: "not_found" | "stale" | "slug_taken" };

const SLUG_FREE = "NOT EXISTS (SELECT 1 FROM blog_posts o WHERE o.id != ?7 AND (o.slug = ?1 OR o.published_slug = ?1))";

async function whyNot(env: Pick<Env, "DB">, id: number, revision: number): Promise<PostWrite> {
  const p = await env.DB.prepare("SELECT revision FROM blog_posts WHERE id = ?").bind(id).first<{ revision: number }>();
  return { problem: !p ? "not_found" : p.revision !== revision ? "stale" : "slug_taken" };
}

async function translationKey(versions?: Translations) {
  if (!versions) return null;
  if (!Object.keys(versions).length) return "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(versions)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function draftTranslations(env: Pick<Env, "DB">, field: "id" | "slug", value: number | string) {
  return env.DB.prepare(
    `SELECT t.locale, t.title, t.summary, t.body FROM blog_posts p
     JOIN blog_translations t ON t.post_id = p.id AND t.translation_key = p.translation_key WHERE p.${field} = ?`,
  ).bind(value);
}

async function withTranslations(
  env: Pick<Env, "DB">,
  statement: D1PreparedStatement,
  select: D1PreparedStatement,
  inserts: D1PreparedStatement[] = [],
): Promise<PostRow | null> {
  const results = await env.DB.batch([statement, ...inserts, select]);
  const row = results[0]!.results[0] as unknown as PostRow | undefined;
  if (!row) return null;
  const copies = results.at(-1)!.results as (Copy & { locale: Locale })[];
  row.translations = Object.fromEntries(copies.map(({ locale, ...copy }) => [locale, copy]));
  return row;
}

function translationInserts(env: Pick<Env, "DB">, input: PostInput, key: string | null) {
  return Object.entries(input.translations ?? {}).map(([locale, copy]) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO blog_translations (post_id, translation_key, locale, title, summary, body)
       SELECT id, translation_key, ?, ?, ?, ? FROM blog_posts WHERE slug = ? AND translation_key = ?`,
    ).bind(locale, copy.title, copy.summary, copy.body, input.slug, key),
  );
}

export async function createPost(env: Pick<Env, "DB">, input: PostInput & { category: Category }, userId: string): Promise<PostWrite> {
  const now = Date.now();
  const key = await translationKey(input.translations);
  const statement = env.DB.prepare(
    `INSERT INTO blog_posts (slug, title, summary, body, created_by, updated_by, created_at, updated_at, source_locale, category, tags, translation_key, format)
     SELECT ?1, ?2, ?3, ?4, ?5, ?5, ?6, ?6, ?8, ?9, ?10, ?11, ?12 WHERE ${SLUG_FREE} RETURNING *`,
  ).bind(
    input.slug,
    input.title,
    input.summary,
    input.body,
    userId,
    now,
    0,
    input.source_locale ?? "en",
    input.category,
    JSON.stringify(input.tags ?? []),
    key ?? "",
    input.format ?? "markdown",
  );
  const post = await withTranslations(env, statement, draftTranslations(env, "slug", input.slug), translationInserts(env, input, key));
  return post ? { post } : { problem: "slug_taken" };
}

export async function updatePost(env: Pick<Env, "DB">, id: number, revision: number, input: PostInput, userId: string): Promise<PostWrite> {
  const key = await translationKey(input.translations);
  const statement = env.DB.prepare(
    `UPDATE blog_posts SET slug = ?1, title = ?2, summary = ?3, body = ?4, updated_by = ?5, updated_at = ?6, revision = revision + 1,
       source_locale = coalesce(?9, source_locale), category = coalesce(?10, category), tags = coalesce(?11, tags), translation_key = coalesce(?12, translation_key),
       format = coalesce(?13, format)
     WHERE id = ?7 AND revision = ?8 AND ${SLUG_FREE} RETURNING *`,
  ).bind(
    input.slug,
    input.title,
    input.summary,
    input.body,
    userId,
    Date.now(),
    id,
    revision,
    input.source_locale ?? null,
    input.category ?? null,
    input.tags ? JSON.stringify(input.tags) : null,
    key,
    input.format ?? null,
  );
  const post = await withTranslations(env, statement, draftTranslations(env, "id", id), translationInserts(env, input, key));
  return post ? { post } : whyNot(env, id, revision);
}

export async function publishPost(env: Pick<Env, "DB">, id: number, revision: number, userId: string): Promise<PostWrite> {
  const now = Date.now();
  const statement = env.DB.prepare(
    `UPDATE blog_posts SET published_slug = slug, published_title = title, published_summary = summary, published_body = body,
       published_source_locale = source_locale, published_category = category, published_tags = tags, published_translation_key = translation_key,
       published_format = format, published_at = coalesce(published_at, ?1), revised_at = ?1, published_by = ?2
     WHERE id = ?3 AND revision = ?4 RETURNING *`,
  ).bind(now, userId, id, revision);
  const post = await withTranslations(env, statement, draftTranslations(env, "id", id));
  return post ? { post } : whyNot(env, id, revision);
}

export async function withdrawPost(env: Pick<Env, "DB">, id: number): Promise<PostRow | null> {
  const statement = env.DB.prepare(
    `UPDATE blog_posts SET published_slug = NULL, published_title = NULL, published_summary = NULL, published_body = NULL, revised_at = NULL,
       published_source_locale = NULL, published_category = NULL, published_tags = NULL, published_translation_key = NULL
     WHERE id = ? RETURNING *`,
  ).bind(id);
  return withTranslations(env, statement, draftTranslations(env, "id", id));
}

export async function deletePost(env: Pick<Env, "DB">, id: number): Promise<boolean> {
  const res = await env.DB.prepare("DELETE FROM blog_posts WHERE id = ?").bind(id).run();
  return res.meta.changes > 0;
}

export async function getPost(env: Pick<Env, "DB">, id: number): Promise<PostRow | null> {
  return withTranslations(env, env.DB.prepare("SELECT * FROM blog_posts WHERE id = ?").bind(id), draftTranslations(env, "id", id));
}

export async function listPosts(env: Pick<Env, "DB">): Promise<(PostRow & { locales: Locale[] })[]> {
  const [{ results: posts = [] } = {}, { results: trans = [] } = {}] = await env.DB.batch<PostRow | { post_id: number; locale: Locale }>([
    env.DB.prepare("SELECT * FROM blog_posts ORDER BY updated_at DESC"),
    env.DB.prepare(
      `SELECT t.post_id, t.locale FROM blog_posts p JOIN blog_translations t ON t.post_id = p.id AND t.translation_key = p.translation_key`,
    ),
  ]);
  const byPost = new Map<number, Set<Locale>>();
  for (const row of trans as { post_id: number; locale: Locale }[]) {
    const set = byPost.get(row.post_id) ?? new Set<Locale>();
    set.add(row.locale);
    byPost.set(row.post_id, set);
  }
  return (posts as PostRow[]).map((p) => {
    const set = byPost.get(p.id) ?? new Set<Locale>();
    set.add(p.source_locale);
    return { ...p, locales: LOCALES.filter((l) => set.has(l)) };
  });
}

export async function publishedBySlugs(env: Pick<Env, "DB">, locale: Locale, slugs: readonly string[]) {
  if (!slugs.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT published_slug AS slug, coalesce(t.title, published_title) AS title,
       coalesce(t.locale, published_source_locale) AS locale, published_category AS category
     FROM blog_posts p LEFT JOIN blog_translations t
       ON t.post_id = p.id AND t.translation_key = p.published_translation_key AND t.locale = ?
     WHERE published_slug IS NOT NULL AND published_slug IN (SELECT value FROM json_each(?))`,
  )
    .bind(locale, JSON.stringify(slugs))
    .all<{ slug: string; title: string; locale: Locale; category: Category }>();
  return results;
}

export async function featuredIds(env: Pick<Env, "DB">): Promise<number[]> {
  const { results } = await env.DB.prepare("SELECT post_id FROM blog_featured ORDER BY position, post_id").all<{ post_id: number }>();
  return results.map((r) => r.post_id);
}

export async function setFeatured(env: Pick<Env, "DB">, ids: readonly number[]): Promise<number[]> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM blog_featured"),
    env.DB.prepare(
      "INSERT INTO blog_featured (post_id, position) SELECT value, key FROM json_each(?) WHERE value IN (SELECT id FROM blog_posts)",
    ).bind(JSON.stringify(ids)),
  ]);
  return featuredIds(env);
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export function postJson(env: Pick<Env, "SITE_ORIGIN">, p: PostRow & { locales?: Locale[] }, withBody = true) {
  let tags: string[] = [];
  try {
    tags = JSON.parse(p.tags) as string[];
  } catch {}
  return {
    id: p.id,
    slug: p.slug,
    title: p.title,
    summary: p.summary,
    source_locale: p.source_locale,
    category: p.category,
    tags,
    format: p.format,
    ...(p.locales ? { locales: p.locales } : {}),
    ...(withBody ? { body: p.body, translations: p.translations ?? {} } : {}),
    revision: p.revision,
    state: postState(p),
    url: p.published_slug ? `${env.SITE_ORIGIN}/blog/${p.published_slug}` : null,
    published_slug: p.published_slug,
    published_at: p.published_slug ? iso(p.published_at) : null,
    revised_at: iso(p.revised_at),
    created_at: iso(p.created_at),
    updated_at: iso(p.updated_at),
  };
}
