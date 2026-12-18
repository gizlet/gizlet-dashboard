import type { Env } from "../env.ts";
import {
  fromMs,
  isPgCode,
  pgWrite,
  queryAll,
  queryExec,
  queryOne,
  toMs,
  toMsOrNull,
  withTransaction,
  type PgEnv,
  type PgExecutor,
} from "./pg.ts";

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

interface RawPostRow {
  id: number;
  slug: string;
  title: string;
  summary: string;
  body: string;
  source_locale: Locale;
  translation_key: string;
  category: string;
  tags: string[] | string;
  format: Format;
  published_source_locale: Locale | null;
  published_translation_key: string | null;
  published_category: string | null;
  published_tags: string[] | string | null;
  published_format: Format;
  revision: number;
  published_slug: string | null;
  published_title: string | null;
  published_summary: string | null;
  published_body: string | null;
  published_at: Date | string | number | null;
  revised_at: Date | string | number | null;
  created_by: string;
  updated_by: string;
  published_by: string | null;
  created_at: Date | string | number;
  updated_at: Date | string | number;
}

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
  tags: string[];
  format: Format;
  published_source_locale: Locale | null;
  published_translation_key: string | null;
  published_category: string | null;
  published_tags: string[] | null;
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

function normalizeTags(raw: string[] | string | null | undefined): string[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string");
    } catch {}
  }
  return [];
}

function normalizePostRow(row: RawPostRow): PostRow {
  return {
    ...row,
    tags: normalizeTags(row.tags),
    published_tags: row.published_tags === null ? null : normalizeTags(row.published_tags),
    published_at: toMsOrNull(row.published_at),
    revised_at: toMsOrNull(row.revised_at),
    created_at: toMs(row.created_at),
    updated_at: toMs(row.updated_at),
  };
}

function sameTags(a: string[] | string | null | undefined, b: string[] | string | null | undefined): boolean {
  if (a == null || b == null) return a == null && b == null;
  const xa = normalizeTags(a);
  const xb = normalizeTags(b);
  return xa.length === xb.length && xa.every((v, i) => v === xb[i]);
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
    sameTags(p.tags, p.published_tags) &&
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

const SLUG_FREE = "NOT EXISTS (SELECT 1 FROM blog_posts o WHERE o.id <> $7 AND (o.slug = $1 OR o.published_slug = $1))";

async function whyNot(env: PgEnv, id: number, revision: number): Promise<PostWrite> {
  const p = await queryOne<{ revision: number }>(pgWrite(env), "SELECT revision FROM blog_posts WHERE id = $1", [id]);
  return { problem: !p ? "not_found" : p.revision !== revision ? "stale" : "slug_taken" };
}

async function translationKey(versions?: Translations) {
  if (!versions) return null;
  if (!Object.keys(versions).length) return "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(versions)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function attachDraftTranslations(exec: PgExecutor, raw: RawPostRow): Promise<PostRow> {
  const post = normalizePostRow(raw);
  const copies = await queryAll<Copy & { locale: Locale }>(
    exec,
    `SELECT locale, title, summary, body FROM blog_translations
      WHERE post_id = $1 AND translation_key = $2`,
    [post.id, post.translation_key],
  );
  post.translations = Object.fromEntries(copies.map(({ locale, ...copy }) => [locale, copy]));
  return post;
}

async function insertTranslations(exec: PgExecutor, post: RawPostRow, input: PostInput, key: string | null): Promise<void> {
  if (key === null) return;
  for (const [locale, copy] of Object.entries(input.translations ?? {})) {
    if (!copy) continue;
    await exec.query(
      `INSERT INTO blog_translations (post_id, translation_key, locale, title, summary, body)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (post_id, translation_key, locale) DO NOTHING`,
      [post.id, post.translation_key, locale, copy.title, copy.summary, copy.body],
    );
  }
}

export async function createPost(env: PgEnv, input: PostInput & { category: Category }, userId: string): Promise<PostWrite> {
  const nowDate = fromMs(Date.now());
  const key = await translationKey(input.translations);
  try {
    const post = await withTransaction(env, async (client) => {
      const row = await queryOne<RawPostRow>(
        client,
        `INSERT INTO blog_posts (slug, title, summary, body, created_by, updated_by, created_at, updated_at, source_locale, category, tags, translation_key, format)
         SELECT $1, $2, $3, $4, $5, $5, $6, $6, $8, $9, $10::text[], $11, $12 WHERE ${SLUG_FREE} RETURNING *`,
        [
          input.slug,
          input.title,
          input.summary,
          input.body,
          userId,
          nowDate,
          0,
          input.source_locale ?? "en",
          input.category,
          input.tags ?? [],
          key ?? "",
          input.format ?? "markdown",
        ],
      );
      if (!row) return null;
      await insertTranslations(client, row, input, key);
      return attachDraftTranslations(client, row);
    });
    return post ? { post } : { problem: "slug_taken" };
  } catch (err) {
    if (isPgCode(err, "23505")) return { problem: "slug_taken" };
    throw err;
  }
}

export async function updatePost(env: PgEnv, id: number, revision: number, input: PostInput, userId: string): Promise<PostWrite> {
  const key = await translationKey(input.translations);
  try {
    const post = await withTransaction(env, async (client) => {
      const row = await queryOne<RawPostRow>(
        client,
        `UPDATE blog_posts SET slug = $1, title = $2, summary = $3, body = $4, updated_by = $5, updated_at = $6, revision = revision + 1,
           source_locale = coalesce($9, source_locale), category = coalesce($10, category), tags = coalesce($11::text[], tags), translation_key = coalesce($12, translation_key),
           format = coalesce($13, format)
         WHERE id = $7 AND revision = $8 AND ${SLUG_FREE} RETURNING *`,
        [
          input.slug,
          input.title,
          input.summary,
          input.body,
          userId,
          new Date(),
          id,
          revision,
          input.source_locale ?? null,
          input.category ?? null,
          input.tags ?? null,
          key,
          input.format ?? null,
        ],
      );
      if (!row) return null;
      await insertTranslations(client, row, input, key);
      return attachDraftTranslations(client, row);
    });
    return post ? { post } : whyNot(env, id, revision);
  } catch (err) {
    if (isPgCode(err, "23505")) return { problem: "slug_taken" };
    throw err;
  }
}

export async function publishPost(env: PgEnv, id: number, revision: number, userId: string): Promise<PostWrite> {
  const nowDate = new Date();
  try {
    const post = await withTransaction(env, async (client) => {
      const row = await queryOne<RawPostRow>(
        client,
        `UPDATE blog_posts SET published_slug = slug, published_title = title, published_summary = summary, published_body = body,
           published_source_locale = source_locale, published_category = category, published_tags = tags, published_translation_key = translation_key,
           published_format = format, published_at = coalesce(published_at, $1), revised_at = $1, published_by = $2
         WHERE id = $3 AND revision = $4 RETURNING *`,
        [nowDate, userId, id, revision],
      );
      if (!row) return null;
      return attachDraftTranslations(client, row);
    });
    return post ? { post } : whyNot(env, id, revision);
  } catch (err) {
    if (isPgCode(err, "23505")) return { problem: "slug_taken" };
    throw err;
  }
}

export async function withdrawPost(env: PgEnv, id: number): Promise<PostRow | null> {
  return withTransaction(env, async (client) => {
    const row = await queryOne<RawPostRow>(
      client,
      `UPDATE blog_posts SET published_slug = NULL, published_title = NULL, published_summary = NULL, published_body = NULL, revised_at = NULL,
         published_source_locale = NULL, published_category = NULL, published_tags = NULL, published_translation_key = NULL
       WHERE id = $1 RETURNING *`,
      [id],
    );
    if (!row) return null;
    return attachDraftTranslations(client, row);
  });
}

export async function deletePost(env: PgEnv, id: number): Promise<boolean> {
  return (await queryExec(pgWrite(env), "DELETE FROM blog_posts WHERE id = $1", [id])) > 0;
}

export async function getPost(env: PgEnv, id: number): Promise<PostRow | null> {
  const pool = pgWrite(env);
  const row = await queryOne<RawPostRow>(pool, "SELECT * FROM blog_posts WHERE id = $1", [id]);
  if (!row) return null;
  return attachDraftTranslations(pool, row);
}

export async function listPosts(env: PgEnv): Promise<(PostRow & { locales: Locale[] })[]> {
  const pool = pgWrite(env);
  const [posts, trans] = await Promise.all([
    queryAll<RawPostRow>(pool, "SELECT * FROM blog_posts ORDER BY updated_at DESC"),
    queryAll<{ post_id: number; locale: Locale }>(
      pool,
      "SELECT t.post_id, t.locale FROM blog_posts p JOIN blog_translations t ON t.post_id = p.id AND t.translation_key = p.translation_key",
    ),
  ]);
  const byPost = new Map<number, Set<Locale>>();
  for (const row of trans) {
    const set = byPost.get(row.post_id) ?? new Set<Locale>();
    set.add(row.locale);
    byPost.set(row.post_id, set);
  }
  return posts.map((raw) => {
    const p = normalizePostRow(raw);
    const set = byPost.get(p.id) ?? new Set<Locale>();
    set.add(p.source_locale);
    return { ...p, locales: LOCALES.filter((l) => set.has(l)) };
  });
}

export async function publishedBySlugs(env: PgEnv, locale: Locale, slugs: readonly string[]) {
  if (!slugs.length) return [];
  return queryAll<{ slug: string; title: string; locale: Locale; category: Category }>(
    pgWrite(env),
    `SELECT published_slug AS slug, coalesce(t.title, published_title) AS title,
       coalesce(t.locale, published_source_locale) AS locale, published_category AS category
     FROM blog_posts p LEFT JOIN blog_translations t
       ON t.post_id = p.id AND t.translation_key = p.published_translation_key AND t.locale = $1
     WHERE published_slug IS NOT NULL AND published_slug = ANY($2::text[])`,
    [locale, [...slugs]],
  );
}

export async function featuredIds(env: PgEnv): Promise<number[]> {
  const rows = await queryAll<{ post_id: number }>(pgWrite(env), "SELECT post_id FROM blog_featured ORDER BY position, post_id");
  return rows.map((r) => r.post_id);
}

export async function setFeatured(env: PgEnv, ids: readonly number[]): Promise<number[]> {
  return withTransaction(env, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('blog_featured', 0))");
    await client.query("DELETE FROM blog_featured");
    if (ids.length) {
      await client.query(
        `INSERT INTO blog_featured (post_id, position)
         SELECT u.post_id, (u.ord - 1)::integer
           FROM unnest($1::bigint[]) WITH ORDINALITY AS u(post_id, ord)
          WHERE u.post_id IN (SELECT id FROM blog_posts)`,
        [[...ids]],
      );
    }
    const rows = await queryAll<{ post_id: number }>(client, "SELECT post_id FROM blog_featured ORDER BY position, post_id");
    return rows.map((r) => r.post_id);
  });
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export function postJson(env: Pick<Env, "SITE_ORIGIN">, p: PostRow & { locales?: Locale[] }, withBody = true) {
  return {
    id: p.id,
    slug: p.slug,
    title: p.title,
    summary: p.summary,
    source_locale: p.source_locale,
    category: p.category,
    tags: normalizeTags(p.tags),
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
