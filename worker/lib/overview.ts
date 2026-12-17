export const OVERVIEW_RANGE_DAYS = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
} as const;

export type OverviewRange = keyof typeof OVERVIEW_RANGE_DAYS;

export interface UtcDayWindow {
  startMs: number;
  startIso: string;
  days: string[];
}

const DAY_MS = 86_400_000;

export function parseOverviewRange(raw: string | undefined): { range: OverviewRange; days: number } {
  if (raw && raw in OVERVIEW_RANGE_DAYS) {
    const range = raw as OverviewRange;
    return { range, days: OVERVIEW_RANGE_DAYS[range] };
  }
  return { range: "30d", days: OVERVIEW_RANGE_DAYS["30d"] };
}

/**
 * Compute `days` consecutive UTC calendar days ending on the UTC date of `nowMs`,
 * aligned to inclusive UTC midnight (`startMs` / `startIso`) of the first day.
 */
export function utcDayWindow(nowMs: number, days: number): UtcDayWindow {
  const safeDays = Math.max(1, Math.trunc(days));
  const now = new Date(nowMs);
  const todayUtcStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const startMs = todayUtcStartMs - (safeDays - 1) * DAY_MS;
  const list: string[] = [];
  for (let i = 0; i < safeDays; i++) {
    list.push(new Date(startMs + i * DAY_MS).toISOString().slice(0, 10));
  }
  return {
    startMs,
    startIso: new Date(startMs).toISOString(),
    days: list,
  };
}

export function fillDailySeries<TRow extends { day: string }, TPoint extends { day: string }>(
  days: readonly string[],
  rows: readonly TRow[],
  mapRow: (day: string, row: TRow | undefined) => TPoint,
): TPoint[] {
  const byDay = new Map<string, TRow>();
  for (const row of rows) {
    byDay.set(row.day, row);
  }
  return days.map((day) => mapRow(day, byDay.get(day)));
}
