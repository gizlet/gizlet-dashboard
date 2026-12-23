/**
 * Shared, pure Firefly scoring rules, fact schema, and zero-AI recomputation engine.
 *
 * Keeping scoring strictly a pure function of `(facts, rules, acceptedRules)` allows
 * operators to tune deductions, enable/disable rules, or change size/length thresholds
 * and recompute all stored reviews in milliseconds without re-running Workers AI.
 */

export const FIREFLY_FACTS_SCHEMA = 1 as const;

export type FireflyRuleCategory = "classification" | "runtime" | "hygiene" | "controls" | "store";
export type FireflySeverity = "issue" | "warning" | "suggestion";

export type FireflyRuleId =
  | "Q001" | "Q002" | "Q003" | "Q004" | "Q005"
  | "Q101" | "Q102" | "Q103" | "Q104"
  | "Q201" | "Q202" | "Q203" | "Q204" | "Q205"
  | "Q301"
  | "Q401" | "Q402" | "Q403" | "Q404" | "Q405";

export interface FireflyRuleConfig {
  rule: FireflyRuleId;
  category: FireflyRuleCategory;
  label: string;
  description: string;
  deduction: number;
  enabled: boolean;
  params: Record<string, number>;
  sort_order: number;
}

export const DEFAULT_FIREFLY_RULES: readonly FireflyRuleConfig[] = [
  { rule: "Q001", category: "classification", label: "Kind mismatch", description: "manifest.kind differs from the release declaration", deduction: 35, enabled: true, params: {}, sort_order: 10 },
  { rule: "Q002", category: "classification", label: "Category mismatch", description: "manifest category differs from the release declaration", deduction: 15, enabled: true, params: {}, sort_order: 20 },
  { rule: "Q003", category: "classification", label: "Subcategory mismatch", description: "manifest subcategory differs from the release declaration", deduction: 5, enabled: true, params: {}, sort_order: 30 },
  { rule: "Q004", category: "classification", label: "Platform / target mismatch", description: "manifest platform or target differs from the package target", deduction: 20, enabled: true, params: {}, sort_order: 40 },
  { rule: "Q005", category: "classification", label: "Description mismatch", description: "manifest.description differs from the store description", deduction: 10, enabled: true, params: {}, sort_order: 50 },
  { rule: "Q101", category: "runtime", label: "Bundled shared Java 8", description: "Package bundles a Java 8 runtime even though shared runtime-java8 is available", deduction: 25, enabled: true, params: {}, sort_order: 60 },
  { rule: "Q102", category: "runtime", label: "Redundant system libs", description: "Package carries shared/system libc, libm, libstdc++, libgcc_s, or ld-linux", deduction: 10, enabled: true, params: {}, sort_order: 70 },
  { rule: "Q103", category: "runtime", label: "Runtime extracted to saves", description: "Startup script extracts a Java runtime into GIZLET_SAVE_DIR", deduction: 25, enabled: true, params: {}, sort_order: 80 },
  { rule: "Q104", category: "runtime", label: "Cross-platform installers", description: "Linux package includes unused .dmg, .msi, or .pkg installers", deduction: 10, enabled: true, params: {}, sort_order: 90 },
  { rule: "Q201", category: "hygiene", label: "Package size limit", description: "Package exceeds declared max_size or default 512 MB / 1 GB thresholds", deduction: 20, enabled: true, params: { warn_bytes: 268435456, issue_bytes: 536870912, severe_bytes: 1073741824, severe_deduction: 30 }, sort_order: 100 },
  { rule: "Q202", category: "hygiene", label: "Duplicate ZIP entries", description: "Archive lists the same entry path more than once", deduction: 10, enabled: true, params: {}, sort_order: 110 },
  { rule: "Q203", category: "hygiene", label: "Build artifacts", description: "Package includes .git, node_modules, target/debug, __pycache__, .o, .pdb, or .pyc", deduction: 15, enabled: true, params: {}, sort_order: 120 },
  { rule: "Q204", category: "hygiene", label: "Regenerable cache data", description: "Package includes cache directories above threshold bytes", deduction: 15, enabled: true, params: { min_bytes: 65536 }, sort_order: 130 },
  { rule: "Q205", category: "hygiene", label: "OS clutter files", description: "Package includes .DS_Store, __MACOSX/, or Thumbs.db", deduction: 5, enabled: true, params: {}, sort_order: 140 },
  { rule: "Q301", category: "controls", label: "Missing game controls", description: "Game or controls-required app omits control documentation", deduction: 15, enabled: true, params: {}, sort_order: 150 },
  { rule: "Q401", category: "store", label: "Missing screenshots", description: "App or game has no published screenshots", deduction: 20, enabled: true, params: {}, sort_order: 160 },
  { rule: "Q402", category: "store", label: "Missing cover image", description: "App or game has no published cover image", deduction: 15, enabled: true, params: {}, sort_order: 170 },
  { rule: "Q403", category: "store", label: "Short or missing description", description: "App or game description is missing or below minimum length", deduction: 10, enabled: true, params: { min_chars: 12 }, sort_order: 180 },
  { rule: "Q404", category: "store", label: "Missing license", description: "Release metadata omits license information", deduction: 5, enabled: true, params: {}, sort_order: 190 },
  { rule: "Q405", category: "store", label: "Missing about page", description: "Release metadata omits long-form about documentation", deduction: 5, enabled: true, params: {}, sort_order: 200 },
] as const;

export const DEFAULT_FIREFLY_DEDUCTIONS: Readonly<Record<FireflyRuleId, number>> = Object.freeze(
  Object.fromEntries(DEFAULT_FIREFLY_RULES.map((r) => [r.rule, r.deduction])) as Record<FireflyRuleId, number>,
);

export const FIREFLY_RULE_IDS: readonly FireflyRuleId[] = Object.freeze(DEFAULT_FIREFLY_RULES.map((r) => r.rule));

export function isFireflyRuleId(value: unknown): value is FireflyRuleId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(DEFAULT_FIREFLY_DEDUCTIONS, value);
}

/** Bounded, non-sensitive deterministic fact snapshot persisted in `gizlet_reviews.meta.facts`. */
export interface FireflyFacts {
  schema: 1;
  package_bytes: number;
  declared_max_bytes: number | null;
  entry_count: number;
  is_app: boolean;
  is_game: boolean;
  is_runtime: boolean;
  target: string;
  // Classification mismatches (human-readable reason, or null if consistent / absent)
  kind_mismatch: string | null;
  category_mismatch: string | null;
  subcategory_mismatch: string | null;
  platform_mismatch: string | null;
  description_mismatch: boolean;
  // Runtime facts
  shared_java8_available: boolean;
  declares_shared_java8: boolean;
  has_java_bin: boolean;
  java_file_count: number;
  java_bytes: number;
  java_sample: string[];
  has_java8_archive: boolean;
  java8_archive_name: string | null;
  java8_archive_bytes: number;
  custom_jdk: boolean;
  declares_shared_libs: boolean;
  shared_so_count: number;
  shared_so_sample: string[];
  save_runtime_copy_scripts: string[];
  cross_platform_files: string[];
  // Hygiene facts
  duplicate_entries: string[];
  build_artifacts: string[];
  cache_bytes: number;
  cache_paths: string[];
  junk_files: string[];
  // Controls & store metadata
  controls_required: boolean;
  controls_count: number;
  screenshots_count: number;
  has_cover: boolean;
  description_length: number;
  has_license: boolean;
  has_about: boolean;
  asset_slot_mismatch: boolean;
}

export interface FireflyFinding {
  rule: FireflyRuleId;
  severity: FireflySeverity;
  deduction: number;
  evidence: string;
  fix: string;
  refs?: string[];
}

export interface FireflyEvalResult {
  score: number;
  grade: string;
  findings: FireflyFinding[];
}

export interface TokenUsageInput {
  clefInputTokens?: number | null;
  glmInputTokens?: number | null;
  glmOutputTokens?: number | null;
  clefFallbackChars?: number;
  glmInputFallbackChars?: number;
  glmOutputFallbackChars?: number;
  maxNeurons?: number;
}

// Measured against Cloudflare GraphQL aiInferenceAdaptiveGroups (account 19c60406...):
//   @cf/cloudflare/clef-flash: ~3,454.56 Neurons / 1M input tokens (0 output)
//   @cf/zai-org/glm-4.7-flash: ~5,454.55 Neurons / 1M input tokens + ~36,363.64 Neurons / 1M output tokens
export const CLEF_NEURONS_PER_M_IN = 3454.56;
export const GLM_NEURONS_PER_M_IN = 5454.55;
export const GLM_NEURONS_PER_M_OUT = 36363.64;

export function estimateFireflyNeurons(usage: TokenUsageInput): number {
  const clefIn = Number.isFinite(usage.clefInputTokens) && (usage.clefInputTokens ?? 0) >= 0
    ? (usage.clefInputTokens as number)
    : Math.ceil(Math.max(0, usage.clefFallbackChars ?? 0) / 4);
  const glmIn = Number.isFinite(usage.glmInputTokens) && (usage.glmInputTokens ?? 0) >= 0
    ? (usage.glmInputTokens as number)
    : Math.ceil(Math.max(0, usage.glmInputFallbackChars ?? 0) / 4);
  const glmOut = Number.isFinite(usage.glmOutputTokens) && (usage.glmOutputTokens ?? 0) >= 0
    ? (usage.glmOutputTokens as number)
    : Math.ceil(Math.max(0, usage.glmOutputFallbackChars ?? 0) / 4);
  const raw =
    (clefIn * CLEF_NEURONS_PER_M_IN) / 1_000_000 +
    (glmIn * GLM_NEURONS_PER_M_IN) / 1_000_000 +
    (glmOut * GLM_NEURONS_PER_M_OUT) / 1_000_000;
  const cap = usage.maxNeurons ?? 100;
  return Math.max(0, Math.min(cap, Math.round(raw * 100) / 100));
}

export function gradeForScore(score: number): string {
  const value = Math.max(0, Math.min(100, Math.round(score)));
  if (value >= 95) return "A+";
  if (value >= 90) return "A";
  if (value >= 80) return "B";
  if (value >= 70) return "C";
  if (value >= 60) return "D";
  return "F";
}

function ruleMap(rules?: readonly FireflyRuleConfig[]): Map<FireflyRuleId, FireflyRuleConfig> {
  const map = new Map<FireflyRuleId, FireflyRuleConfig>();
  for (const r of DEFAULT_FIREFLY_RULES) {
    map.set(r.rule, { ...r, params: { ...r.params } });
  }
  if (rules) {
    for (const r of rules) {
      if (!isFireflyRuleId(r.rule)) continue;
      map.set(r.rule, {
        ...r,
        deduction: Math.max(0, Math.min(100, Math.round(Number(r.deduction) || 0))),
        enabled: Boolean(r.enabled),
        params: r.params && typeof r.params === "object" ? { ...r.params } : {},
      });
    }
  }
  return map;
}

function paramNum(rule: FireflyRuleConfig, key: string, fallback: number): number {
  const val = rule.params?.[key];
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : fallback;
}

export function evaluateFireflyRules(
  facts: FireflyFacts,
  rules?: readonly FireflyRuleConfig[],
  options?: { acceptedRules?: ReadonlySet<string> },
): FireflyEvalResult {
  const cfg = ruleMap(rules);
  const accepted = options?.acceptedRules ?? new Set<string>();
  const findings: FireflyFinding[] = [];

  const push = (
    ruleId: FireflyRuleId,
    severity: FireflySeverity,
    evidence: string,
    fix: string,
    refs?: string[],
    overrideDeduction?: number,
  ) => {
    const r = cfg.get(ruleId);
    if (!r || !r.enabled) return;
    if (severity === "issue" && accepted.has(ruleId)) return;
    const baseDed = overrideDeduction !== undefined ? Math.max(0, Math.min(100, Math.round(overrideDeduction))) : r.deduction;
    findings.push({
      rule: ruleId,
      severity,
      deduction: severity === "issue" ? baseDed : 0,
      evidence,
      fix,
      ...(refs?.length ? { refs } : {}),
    });
  };

  // Classification consistency
  if (facts.kind_mismatch) {
    push("Q001", "issue", facts.kind_mismatch, "Make manifest.json kind match the release classification, then publish a new revision.", ["manifest:kind"]);
  }
  if (facts.category_mismatch) {
    push("Q002", "issue", facts.category_mismatch, "Correct the store category or manifest metadata so the published classification agrees.", ["manifest:category"]);
  }
  if (facts.subcategory_mismatch) {
    push("Q003", "issue", facts.subcategory_mismatch, "Correct the subcategory metadata.", ["manifest:subcategory"]);
  }
  if (facts.platform_mismatch) {
    push("Q004", "issue", facts.platform_mismatch, "Publish the package for the declared platform/target or correct its metadata.", ["manifest:platform"]);
  }
  if (facts.description_mismatch) {
    push("Q005", "issue", "manifest description does not match the published description", "Update the description or manifest so the stated use agrees with the package.", ["manifest:description"]);
  }

  // Runtime checks
  if (!facts.is_runtime && !facts.custom_jdk) {
    if (facts.declares_shared_java8 && facts.has_java_bin) {
      push(
        "Q101",
        "issue",
        `declared shared Java 8 runtime and package contains ${facts.java_file_count} Java runtime file${facts.java_file_count === 1 ? "" : "s"} (${facts.java_bytes} bytes): ${facts.java_sample.join(", ")}`,
        "Remove the compatible Java 8 runtime from the package and use the declared read-only shared runtime mount.",
        [...facts.java_sample.map((p) => `zip:${p}`), "manifest:runtimes"],
      );
    } else if (facts.shared_java8_available && !facts.declares_shared_java8 && facts.has_java8_archive) {
      push(
        "Q101",
        "issue",
        `package bundles a Java 8 archive (${facts.java8_archive_name ?? "jre8"}, ${facts.java8_archive_bytes} compressed bytes) while a shared Java 8 JRE is available for this target`,
        "Declare github.com/gizlet/runtime-java8 in runtimes and use its read-only mount instead of bundling a JRE.",
        facts.java8_archive_name ? [`zip:${facts.java8_archive_name}`] : undefined,
      );
    } else if (facts.shared_java8_available && !facts.declares_shared_java8 && facts.has_java_bin) {
      push(
        "Q101",
        "warning",
        `package bundles ${facts.java_file_count} Java runtime file${facts.java_file_count === 1 ? "" : "s"} (${facts.java_bytes} bytes); version compatibility with shared Java 8 could not be confirmed`,
        "Use github.com/gizlet/runtime-java8 if this app runs on Java 8 instead of bundling a JRE.",
        facts.java_sample.map((p) => `zip:${p}`),
      );
    }
  }
  if (facts.declares_shared_libs && facts.shared_so_count > 0) {
    push(
      "Q102",
      "issue",
      `package carries ${facts.shared_so_count} system dynamic librar${facts.shared_so_count === 1 ? "y" : "ies"} already declared as shared`,
      "Remove system libraries that the selected shared runtime already provides.",
      facts.shared_so_sample.map((p) => `zip:${p}`),
    );
  }
  if (facts.save_runtime_copy_scripts.length > 0) {
    push(
      "Q103",
      "issue",
      `startup text in ${facts.save_runtime_copy_scripts.join(", ")} extracts a Java runtime beneath GIZLET_SAVE_DIR`,
      "Keep per-user settings and saves in GIZLET_SAVE_DIR, and read the shared runtime without copying it into the archive.",
      facts.save_runtime_copy_scripts.map((p) => `zip:${p}`),
    );
  }
  if (facts.cross_platform_files.length > 0) {
    push(
      "Q104",
      "issue",
      `Linux package contains unused non-Linux installer/bundle files: ${facts.cross_platform_files.slice(0, 4).join(", ")}`,
      "Exclude macOS/Windows installers (.dmg, .msi, .pkg) from Linux handheld release archives.",
      facts.cross_platform_files.slice(0, 6).map((p) => `zip:${p}`),
    );
  }

  // Hygiene & size checks
  const q201 = cfg.get("Q201");
  if (q201 && q201.enabled) {
    const warnBytes = paramNum(q201, "warn_bytes", 268435456);
    const issueBytes = paramNum(q201, "issue_bytes", 536870912);
    const severeBytes = paramNum(q201, "severe_bytes", 1073741824);
    const severeDed = paramNum(q201, "severe_deduction", Math.min(100, q201.deduction + 10));
    if (facts.declared_max_bytes !== null && facts.package_bytes > facts.declared_max_bytes) {
      push(
        "Q201",
        "issue",
        `package is ${facts.package_bytes} bytes, above the declared ${facts.declared_max_bytes}-byte package limit`,
        "Remove avoidable package content or raise the documented limit with a concrete reason.",
        ["size:package"],
      );
    } else if (severeBytes > 0 && facts.package_bytes > severeBytes) {
      push(
        "Q201",
        "issue",
        `package is ${facts.package_bytes} bytes (>${Math.round(severeBytes / (1024 * 1024))} MB threshold)`,
        "Split heavy media into asset packs or prune unused files to keep handheld downloads fast.",
        ["size:package"],
        Math.max(q201.deduction, severeDed),
      );
    } else if (issueBytes > 0 && facts.package_bytes > issueBytes) {
      push(
        "Q201",
        "issue",
        `package is ${facts.package_bytes} bytes (>${Math.round(issueBytes / (1024 * 1024))} MB threshold)`,
        "Review the largest files, compress media, or split optional assets into separate packs.",
        ["size:package"],
      );
    } else if (warnBytes > 0 && facts.package_bytes > warnBytes) {
      push(
        "Q201",
        "warning",
        `package is ${facts.package_bytes} bytes (>${Math.round(warnBytes / (1024 * 1024))} MB review threshold)`,
        "Check whether large assets can be compressed or split into optional packs.",
        ["size:package"],
      );
    }
  }
  if (facts.duplicate_entries.length > 0) {
    push(
      "Q202",
      "issue",
      `ZIP lists duplicate paths: ${facts.duplicate_entries.slice(0, 4).join(", ")}`,
      "Remove the duplicate archive entry and publish one canonical resource.",
      facts.duplicate_entries.slice(0, 6).map((p) => `zip:${p}`),
    );
  }
  if (facts.build_artifacts.length > 0) {
    push(
      "Q203",
      "issue",
      `package includes build artifacts: ${facts.build_artifacts.slice(0, 4).join(", ")}`,
      "Exclude compiler, debugger, repository and intermediate build outputs from the release archive.",
      facts.build_artifacts.slice(0, 6).map((p) => `zip:${p}`),
    );
  }
  const q204 = cfg.get("Q204");
  if (q204 && q204.enabled && facts.cache_paths.length > 0) {
    const minBytes = paramNum(q204, "min_bytes", 65536);
    if (facts.cache_bytes >= minBytes) {
      push(
        "Q204",
        "issue",
        `package includes ${facts.cache_bytes} bytes of regenerable cache data in ${facts.cache_paths.slice(0, 3).join(", ")}`,
        "Remove regenerable cache contents from the package and recreate them at runtime when needed.",
        facts.cache_paths.slice(0, 6).map((p) => `zip:${p}`),
      );
    } else {
      push(
        "Q204",
        "warning",
        `package contains a cache-like path: ${facts.cache_paths[0]}`,
        "Confirm that this cache is required and exclude it when it can be regenerated.",
        facts.cache_paths.slice(0, 4).map((p) => `zip:${p}`),
      );
    }
  }
  if (facts.junk_files.length > 0) {
    push(
      "Q205",
      "issue",
      `package includes OS clutter files: ${facts.junk_files.slice(0, 4).join(", ")}`,
      "Strip .DS_Store, __MACOSX/, and Thumbs.db before packaging.",
      facts.junk_files.slice(0, 6).map((p) => `zip:${p}`),
    );
  }

  // Controls
  if (facts.controls_required && facts.controls_count === 0) {
    push("Q301", "issue", "the game is missing published control documentation", "Document the primary buttons and actions in gizlet.toml [controls].", ["store:controls"]);
  }

  // Store metadata (applies even when fields are omitted)
  if (facts.is_app) {
    if (facts.screenshots_count === 0) {
      push("Q401", "issue", "the app has no published screenshots", "Add at least one screenshot showing the real app or game.", ["store:screenshots"]);
    } else if (facts.asset_slot_mismatch) {
      push("Q401", "suggestion", "the release declares asset slots but manifest.json does not describe them", "Keep asset slot metadata aligned so users can understand which content is required.", ["manifest:assets"]);
    }
    if (!facts.has_cover) {
      push("Q402", "issue", "the app has no published cover image", "Add a cover image that identifies the app in the store.", ["store:cover"]);
    }
    const q403 = cfg.get("Q403");
    const minChars = q403 ? paramNum(q403, "min_chars", 12) : 12;
    if (facts.description_length < minChars) {
      push(
        "Q403",
        "issue",
        facts.description_length === 0
          ? "the app description is missing"
          : `the app description is too short (${facts.description_length} chars, minimum ${minChars})`,
        "Describe the app's purpose, main content, and any required setup.",
        ["store:description"],
      );
    }
    if (!facts.has_license) {
      push("Q404", "issue", "the release metadata omits license information", "Add license in gizlet.toml so users understand redistribution terms.", ["store:license"]);
    }
    if (!facts.has_about) {
      push("Q405", "issue", "the release metadata omits long-form about documentation", "Add an about Markdown page in gizlet.toml to explain features and usage.", ["store:about"]);
    }
  }

  // Deduplicate deduction per rule (at most one deduction per rule)
  const deducted = new Set<string>();
  let totalDeduction = 0;
  for (const f of findings) {
    if (f.severity !== "issue") {
      f.deduction = 0;
      continue;
    }
    if (deducted.has(f.rule)) {
      f.deduction = 0;
    } else {
      deducted.add(f.rule);
      totalDeduction += f.deduction;
    }
  }
  const score = Math.max(0, Math.min(100, 100 - totalDeduction));
  return { score, grade: gradeForScore(score), findings };
}

/**
 * Fallback zero-AI recomputation for legacy reviews that predate `meta.facts`:
 * preserves original finding evidence and re-weights every issue against current rules.
 */
export function reweightLegacyFireflyFindings(
  legacyFindings: ReadonlyArray<{ rule: string; severity: string; deduction?: number; evidence?: string; fix?: string }>,
  rules?: readonly FireflyRuleConfig[],
  options?: { acceptedRules?: ReadonlySet<string> },
): FireflyEvalResult {
  const cfg = ruleMap(rules);
  const accepted = options?.acceptedRules ?? new Set<string>();
  const deducted = new Set<string>();
  const out: FireflyFinding[] = [];
  let total = 0;
  for (const f of legacyFindings) {
    const sev: FireflySeverity = f.severity === "issue" || f.severity === "warning" || f.severity === "suggestion" ? f.severity : "warning";
    if (!isFireflyRuleId(f.rule)) continue;
    if (sev === "issue" && accepted.has(f.rule)) continue;
    const rule = cfg.get(f.rule);
    if (!rule || !rule.enabled) continue;
    let ded = 0;
    if (sev === "issue" && !deducted.has(f.rule)) {
      deducted.add(f.rule);
      const severeDed = f.rule === "Q201" ? paramNum(rule, "severe_deduction", rule.deduction) : rule.deduction;
      const isSevereSize =
        f.rule === "Q201" &&
        typeof f.deduction === "number" &&
        Number.isFinite(f.deduction) &&
        f.deduction > rule.deduction &&
        f.deduction >= severeDed;
      ded = isSevereSize ? Math.max(rule.deduction, severeDed) : rule.deduction;
      total += ded;
    }
    out.push({
      rule: f.rule,
      severity: sev,
      deduction: ded,
      evidence: String(f.evidence ?? ""),
      fix: String(f.fix ?? ""),
    });
  }
  const score = Math.max(0, Math.min(100, 100 - total));
  return { score, grade: gradeForScore(score), findings: out };
}
