/**
 * Minimal, bounded R2 ZIP range inspector for zero-AI Firefly facts backfill.
 * Reads only the EOCD, central directory, manifest.json, and small startup scripts.
 */
import type { Env } from "../env.ts";
import { FIREFLY_FACTS_SCHEMA, type FireflyFacts } from "./firefly-rules.ts";

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_ENTRIES = 20_000;
const MAX_DIRECTORY_BYTES = 8 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_TEXT_ENTRY = 16 * 1024;
const MAX_TEXT_TOTAL = 128 * 1024;
const MAX_TEXT_ENTRIES = 24;
const MAX_NAME = 160;
const TEXT_EXT = /\.(?:sh|bash|command|cmd|bat|ps1|py|rb|js|mjs|ts|json|toml|ini|cfg|conf|txt|md|yaml|yml)$/i;
const SCRIPT_NAME = /(?:^|\/)(?:run|start|launch|launcher|install|setup|boot|init|entry|game|play)[^/]*$/i;
const BUILD_ARTIFACT = /(?:^|\/)(?:\.git|node_modules|target\/debug|target\/incremental|__pycache__|\.gradle|dist\/debug)(?:\/|$)|\.(?:o|pdb|ilk|pyc)$/i;
const CACHE_PATH = /(?:^|\/)(?:cache|caches|\.cache|tmp|temp|__pycache__)(?:\/|$)/i;
const CLUTTER_PATH = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|__MACOSX)(?:\/|$)/i;
const CROSS_PLATFORM_BIN = /\.(?:dmg|msi|pkg)$/i;
const JAVA_PATH = /(?:^|\/)(?:jre|jdk|java(?:8|[-_]?8)?|runtime-java8)(?:\/|$)|(?:^|\/)(?:bin\/)?java(?:\.exe)?$/i;
const JAVA8_ARCHIVE = /(?:jre|openjdk|temurin|zulu)[-_]?8(?:u|[._-]).*\.(?:zip|tar|gz|xz|sqfs|squashfs)$/i;
const SHARED_JAVA = /(?:runtime[-_]?java8|java[-_]?8|shared[^\n]{0,32}java\s*8)/i;
const SHARED_LIBS = /(?:shared|system)[-_ ]?(?:lib|library)|dynamic\s+runtime/i;
const SYSTEM_SO = /(?:^|\/)(?:libc|libm|libstdc\+\+|libgcc_s|ld-linux)[^/]*\.so(?:\.|$)/i;
const CUSTOM_JDK = /(?:\bjavac\b|custom\s+(?:patch|jdk|jre)|patched\s+jre|requires?\s+(?:a\s+)?jdk\b)/i;

interface ZipEntry {
  name: string;
  method: number;
  compressed: number;
  size: number;
  offset: number;
}

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function txt(v: unknown, max = 500): string | null {
  return typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").slice(0, max) : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.slice(0, 32).filter((x): x is string => typeof x === "string").map((x) => x.slice(0, 180)) : [];
}

function safeName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, MAX_NAME);
}

function writesRuntimeToSaves(source: string): boolean {
  return source.replace(/\\\r?\n/g, " ").split(/[\r\n;&|]+/).some((raw) => {
    const cmd = raw.trim().replace(/\s+#.*$/, "");
    if (!/^(?:exec\s+)?(?:\S+\/)?(?:unzip|7z|tar|bsdtar|cp|rsync)\s/.test(cmd)) return false;
    if (!/(?:jre|jdk|java|runtime)/i.test(cmd)) return false;
    const dest = /(?:\s(?:-d\s*|-C\s*|-o\s*|--directory(?:=|\s+)|into\s+))"?\$(?:GIZLET_SAVE_DIR\b|\{GIZLET_SAVE_DIR\})(?=\/|"|\s|$)/;
    if (dest.test(cmd)) return true;
    return /^(?:exec\s+)?(?:\S+\/)?(?:cp|rsync)\s/.test(cmd) && /\s"?\$(?:GIZLET_SAVE_DIR\b|\{GIZLET_SAVE_DIR\})(?:\/[^\s"]*)?"?$/.test(cmd);
  });
}

async function readRange(bucket: R2Bucket, key: string, offset: number, length: number): Promise<Uint8Array> {
  if (length <= 0) return new Uint8Array();
  const res = await bucket.get(key, { range: { offset, length } });
  if (!res) throw new Error("object_missing");
  return new Uint8Array(await res.arrayBuffer());
}

async function readDirectory(bucket: R2Bucket, key: string, size: number): Promise<ZipEntry[]> {
  const tailLen = Math.min(size, 22 + 0xffff);
  const tail = await readRange(bucket, key, size - tailLen, tailLen);
  const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let at = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tv.getUint32(i, true) === EOCD) {
      at = i;
      break;
    }
  }
  if (at < 0) throw new Error("not_zip");
  const count = tv.getUint16(at + 10, true);
  const dirSize = tv.getUint32(at + 12, true);
  const dirOffset = tv.getUint32(at + 16, true);
  if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) throw new Error("zip64_unsupported");
  if (count > MAX_ENTRIES || dirSize > MAX_DIRECTORY_BYTES || dirOffset + dirSize > size) throw new Error("bad_directory");
  const dir = await readRange(bucket, key, dirOffset, dirSize);
  const dv = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });
  const entries: ZipEntry[] = [];
  let p = 0;
  while (p + 46 <= dir.length && dv.getUint32(p, true) === CENTRAL) {
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    if (p + 46 + nameLen + extraLen > dir.length) break;
    const raw = dir.subarray(p + 46, p + 46 + nameLen);
    entries.push({
      name: decoder.decode(raw),
      method: dv.getUint16(p + 10, true),
      compressed: dv.getUint32(p + 20, true),
      size: dv.getUint32(p + 24, true),
      offset: dv.getUint32(p + 42, true),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function readEntryText(bucket: R2Bucket, key: string, e: ZipEntry, maxBytes: number): Promise<string | null> {
  if (e.compressed === 0 || e.size === 0 || e.size > maxBytes * 4) return null;
  try {
    const local = await readRange(bucket, key, e.offset, 30);
    const lv = new DataView(local.buffer, local.byteOffset, local.byteLength);
    if (local.length < 30 || lv.getUint32(0, true) !== LOCAL) return null;
    const start = e.offset + 30 + lv.getUint16(26, true) + lv.getUint16(28, true);
    const res = await bucket.get(key, { range: { offset: start, length: e.compressed } });
    if (!res) return null;
    const stream = e.method === 0 ? res.body : res.body.pipeThrough(new DecompressionStream("deflate-raw"));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const next = await reader.read();
        if (next.done) break;
        if (!next.value?.length) continue;
        const part = next.value.subarray(0, Math.max(0, maxBytes - total));
        chunks.push(part);
        total += part.length;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.length;
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(out).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  } catch {
    return null;
  }
}

function packageSpec(spec: unknown, target: string, tier: string, file: string): Record<string, unknown> {
  const root = obj(spec) ?? {};
  const list = Array.isArray(root.packages) ? root.packages : [];
  for (const item of list.slice(0, 100)) {
    const pkg = obj(item);
    if (!pkg) continue;
    if (pkg.target === target && pkg.tier === tier) return pkg;
    if (pkg.file === file) return pkg;
  }
  return obj(root.package) ?? obj(root.packageSpec) ?? obj(root.selectedPackage) ?? root;
}

function expectedLimit(spec: Record<string, unknown>, pkg: Record<string, unknown>): number | null {
  for (const v of [pkg.max_size, pkg.maxSize, pkg.max_package_bytes, pkg.maxPackageBytes, spec.max_size, spec.maxSize, spec.max_package_bytes, spec.maxPackageBytes, spec.size_limit]) {
    const n = num(v);
    if (n !== null && n > 0) return n;
  }
  return null;
}

function maxDescriptionLength(spec: Record<string, unknown>): number {
  let maxLen = 0;
  const primary = txt(spec.description, 2000);
  if (primary) maxLen = Math.max(maxLen, primary.trim().length);
  const localized = obj(spec.descriptions);
  if (localized) {
    for (const v of Object.values(localized)) {
      const s = txt(v, 2000);
      if (s) maxLen = Math.max(maxLen, s.trim().length);
    }
  }
  return maxLen;
}

function hasAboutDoc(spec: Record<string, unknown>): boolean {
  const direct = txt(spec.about, 2000);
  if (direct && direct.trim().length > 0) return true;
  const map = obj(spec.about);
  if (!map) return false;
  return Object.values(map).some((v) => {
    const s = txt(v, 500);
    return Boolean(s && s.trim().length > 0);
  });
}

export async function inspectZipFactsForBackfill(
  env: Pick<Env, "BUCKET">,
  input: { object: string; size: number; target: string; tier: string; file: string; spec: unknown; sharedJava8: boolean },
): Promise<FireflyFacts> {
  const entries = await readDirectory(env.BUCKET, input.object, input.size);
  const manifestEntry = entries.find((e) => e.name === "manifest.json");
  if (!manifestEntry) throw new Error("manifest_missing");
  if (manifestEntry.size > MAX_MANIFEST_BYTES) throw new Error("manifest_too_large");
  const raw = await readEntryText(env.BUCKET, input.object, manifestEntry, MAX_MANIFEST_BYTES);
  if (!raw) throw new Error("manifest_unreadable");
  let manifest: Record<string, unknown> | null = null;
  try {
    manifest = obj(JSON.parse(raw));
  } catch {
    throw new Error("manifest_invalid_json");
  }
  if (!manifest) throw new Error("manifest_invalid_object");
  const textFiles: Record<string, string> = {};
  let usedText = 0;
  let textCount = 0;
  for (const entry of entries) {
    if (usedText >= MAX_TEXT_TOTAL || textCount >= MAX_TEXT_ENTRIES || entry.name === "manifest.json" || entry.size === 0 || entry.size > MAX_TEXT_ENTRY) continue;
    if (!SCRIPT_NAME.test(entry.name) && !(TEXT_EXT.test(entry.name) && /launch|start|run|install|setup|boot/i.test(entry.name))) continue;
    textCount++;
    const content = await readEntryText(env.BUCKET, input.object, entry, Math.min(MAX_TEXT_ENTRY, MAX_TEXT_TOTAL - usedText));
    if (content === null) continue;
    textFiles[safeName(entry.name)] = content.slice(0, MAX_TEXT_ENTRY);
    usedText += content.length;
  }

  const spec = obj(input.spec) ?? {};
  const pkg = packageSpec(spec, input.target, input.tier, input.file);
  const kind = txt(pkg.kind) ?? txt(spec.kind) ?? txt(manifest?.kind);
  const category = txt(pkg.category) ?? txt(spec.category) ?? txt(manifest?.category);
  const isRuntime = kind === "runtime";
  const isApp = kind === "app" || kind === null;
  const isGame = isApp && category === "game";

  let kindMismatch: string | null = null;
  let categoryMismatch: string | null = null;
  let subcategoryMismatch: string | null = null;
  let platformMismatch: string | null = null;
  let descriptionMismatch = false;
  if (manifest) {
    const ek = txt(pkg.kind) ?? txt(spec.kind);
    const ak = txt(manifest.kind);
    if (ek && ak && ek !== ak) kindMismatch = `manifest.kind=${ak}; release declares kind=${ek}`;
    const ec = txt(pkg.category) ?? txt(spec.category);
    const ac = txt(manifest.category) ?? txt(manifest.under);
    if (ec && ac && ec !== ac) categoryMismatch = `manifest category=${ac}; release declares category=${ec}`;
    const es = txt(pkg.subcategory) ?? txt(spec.subcategory);
    const as = txt(manifest.subcategory);
    if (es && as && es !== as) subcategoryMismatch = `manifest subcategory=${as}; release declares subcategory=${es}`;
    const ep = txt(pkg.platform) ?? txt(spec.platform);
    const ap = txt(manifest.platform);
    if (ep && ap && ep !== ap) platformMismatch = `manifest platform=${ap}; release declares platform=${ep}`;
    const mt = txt(manifest.target);
    if (!platformMismatch && mt && mt !== input.target) platformMismatch = `manifest target=${mt}; selected package target=${input.target}`;
    const ed = txt(spec.description) ?? txt(pkg.description);
    const ad = txt(manifest.description);
    if (ed && ad && ed !== ad) descriptionMismatch = true;
  }

  const runtimeValues = [...strList(pkg.runtimes), ...strList(spec.runtimes), ...strList(manifest?.runtimes), ...strList(manifest?.dependencies)].join(" ");
  const scriptBlob = Object.values(textFiles).join("\n");
  const javaFiles = entries.filter((e) => e.size > 0 && JAVA_PATH.test(e.name));
  const javaArchive = entries.find((e) => e.size > 0 && JAVA8_ARCHIVE.test(e.name));
  const nativeLibraries = entries.filter((e) => SYSTEM_SO.test(e.name));
  const saveScripts = Object.entries(textFiles).filter(([, s]) => writesRuntimeToSaves(s)).map(([n]) => safeName(n)).slice(0, 4);
  const crossPlatformFiles = input.target.toLowerCase().includes("linux")
    ? entries.filter((e) => CROSS_PLATFORM_BIN.test(e.name)).slice(0, 8).map((e) => safeName(e.name))
    : [];

  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const e of entries) {
    if (seen.has(e.name)) {
      if (duplicates.length < 8 && !duplicates.includes(e.name)) duplicates.push(safeName(e.name));
    } else {
      seen.add(e.name);
    }
  }
  const buildArtifacts = entries.filter((e) => BUILD_ARTIFACT.test(e.name)).slice(0, 8).map((e) => `${safeName(e.name)} (${e.size} bytes)`);
  const caches = entries.filter((e) => CACHE_PATH.test(e.name));
  const junkFiles = entries.filter((e) => CLUTTER_PATH.test(e.name)).slice(0, 8).map((e) => safeName(e.name));

  return {
    schema: FIREFLY_FACTS_SCHEMA,
    package_bytes: input.size,
    declared_max_bytes: expectedLimit(spec, pkg),
    entry_count: entries.length,
    is_app: isApp,
    is_game: isGame,
    is_runtime: isRuntime,
    target: input.target.slice(0, 120),
    kind_mismatch: kindMismatch,
    category_mismatch: categoryMismatch,
    subcategory_mismatch: subcategoryMismatch,
    platform_mismatch: platformMismatch,
    description_mismatch: descriptionMismatch,
    shared_java8_available: input.sharedJava8,
    declares_shared_java8: SHARED_JAVA.test(runtimeValues),
    has_java_bin: javaFiles.some((e) => /(?:^|\/)bin\/java(?:\.exe)?$/i.test(e.name)),
    java_file_count: javaFiles.length,
    java_bytes: javaFiles.reduce((s, e) => s + e.size, 0),
    java_sample: javaFiles.slice(0, 4).map((e) => safeName(e.name)),
    has_java8_archive: Boolean(javaArchive),
    java8_archive_name: javaArchive ? safeName(javaArchive.name) : null,
    java8_archive_bytes: javaArchive ? javaArchive.compressed : 0,
    custom_jdk: CUSTOM_JDK.test(`${runtimeValues}\n${scriptBlob}`),
    declares_shared_libs: SHARED_LIBS.test(runtimeValues),
    shared_so_count: nativeLibraries.length,
    shared_so_sample: nativeLibraries.slice(0, 4).map((e) => safeName(e.name)),
    save_runtime_copy_scripts: saveScripts,
    cross_platform_files: crossPlatformFiles,
    duplicate_entries: duplicates,
    build_artifacts: buildArtifacts,
    cache_bytes: caches.reduce((s, e) => s + e.size, 0),
    cache_paths: caches.slice(0, 6).map((e) => safeName(e.name)),
    junk_files: junkFiles,
    controls_required: spec.requiresControls === true || spec.controlsRequired === true || isGame,
    controls_count: Array.isArray(spec.controls) ? spec.controls.length : 0,
    screenshots_count: Array.isArray(spec.screenshots) ? spec.screenshots.filter((s) => typeof s === "string" && s.trim().length > 0).length : 0,
    has_cover: typeof spec.cover === "string" && spec.cover.trim().length > 0,
    description_length: maxDescriptionLength(spec),
    has_license: typeof spec.license === "string" && spec.license.trim().length > 0,
    has_about: hasAboutDoc(spec),
    asset_slot_mismatch: Array.isArray(spec.assets) && spec.assets.length > 0 && Boolean(manifest) && !Array.isArray(manifest?.assets) && isApp,
  };
}
