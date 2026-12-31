import assert from "node:assert/strict";
import test from "node:test";
import { previewComposite, roundHalfToEven } from "../../web/lib/quality-formula.ts";

test("roundHalfToEven matches PostgreSQL round(double precision) at half-point boundaries", () => {
  assert.equal(roundHalfToEven(94.5), 94);
  assert.equal(roundHalfToEven(95.5), 96);
  assert.equal(roundHalfToEven(72.5), 72);
  assert.equal(roundHalfToEven(73.5), 74);
  assert.equal(roundHalfToEven(59.4), 59);
  assert.equal(roundHalfToEven(59.6), 60);
  assert.equal(roundHalfToEven(0.5), 0);
  assert.equal(roundHalfToEven(1.5), 2);
});

test("previewComposite matches PostgreSQL quality_scores on half-point ties and fill-missing vs renorm modes", () => {
  // Exact Codex regression case: Firefly 95 + missing Deep AI 94 (equal weights, Device Perf disabled)
  // Average is 94.5 -> Postgres round(94.5::double precision) = 94 (A), not 95 (A+).
  const tieTracks = [
    { track: "firefly", weight: 0.5, missing_score: 50, enabled: true },
    { track: "deep_ai", weight: 0.5, missing_score: 94, enabled: true },
    { track: "device_perf", weight: 0.2, missing_score: 50, enabled: false },
  ];
  assert.deepEqual(previewComposite("weighted_mean_fill_missing", tieTracks, { firefly: 95 }), { score: 94, grade: "A" });

  // Odd tie rounds up to even: (96 + 95) / 2 = 95.5 -> 96 (A+).
  assert.deepEqual(previewComposite("weighted_mean_fill_missing", tieTracks, { firefly: 96, deep_ai: 95 }), { score: 96, grade: "A+" });

  // Default 0.2 / 0.4 / 0.4 with missing_score = 50.
  const defaults = [
    { track: "firefly", weight: 0.2, missing_score: 50, enabled: true },
    { track: "deep_ai", weight: 0.4, missing_score: 50, enabled: true },
    { track: "device_perf", weight: 0.4, missing_score: 50, enabled: true },
  ];
  assert.deepEqual(previewComposite("weighted_mean_fill_missing", defaults, {}), { score: null, grade: "—" });
  assert.deepEqual(previewComposite("weighted_mean_fill_missing", defaults, { firefly: 95 }), { score: 59, grade: "F" });
  assert.deepEqual(previewComposite("weighted_mean_fill_missing", defaults, { firefly: 95, deep_ai: 90 }), { score: 75, grade: "C" });
  assert.deepEqual(previewComposite("weighted_mean_fill_missing", defaults, { firefly: 95, deep_ai: 90, device_perf: 95 }), { score: 93, grade: "A" });
  assert.deepEqual(previewComposite("weighted_mean_fill_missing", defaults, { firefly: 95, deep_ai: 20 }), { score: 47, grade: "F" });
  assert.deepEqual(previewComposite("weighted_mean_renorm", defaults, { firefly: 95 }), { score: 95, grade: "A+" });
});
