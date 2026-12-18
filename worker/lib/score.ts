import { pgWrite, type PgEnv, type PgExecutor } from "./pg.ts";

export type Mark = "scanned";
export const MARKS: readonly Mark[] = ["scanned"];

const PRIOR_STARS = 3;
const PRIOR_VOTES = 5;

export function downloadPoints(downloads: number): number {
  return 25 * Math.min(1, Math.log10(1 + Math.max(0, downloads)) / 4);
}

export const SCORE_SQL = `CAST(round(LEAST(100.0, GREATEST(0.0,
    50.0 * ((${PRIOR_STARS * PRIOR_VOTES}.0 + x.s) / (${PRIOR_VOTES}.0 + x.n) - 1.0) / 4.0
    + x.dl
    + 15.0 * (CASE WHEN x.ready_tag IS NULL THEN 0.0 WHEN x.warnings = 0 THEN 1.0 ELSE 0.5 END)
    + CASE WHEN x.scanned THEN 10.0 ELSE 0.0 END))) AS integer)`;

export function ratingAverage(count: number, sum: number): number | null {
  return count ? Math.round((sum / count) * 100) / 100 : null;
}

export const RESCORE_SQL = `
  UPDATE gizlets SET rating_count = x.n, rating_sum = x.s, score = ${SCORE_SQL},
     marks = CASE WHEN x.scanned THEN ARRAY['scanned']::text[] ELSE ARRAY[]::text[] END
   FROM (
     SELECT g.repo,
            (SELECT count(*)::integer FROM ratings WHERE repo = g.repo) AS n,
            (SELECT COALESCE(sum(stars), 0)::integer FROM ratings WHERE repo = g.repo) AS s,
            r.tag AS ready_tag,
            jsonb_array_length(COALESCE(r.warnings, '[]'::jsonb)) AS warnings,
            COALESCE(r.scan = 'clean', false) AS scanned,
            25.0 * LEAST(1.0, log(10.0, 1.0 + GREATEST(0, g.downloads + COALESCE((SELECT sum(delta)::bigint FROM download_counters WHERE repo = g.repo), 0))::numeric)::double precision / 4.0) AS dl
       FROM gizlets g
       LEFT JOIN releases r ON r.repo = g.repo AND r.tag = g.latest_tag AND r.status = 'ready'
      WHERE g.repo = $1
   ) AS x
  WHERE gizlets.repo = x.repo`;

export async function rescore(env: PgEnv, repo: string, exec?: PgExecutor): Promise<void> {
  const db = exec ?? pgWrite(env);
  await db.query(RESCORE_SQL, [repo]);
}
