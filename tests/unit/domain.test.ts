import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isPostProblem, parsePostInput, postState, type PostRow } from "../../worker/lib/blog.ts";
import { linkProblem, normalizeLinkId } from "../../worker/lib/links.ts";
import { parseTakedownOptions } from "../../worker/lib/dmca.ts";
import { validateThresholds } from "../../worker/lib/fame.ts";
import { parseRepoAddress } from "../../worker/lib/repo.ts";
import { fillDailySeries, parseOverviewRange, utcDayWindow } from "../../worker/lib/overview.ts";
import {
  canonicalCategory,
  canonicalSubcategories,
  isInstallerGizlet,
  isLauncherGizlet,
  parseSlugFilter,
  PERMISSIONS,
  shelfOf,
  stringArray,
  subcategoryConditionSql,
} from "../../worker/lib/catalog.ts";
import { sqlBinder } from "../../worker/lib/pg.ts";
import {
  FILTERABLE_PLATFORMS,
  isKnownPermission,
  isPrivilegedPermission,
  KNOWN_PERMISSIONS,
  shelfBadgeVariant,
  shouldShowPlatformBadge,
  STORE_SHELVES,
} from "../../web/lib/catalog.ts";
import { localizedText } from "../../web/lib/localized.ts";

describe("blog input validation & state transitions", () => {
  it("parses valid 4-locale post input", () => {
    const res = parsePostInput({
      slug: "hello-world",
      title: "Hello",
      summary: "Summary",
      body: "# Hi",
      source_locale: "en",
      category: "news",
      format: "markdown",
      tags: ["os", "release", "os"],
      translations: {
        "zh-CN": { title: "你好", summary: "摘要", body: "# 你好" },
      },
    });
    assert.equal(isPostProblem(res), false);
    if (!isPostProblem(res)) {
      assert.deepEqual(res.tags, ["os", "release"]);
      assert.equal(res.translations?.["zh-CN"]?.title, "你好");
    }
  });

  it("rejects bad slugs and unknown categories", () => {
    const badSlug = parsePostInput({ slug: "Bad_Slug!", title: "Hi", body: "x", category: "news" });
    assert.equal(isPostProblem(badSlug) && badSlug.field === "slug", true);
    const badCat = parsePostInput({ slug: "ok-slug", title: "Hi", body: "x", category: "unknown" });
    assert.equal(isPostProblem(badCat) && badCat.field === "category", true);
  });

  it("computes draft / published / changed states accurately", () => {
    const base = {
      id: 1,
      slug: "a",
      title: "A",
      summary: "",
      body: "body",
      source_locale: "en",
      category: "news",
      tags: [],
      format: "markdown",
      revision: 1,
      translation_key: "",
      published_slug: null,
      published_title: null,
      published_summary: null,
      published_body: null,
      published_source_locale: null,
      published_category: null,
      published_tags: null,
      published_format: "markdown",
      published_translation_key: null,
      published_at: null,
      revised_at: null,
      created_by: "u",
      updated_by: "u",
      published_by: null,
      created_at: 1,
      updated_at: 1,
    } as PostRow;
    assert.equal(postState(base), "draft");
    assert.equal(
      postState({
        ...base,
        published_slug: "a",
        published_title: "A",
        published_summary: "",
        published_body: "body",
        published_source_locale: "en",
        published_category: "news",
        published_tags: [],
        published_format: "markdown",
        published_translation_key: "",
        published_at: 1,
      }),
      "published",
    );
    assert.equal(
      postState({
        ...base,
        title: "Edited",
        published_slug: "a",
        published_title: "A",
        published_summary: "",
        published_body: "body",
        published_source_locale: "en",
        published_category: "news",
        published_tags: [],
        published_format: "markdown",
        published_translation_key: "",
        published_at: 1,
      }),
      "changed",
    );
  });
});

describe("short links, DMCA, Fame thresholds & repo addresses", () => {
  it("validates short link ids and reserved names", () => {
    assert.equal(normalizeLinkId("  Eat "), "eat");
    assert.equal(linkProblem("eat", 1), null);
    assert.equal(linkProblem("api", 1), "reserved");
    assert.equal(linkProblem("ab", 6), "too_short");
    assert.equal(linkProblem("bad_id", 1), "format");
  });

  it("validates DMCA takedown options", () => {
    const ok = parseTakedownOptions({ takedown_kind: "dmca", claimant: "Acme" }, "blocked", "Copyright notice");
    assert.equal("record" in ok && ok.record?.kind === "dmca", true);
    const bad = parseTakedownOptions({ takedown_kind: "bogus" }, "blocked", "reason");
    assert.equal("error" in bad, true);
    const none = parseTakedownOptions({}, "published", null);
    assert.equal("record" in none && none.record === null, true);
  });

  it("validates strictly rising 7-tier Fame thresholds starting at 0", () => {
    assert.deepEqual(validateThresholds([0, 100, 300, 800, 2000, 5000, 10000]), [0, 100, 300, 800, 2000, 5000, 10000]);
    assert.equal(validateThresholds([10, 100, 300, 800, 2000, 5000, 10000]), null);
    assert.equal(validateThresholds([0, 100, 100, 800, 2000, 5000, 10000]), null);
    assert.equal(validateThresholds([0, 100, 300]), null);
  });

  it("parses GitHub and hosted repo addresses", () => {
    assert.equal(parseRepoAddress("gizlet/overeaten")?.key, "github.com/gizlet/overeaten");
    assert.equal(parseRepoAddress("github.com/gizlet/overeaten")?.key, "github.com/gizlet/overeaten");
    assert.equal(parseRepoAddress("gizlet.io/kuro/pixel-synth")?.key, "gizlet.io/kuro/pixel-synth");
    assert.equal(parseRepoAddress("invalid"), null);
  });

  it("resolves localized gizlet names with gizlet.io locale fallback order", () => {
    assert.equal(localizedText({ "zh-CN": "自助大胃王" }, "Overeaten", "zh-CN"), "自助大胃王");
    assert.equal(localizedText({ "zh-Hans": "GBA 伴侣" }, "GBA Companion", "zh-CN"), "GBA 伴侣");
    assert.equal(localizedText({ zh: "兜底中文", "zh-CN": "简体优先" }, "Fallback", "zh-CN"), "简体优先");
    assert.equal(localizedText({ zh_cn: "下划线标签" }, "Fallback", "zh-CN"), "下划线标签");
    assert.equal(localizedText({ "zh-TW": "繁體中文" }, "Overeaten", "zh-CN"), "Overeaten");
    assert.equal(localizedText({ "zh-CN": "   ", zh: "非空中文" }, "Fallback", "zh-CN"), "非空中文");
    assert.equal(localizedText({ "zh-CN": "自助大胃王" }, "Overeaten", "en"), "Overeaten");
    assert.equal(localizedText({ en: "Shadow Box", "zh-CN": "影盒" }, "影盒", "en"), "Shadow Box");
    assert.equal(localizedText({}, "Godot 4 Runtime", "zh-CN"), "Godot 4 Runtime");
    assert.equal(localizedText(null, "Godot 4 Runtime", "zh-CN"), "Godot 4 Runtime");
  });

  it("computes UTC daily overview windows and zero-fills sparse series", () => {
    assert.deepEqual(parseOverviewRange("7d"), { range: "7d", days: 7 });
    assert.deepEqual(parseOverviewRange("90d"), { range: "90d", days: 90 });
    assert.deepEqual(parseOverviewRange("invalid"), { range: "30d", days: 30 });
    assert.deepEqual(parseOverviewRange(undefined), { range: "30d", days: 30 });

    const win = utcDayWindow(Date.parse("2024-03-02T15:30:45Z"), 7);
    assert.equal(win.startIso, "2024-02-25T00:00:00.000Z");
    assert.equal(win.startMs, Date.parse("2024-02-25T00:00:00.000Z"));
    assert.deepEqual(win.days, [
      "2024-02-25",
      "2024-02-26",
      "2024-02-27",
      "2024-02-28",
      "2024-02-29",
      "2024-03-01",
      "2024-03-02",
    ]);

    const series = fillDailySeries(
      win.days,
      [
        { day: "2024-02-24", users: 99 },
        { day: "2024-02-29", users: 4 },
        { day: "2024-03-02", users: 7 },
        { day: "2024-03-03", users: 50 },
      ],
      (day, hit) => ({ day, users: hit?.users ?? 0 }),
    );
    assert.deepEqual(series, [
      { day: "2024-02-25", users: 0 },
      { day: "2024-02-26", users: 0 },
      { day: "2024-02-27", users: 0 },
      { day: "2024-02-28", users: 0 },
      { day: "2024-02-29", users: 4 },
      { day: "2024-03-01", users: 0 },
      { day: "2024-03-02", users: 7 },
    ]);
  });

  it("classifies exclusive installer and launcher shelves, filters out PortMaster chip, and recognizes new permissions", () => {
    assert.equal(shelfOf({ kind: "app", category: "app", tags: ["installer"] }), "installer");
    assert.equal(shelfOf({ kind: "app", category: "app", tags: ["installers"] }), "installer");
    assert.equal(isInstallerGizlet({ kind: "app", category: "app", tags: ["installer"] }), true);
    assert.equal(isLauncherGizlet({ kind: "app", category: "app", tags: ["installer"] }), false);

    assert.equal(shelfOf({ kind: "app", category: "app", tags: ["launcher"] }), "launcher");
    assert.equal(shelfOf({ kind: "app", category: "app", tags: ["home-screen"] }), "launcher");
    assert.equal(isLauncherGizlet({ kind: "app", category: "app", tags: ["launcher"] }), true);
    assert.equal(isInstallerGizlet({ kind: "app", category: "app", tags: ["launcher"] }), false);

    // Exclusive shelves remain disjoint from games, plain apps, services, and runtimes
    assert.equal(shelfOf({ kind: "app", category: "app", tags: ["utility"] }), "app");
    assert.equal(shelfOf({ kind: "app", category: "learning", tags: [] }), "app");
    assert.equal(shelfOf({ kind: "app", category: "game", tags: ["rpg"] }), "game");
    assert.equal(shelfOf({ kind: "app", category: "app", tags: ["retroarch"] }), "game");
    assert.equal(canonicalCategory("app", "app", ["retroarch"]), "game");
    assert.equal(shelfOf({ kind: "service", category: "app", tags: ["network"] }), "service");
    assert.equal(shelfOf({ kind: "runtime", category: "app", tags: ["installer"] }), "runtime");

    assert.deepEqual(canonicalSubcategories({ kind: "app", category: "app", tags: ["installers", "installer"] }), ["installer"]);
    assert.deepEqual(canonicalSubcategories({ kind: "app", category: "learning", tags: ["education"] }), ["learning"]);
    assert.deepEqual(canonicalSubcategories({ kind: "runtime", category: "app", tags: ["installer"] }), []);
    // Object.prototype keys must resolve as plain string subcategories rather than inherited properties
    assert.deepEqual(
      canonicalSubcategories({
        kind: "app",
        category: "app",
        tags: ["__proto__", "constructor", "toString", "valueOf", "installers"],
      }),
      ["__proto__", "constructor", "tostring", "valueof", "installer"],
    );
    const ctorBinder = sqlBinder();
    const ctorSql = subcategoryConditionSql("constructor", ctorBinder.bind, "g");
    assert.match(ctorSql, /COALESCE\(g\.tags/);
    assert.deepEqual(ctorBinder.params, [["constructor"]]);
    const protoBinder = sqlBinder();
    subcategoryConditionSql("__proto__", protoBinder.bind, "g");
    assert.deepEqual(protoBinder.params, [["__proto__"]]);
    assert.deepEqual(stringArray('["assets.scan","store.install"]'), ["assets.scan", "store.install"]);
    assert.equal(parseSlugFilter("installer"), "installer");
    assert.equal(parseSlugFilter("bad_slug!"), "invalid");

    // Store shelves include installer mirroring launcher; UI platform filter omits portmaster while keeping badge readable
    assert.deepEqual([...STORE_SHELVES], ["game", "app", "service", "launcher", "installer"]);
    assert.equal((FILTERABLE_PLATFORMS as readonly string[]).includes("portmaster"), false);
    assert.equal((FILTERABLE_PLATFORMS as readonly string[]).includes("nes"), true);
    assert.equal(shouldShowPlatformBadge("portmaster", "game"), true);
    assert.equal(shouldShowPlatformBadge("gba", "game"), true);
    assert.equal(shouldShowPlatformBadge("native", "game"), true);
    assert.equal(shouldShowPlatformBadge("native", "installer"), false);
    assert.equal(shouldShowPlatformBadge("native", "launcher"), false);
    assert.equal(shelfBadgeVariant("installer"), "info");
    assert.equal(shelfBadgeVariant("launcher"), "violet");

    // Both backend and frontend recognize assets.scan and store.install permissions
    assert.deepEqual([...KNOWN_PERMISSIONS], [...PERMISSIONS]);
    assert.equal(isKnownPermission("assets.scan"), true);
    assert.equal(isKnownPermission("store.install"), true);
    assert.equal(isPrivilegedPermission("assets.scan"), true);
    assert.equal(isPrivilegedPermission("store.install"), true);
    assert.equal(isPrivilegedPermission("apps.read"), false);
    assert.equal(isKnownPermission("future.perm"), false);
  });
});
