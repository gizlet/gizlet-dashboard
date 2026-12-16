/** Locale tags to try, in priority order, matching gizlet.io's `localized()` fallback table. */
const LOCALE_FALLBACKS: Record<string, readonly string[]> = {
  en: ["en", "en-us", "en-gb"],
  "zh-CN": ["zh-cn", "zh-hans", "zh-hans-cn", "zh-sg", "zh"],
  "zh-TW": ["zh-tw", "zh-hant", "zh-hant-tw", "zh-hk", "zh-hant-hk", "zh"],
  ja: ["ja", "ja-jp"],
};

/** Resolve a localized string (e.g. a gizlet's `names` map) for `locale`, falling back to `fallback`. */
export function localizedText(
  map: Record<string, string> | null | undefined,
  fallback: string,
  locale: string,
): string {
  if (map && typeof map === "object" && !Array.isArray(map)) {
    const normalized = new Map<string, string>();
    for (const [k, v] of Object.entries(map)) {
      if (typeof v !== "string") continue;
      const trimmed = v.trim();
      if (!trimmed) continue;
      const tag = k.trim().replaceAll("_", "-").toLowerCase();
      if (tag && !normalized.has(tag)) normalized.set(tag, trimmed);
    }
    const candidates = LOCALE_FALLBACKS[locale] ?? [locale.trim().replaceAll("_", "-").toLowerCase()];
    for (const tag of candidates) {
      const hit = normalized.get(tag);
      if (hit) return hit;
    }
  }
  return fallback;
}
