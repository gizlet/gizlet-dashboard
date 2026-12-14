import { parseRepoAddress } from "./repo.ts";

export interface FeaturedCollection {
  id: string;
  title: string;
  titles?: Record<string, string>;
  layout: "hero" | "row" | "grid";
  repos: string[];
}

const AUTOMATIC_IDS = ["new", "games", "apps", "services", "popular"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate and normalize Store Featured collections identically to gizlet/gizlet's parseFeaturedConfig. */
export function validateFeaturedCollections(value: unknown): FeaturedCollection[] {
  if (!Array.isArray(value)) throw new Error("collections must be an array");

  const ids = new Set(AUTOMATIC_IDS);
  let hasHero = false;
  const collections = value.map((item: unknown, index): FeaturedCollection => {
    const context = `collection ${index + 1}`;
    if (!isRecord(item)) throw new Error(`${context} must be an object`);
    const { id, title, titles, layout = "row", repos } = item;
    if (typeof id !== "string" || !/^[a-z0-9-]{1,40}$/.test(id)) throw new Error(`${context} needs a valid id`);
    if (ids.has(id)) throw new Error(`${context} uses a duplicate or reserved id: ${id}`);
    ids.add(id);
    if (typeof title !== "string" || !title.trim()) throw new Error(`${context} needs a title`);
    let cleanTitles: Record<string, string> | undefined;
    if (titles !== undefined) {
      if (!isRecord(titles) || !Object.values(titles).every((text) => typeof text === "string")) {
        throw new Error(`${context} titles must map locales to strings`);
      }
      cleanTitles = Object.fromEntries(
        Object.entries(titles as Record<string, string>)
          .map(([k, v]) => [k.trim(), v.trim()] as const)
          .filter(([k, v]) => k && v),
      );
    }
    if (layout !== "hero" && layout !== "row" && layout !== "grid") {
      throw new Error(`${context} layout must be hero, row or grid`);
    }
    if (layout === "hero") {
      if (hasHero) throw new Error("only one hero collection is allowed");
      hasHero = true;
    }
    if (!Array.isArray(repos)) throw new Error(`${context} needs an array of repositories`);
    const keys = repos.map((address: unknown, repoIndex) => {
      const repo = typeof address === "string" ? parseRepoAddress(address) : null;
      if (!repo) throw new Error(`${context} repository ${repoIndex + 1} needs a valid repository address`);
      return repo.key;
    });
    return {
      id,
      title: title.trim(),
      ...(cleanTitles && Object.keys(cleanTitles).length ? { titles: cleanTitles } : {}),
      layout,
      repos: [...new Set(keys)],
    };
  });

  if (collections.length > 24) {
    throw new Error("at most 24 collections are allowed");
  }
  return collections;
}
