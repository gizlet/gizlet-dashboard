import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_FIREFLY_RULES, reweightLegacyFireflyFindings } from "../../worker/lib/firefly-rules.ts";
import { inspectZipFactsForBackfill } from "../../worker/lib/zip-facts.ts";

function buildStoredZip(files: Array<{ name: string; content: string }>): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const dataBytes = enc.encode(f.content);
    const lh = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    lh.set(dataBytes, 30 + nameBytes.length);
    locals.push(lh);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centrals.push(ch);

    offset += lh.length;
  }

  const cdOffset = offset;
  const cdSize = centrals.reduce((s, b) => s + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const out = new Uint8Array(cdOffset + cdSize + eocd.length);
  let pos = 0;
  for (const b of [...locals, ...centrals, eocd]) {
    out.set(b, pos);
    pos += b.length;
  }
  return out;
}

test("legacy recompute restores deductions after disable then re-enable via meta.original.findings", async () => {
  const originalFindings = [
    { rule: "Q401", severity: "issue", deduction: 5, evidence: "no screenshots", fix: "add" },
    { rule: "Q405", severity: "issue", deduction: 5, evidence: "no about", fix: "add" },
  ];
  const disabled = DEFAULT_FIREFLY_RULES.map((r) => (r.rule === "Q405" ? { ...r, enabled: false } : r));
  const afterDisable = reweightLegacyFireflyFindings(originalFindings, disabled);
  assert.equal(afterDisable.score, 80); // Q401 = 20
  assert.equal(afterDisable.findings.some((f) => f.rule === "Q405"), false);

  // Simulate recomputing again from preserved meta.original.findings instead of filtered findings.
  const afterReenable = reweightLegacyFireflyFindings(originalFindings, DEFAULT_FIREFLY_RULES);
  assert.equal(afterReenable.score, 75); // Q401 = 20 + Q405 = 5
  assert.equal(afterReenable.findings.some((f) => f.rule === "Q405" && f.deduction === 5), true);

  // Preserve Q201 severe-size deduction tier on legacy findings.
  const severeLegacy = reweightLegacyFireflyFindings(
    [{ rule: "Q201", severity: "issue", deduction: 30, evidence: ">1024 MB", fix: "shrink" }],
    DEFAULT_FIREFLY_RULES,
  );
  assert.equal(severeLegacy.score, 70);
  assert.equal(severeLegacy.findings[0]?.deduction, 30);
});

test("zip-facts preserves full paths >160 chars so distinct entries are not flagged duplicate and keeps .dll clean", async () => {
  const prefix = "assets/very/long/nested/directory/structure/".repeat(5); // >200 chars
  const archive = buildStoredZip([
    { name: "manifest.json", content: JSON.stringify({ kind: "app" }) },
    { name: `${prefix}frame-a.png`, content: "a" },
    { name: `${prefix}frame-b.png`, content: "b" },
    { name: "GameData/Managed/Assembly-CSharp.dll", content: "il" },
    { name: `${prefix}installer.dmg`, content: "dmg" },
  ]);
  const bucket = {
    async get(_key: string, opts?: { range?: { offset: number; length: number } }) {
      const start = opts?.range?.offset ?? 0;
      const len = opts?.range?.length ?? archive.length;
      const slice = archive.subarray(start, start + len);
      return {
        body: new Blob([slice]).stream(),
        async arrayBuffer() {
          return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
        },
      };
    },
  } as unknown as R2Bucket;

  const facts = await inspectZipFactsForBackfill(
    { BUCKET: bucket },
    {
      object: "pkg.gzl",
      size: archive.length,
      target: "aarch64-unknown-linux-gnu",
      tier: "lite",
      file: "pkg.gzl",
      spec: { kind: "app", description: "Valid description", screenshots: ["s"], cover: "c", license: "MIT", about: { en: "README.md" } },
      sharedJava8: false,
    },
  );
  assert.equal(facts.duplicate_entries.length, 0);
  assert.equal(facts.cross_platform_files.length, 1);
});
