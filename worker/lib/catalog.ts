/**
 * Canonical Gizlet Store shelf, subcategory, platform, and permission helpers shared
 * across dashboard worker routes and tests. Mirrors gizlet/gizlet's exclusive shelf
 * semantics (`launcher` and `installer` sit beside `game`, `app`, and `service`).
 */
import { asJson } from "./pg.ts";

export const EMULATOR_TAGS = ["emulator", "emulators", "emulation", "retroarch", "libretro"] as const;
export const LAUNCHER_TAGS = ["launcher", "launchers", "home-screen"] as const;
export const INSTALLER_TAGS = ["installer", "installers"] as const;

export const STORE_SHELVES = ["game", "app", "service", "launcher", "installer"] as const;
export type StoreShelf = (typeof STORE_SHELVES)[number];

export const ALL_SHELVES = [...STORE_SHELVES, "runtime"] as const;
export type GizletShelf = (typeof ALL_SHELVES)[number];

export const CATEGORY_FILTERS = ["game", "app", "launcher", "installer"] as const;
export type CategoryFilter = (typeof CATEGORY_FILTERS)[number];

export const PERMISSIONS = [
  "apps.read",
  "apps.launch",
  "status.read",
  "system.open",
  "device.control",
  "fs.external",
  "saves.manage",
  "packages.manage",
  "assets.scan",
  "store.install",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

type SqlBind = (value: unknown) => string;
type GizletAlias = "g" | "gizlets";

const TAG_ALIASES: ReadonlyMap<string, string> = new Map([
  ["installers", "installer"],
  ["launchers", "launcher"],
  ["home-screen", "launcher"],
  ["emulators", "emulator"],
  ["emulation", "emulator"],
  ["retroarch", "emulator"],
  ["libretro", "emulator"],
  ["education", "learning"],
]);

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Safely normalize a Postgres `text[]` array or legacy JSON string into non-empty strings. */
export function stringArray(raw: unknown): string[] {
  const parsed = asJson<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  for (const item of parsed) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

export function isStoreShelf(value: string): value is StoreShelf {
  return (STORE_SHELVES as readonly string[]).includes(value);
}

export function isGizletShelf(value: string): value is GizletShelf {
  return (ALL_SHELVES as readonly string[]).includes(value);
}

export function isCategoryFilter(value: string): value is CategoryFilter {
  return (CATEGORY_FILTERS as readonly string[]).includes(value);
}

export function parseSlugFilter(raw: string | undefined): string | null | "invalid" {
  if (raw === undefined) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  return SLUG_RE.test(trimmed) ? trimmed : "invalid";
}

function hasAnyTag(tags: readonly string[], targets: readonly string[]): boolean {
  for (const tag of tags) {
    if (targets.includes(tag.toLowerCase())) return true;
  }
  return false;
}

/** Canonical store category (`learning` -> `app`, legacy app-emulators -> `game`). */
export function canonicalCategory(kind: string, category: string, tags: readonly string[]): string {
  if (category === "learning") return "app";
  if (kind === "app" && category === "app" && hasAnyTag(tags, EMULATOR_TAGS)) {
    return "game";
  }
  return category;
}

export function isInstallerGizlet(row: { kind: string; category: string; tags: readonly string[] }): boolean {
  return (
    row.kind === "app" &&
    canonicalCategory(row.kind, row.category, row.tags) === "app" &&
    hasAnyTag(row.tags, INSTALLER_TAGS)
  );
}

export function isLauncherGizlet(row: { kind: string; category: string; tags: readonly string[] }): boolean {
  return (
    row.kind === "app" &&
    canonicalCategory(row.kind, row.category, row.tags) === "app" &&
    !isInstallerGizlet(row) &&
    hasAnyTag(row.tags, LAUNCHER_TAGS)
  );
}

/** Disjoint Store/Dashboard shelf classification matching gizlet/gizlet's exclusive shelves. */
export function shelfOf(row: { kind: string; category: string; tags: readonly string[] }): GizletShelf {
  if (row.kind === "runtime") return "runtime";
  if (row.kind === "service") return "service";
  if (isInstallerGizlet(row)) return "installer";
  if (isLauncherGizlet(row)) return "launcher";
  if (canonicalCategory(row.kind, row.category, row.tags) === "game") return "game";
  return "app";
}

/** Deduplicated canonical subcategory IDs for display and inspection. */
export function canonicalSubcategories(row: { kind: string; category: string; tags: readonly string[] }): string[] {
  if (row.kind === "runtime") return [];
  const raw = [...row.tags];
  if (row.kind === "app" && row.category === "learning") {
    raw.push("learning");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of raw) {
    const lower = tag.toLowerCase();
    const mapped = TAG_ALIASES.get(lower) ?? lower;
    if (!seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out;
}

/** Parameterized SQL expression for canonical category (matching gizlet_canonical_category). */
export function canonicalCategorySql(alias: GizletAlias, bind: SqlBind): string {
  const emu = bind([...EMULATOR_TAGS]);
  return `(CASE
    WHEN ${alias}.category = 'learning' THEN 'app'
    WHEN ${alias}.kind = 'app' AND ${alias}.category = 'app'
         AND COALESCE(${alias}.tags, '{}'::text[]) && ${emu}::text[]
      THEN 'game'
    ELSE ${alias}.category
  END)`;
}

/** Parameterized SQL predicate for the exclusive `installer` shelf. */
export function isInstallerSql(alias: GizletAlias, bind: SqlBind): string {
  const cat = canonicalCategorySql(alias, bind);
  const tags = bind([...INSTALLER_TAGS]);
  return `(${alias}.kind = 'app' AND ${cat} = 'app' AND COALESCE(${alias}.tags, '{}'::text[]) && ${tags}::text[])`;
}

/** Parameterized SQL predicate for the exclusive `launcher` shelf (disjoint from `installer`). */
export function isLauncherSql(alias: GizletAlias, bind: SqlBind): string {
  const cat = canonicalCategorySql(alias, bind);
  const tags = bind([...LAUNCHER_TAGS]);
  const installer = isInstallerSql(alias, bind);
  return `(${alias}.kind = 'app' AND ${cat} = 'app' AND COALESCE(${alias}.tags, '{}'::text[]) && ${tags}::text[] AND NOT ${installer})`;
}

/** Parameterized SQL expression evaluating to one of the 6 disjoint `GizletShelf` values. */
export function shelfCaseSql(alias: GizletAlias, bind: SqlBind): string {
  const installer = isInstallerSql(alias, bind);
  const launcher = isLauncherSql(alias, bind);
  const cat = canonicalCategorySql(alias, bind);
  return `(CASE
    WHEN ${alias}.kind = 'runtime' THEN 'runtime'
    WHEN ${alias}.kind = 'service' THEN 'service'
    WHEN ${installer} THEN 'installer'
    WHEN ${launcher} THEN 'launcher'
    WHEN ${cat} = 'game' THEN 'game'
    ELSE 'app'
  END)`;
}

/** Parameterized SQL predicate matching a single disjoint shelf. */
export function shelfConditionSql(shelf: GizletShelf, bind: SqlBind, alias: GizletAlias = "g"): string {
  if (shelf === "runtime") return `${alias}.kind = 'runtime'`;
  if (shelf === "service") return `${alias}.kind = 'service'`;
  if (shelf === "installer") return isInstallerSql(alias, bind);
  if (shelf === "launcher") return isLauncherSql(alias, bind);
  if (shelf === "game") {
    return `(${alias}.kind = 'app' AND ${canonicalCategorySql(alias, bind)} = 'game')`;
  }
  // Regular `app` shelf excludes exclusive `launcher` and `installer` shelves.
  const cat = canonicalCategorySql(alias, bind);
  const exclusive = bind([...LAUNCHER_TAGS, ...INSTALLER_TAGS]);
  return `(${alias}.kind = 'app' AND ${cat} = 'app' AND NOT (COALESCE(${alias}.tags, '{}'::text[]) && ${exclusive}::text[]))`;
}

/** Parameterized SQL predicate matching a subcategory (supporting `installer`, `launcher`, aliases). */
export function subcategoryConditionSql(subcategory: string, bind: SqlBind, alias: GizletAlias = "g"): string {
  const lower = subcategory.trim().toLowerCase();
  const canonical = TAG_ALIASES.get(lower) ?? lower;
  if (canonical === "installer") return shelfConditionSql("installer", bind, alias);
  if (canonical === "launcher") return shelfConditionSql("launcher", bind, alias);
  if (canonical === "emulator") {
    return `(${alias}.kind = 'app' AND COALESCE(${alias}.tags, '{}'::text[]) && ${bind([...EMULATOR_TAGS])}::text[])`;
  }
  if (canonical === "learning") {
    return `(${alias}.kind = 'app' AND (${alias}.category = 'learning' OR COALESCE(${alias}.tags, '{}'::text[]) && ${bind(["learning", "education"])}::text[]))`;
  }
  return `(${alias}.kind <> 'runtime' AND COALESCE(${alias}.tags, '{}'::text[]) && ${bind([canonical])}::text[])`;
}

/**
 * Parameterized SQL predicate for `platform=` filtering.
 * Keeps exclusive shelves (`launcher`, `installer`) out of platform buckets unless the caller
 * also requested one of those exclusive shelves explicitly.
 */
export function platformConditionSql(
  platform: string,
  bind: SqlBind,
  alias: GizletAlias = "g",
  { includeExclusiveShelves = false }: { includeExclusiveShelves?: boolean } = {},
): string {
  const on =
    platform === "native"
      ? `(${alias}.platform = 'native' OR ${alias}.platform IS NULL)`
      : `${alias}.platform = ${bind(platform)}`;
  if (includeExclusiveShelves) {
    return `(${alias}.kind = 'app' AND ${on})`;
  }
  const notInstaller = `NOT ${isInstallerSql(alias, bind)}`;
  const notLauncher = `NOT ${isLauncherSql(alias, bind)}`;
  return `(${alias}.kind = 'app' AND ${on} AND ${notInstaller} AND ${notLauncher})`;
}
