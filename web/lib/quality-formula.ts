export type FormulaMode = "weighted_mean_fill_missing" | "weighted_mean_renorm";

export interface FormulaPreviewTrack {
  track: string;
  weight: number;
  missing_score: number;
  enabled: boolean;
}

/**
 * Matches PostgreSQL `round(double precision)` (IEEE-754 ties-to-even / banker's rounding)
 * so formula previews never disagree with persisted `quality_scores` at `.5` boundaries.
 */
export function roundHalfToEven(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const sign = value < 0 ? -1 : 1;
  const abs = Math.abs(value);
  const floor = Math.floor(abs);
  const frac = abs - floor;
  let rounded: number;
  if (frac < 0.5) rounded = floor;
  else if (frac > 0.5) rounded = floor + 1;
  else rounded = floor % 2 === 0 ? floor : floor + 1;
  return rounded === 0 ? 0 : sign * rounded;
}

export function previewComposite(
  mode: FormulaMode,
  tracks: readonly FormulaPreviewTrack[],
  scores: Partial<Record<string, number>>,
): { score: number | null; grade: string } {
  const active = tracks.filter((t) => t.enabled && Number.isFinite(t.weight) && t.weight > 0);
  const completed = active.filter((t) => scores[t.track] !== undefined);
  if (!active.length || !completed.length) return { score: null, grade: "—" };
  let raw: number;
  if (mode === "weighted_mean_fill_missing") {
    const denom = active.reduce((acc, t) => acc + t.weight, 0);
    const num = active.reduce((acc, t) => acc + (scores[t.track] ?? t.missing_score) * t.weight, 0);
    raw = num / denom;
  } else {
    const denom = completed.reduce((acc, t) => acc + t.weight, 0);
    const num = completed.reduce((acc, t) => acc + (scores[t.track] as number) * t.weight, 0);
    raw = num / denom;
  }
  const s = Math.max(0, Math.min(100, roundHalfToEven(raw)));
  const grade = s >= 95 ? "A+" : s >= 90 ? "A" : s >= 80 ? "B" : s >= 70 ? "C" : s >= 60 ? "D" : "F";
  return { score: s, grade };
}
