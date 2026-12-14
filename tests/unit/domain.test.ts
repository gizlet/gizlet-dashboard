import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateFeaturedCollections } from "../../worker/lib/featured-config.ts";
import { isPostProblem, parsePostInput, postState, type PostRow } from "../../worker/lib/blog.ts";
import { linkProblem, normalizeLinkId } from "../../worker/lib/links.ts";
import { parseTakedownOptions } from "../../worker/lib/dmca.ts";
import { validateThresholds } from "../../worker/lib/fame.ts";
import { parseRepoAddress } from "../../worker/lib/repo.ts";

describe("featured collections validation", () => {
  it("normalizes GitHub shorthand repos and preserves localized titles", () => {
    const collections = validateFeaturedCollections([
      {
        id: "hero",
        title: "Featured",
        layout: "hero",
        repos: ["gizlet/emulation-center", "gizlet/browser"],
      },
      {
        id: "staff-picks",
        title: "Staff picks",
        titles: { "zh-CN": "编辑精选", ja: "編集部のおすすめ" },
        layout: "row",
        repos: ["gizlet/overeaten"],
      },
    ]);
    assert.equal(collections.length, 2);
    assert.deepEqual(collections[0]!.repos, ["github.com/gizlet/emulation-center", "github.com/gizlet/browser"]);
    assert.equal(collections[1]!.titles?.["zh-CN"], "编辑精选");
  });

  it("rejects duplicate ids, invalid repos, or bad layout", () => {
    assert.throws(() =>
      validateFeaturedCollections([
        { id: "a", title: "A", repos: ["gizlet/x"] },
        { id: "a", title: "B", repos: [] },
      ]),
    );
    assert.throws(() => validateFeaturedCollections([{ id: "a", title: "A", layout: "carousel", repos: [] }]));
    assert.throws(() => validateFeaturedCollections([{ id: "a", title: "A", repos: ["not a valid repo!"] }]));
    assert.throws(() => validateFeaturedCollections([{ id: "new", title: "Reserved", repos: [] }]));
  });
});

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
      tags: "[]",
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
        published_tags: "[]",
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
        published_tags: "[]",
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
});
