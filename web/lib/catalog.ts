/**
 * Frontend catalog constants & display helpers for Gizlet shelves, platforms, and permissions.
 */

export const STORE_SHELVES = ["game", "app", "service", "launcher", "installer"] as const;
export type StoreShelf = (typeof STORE_SHELVES)[number];

export const ALL_SHELVES = [...STORE_SHELVES, "runtime"] as const;
export type GizletShelf = (typeof ALL_SHELVES)[number];

/**
 * Runtime platforms exposed in dashboard filter bars.
 * Intentionally omits `portmaster` (no showcase filter chip); existing `portmaster`
 * packages still display a readable `portmaster` badge via `shouldShowPlatformBadge()`.
 */
export const FILTERABLE_PLATFORMS = [
  "native",
  "port",
  "nes",
  "snes",
  "gb",
  "gba",
  "pce",
  "wswan",
  "psp",
  "dc",
  "naomi",
  "atomiswave",
] as const;

export const KNOWN_PERMISSIONS = [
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
export type KnownPermission = (typeof KNOWN_PERMISSIONS)[number];

/** Permissions blocked in Gizlet OS Kids Mode (shown with heightened emphasis in staff review). */
export const PRIVILEGED_PERMISSIONS: ReadonlySet<string> = new Set([
  "fs.external",
  "saves.manage",
  "packages.manage",
  "assets.scan",
  "store.install",
]);

export function isKnownPermission(perm: string): perm is KnownPermission {
  return (KNOWN_PERMISSIONS as readonly string[]).includes(perm);
}

export function isPrivilegedPermission(perm: string): boolean {
  return PRIVILEGED_PERMISSIONS.has(perm);
}

/**
 * Determine whether to show a platform badge alongside the shelf badge in compact tables.
 * Preserves legacy `portmaster` and all ROM/port/native platform badges on games & apps,
 * while hiding redundant `native` on exclusive `installer` / `launcher` shelves.
 */
export function shouldShowPlatformBadge(platform: string | null | undefined, shelf: GizletShelf): boolean {
  if (!platform) return false;
  if ((shelf === "installer" || shelf === "launcher") && platform === "native") return false;
  return true;
}

export function shelfBadgeVariant(
  shelf: GizletShelf,
): "info" | "violet" | "outline" | "default" {
  if (shelf === "installer") return "info";
  if (shelf === "launcher") return "violet";
  if (shelf === "game" || shelf === "app") return "outline";
  return "default";
}
