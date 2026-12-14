import type { Env } from "../env.ts";

export type Mark = "awesome" | "scanned";
export const MARKS: readonly Mark[] = ["awesome", "scanned"];
export const ADMIN_MARKS: readonly Mark[] = ["awesome"];

const PRIOR_STARS = 3;
const PRIOR_VOTES = 5;

export function downloadPoints(downloads: number): number {
  return 25 * Math.min(1, Math.log10(1 + Math.max(0, downloads)) / 4);
}

export const SCORE_SQL = `CAST(round(min(100, max(0,
    40 * ((${PRIOR_STARS * PRIOR_VOTES} + x.s) / (${PRIOR_VOTES}.0 + x.n) - 1) / 4
    + x.dl
    + 15 * (CASE WHEN x.ready_tag IS NULL THEN 0 WHEN x.warnings = 0 THEN 1 ELSE 0.5 END)
    + 10 * x.scanned + 10 * x.awesome))) AS INTEGER)`;

export function ratingAverage(count: number, sum: number): number | null {
  return count ? Math.round((sum / count) * 100) / 100 : null;
}

export async function rescore(env: Pick<Env, "DB">, repo: string): Promise<void> {
  const g = await env.DB.prepare("SELECT downloads FROM gizlets WHERE repo = ?")
    .bind(repo)
    .first<{ downloads: number }>();
  if (!g) return;
  await rescoreStatement(env, repo, g.downloads).run();
}

export function rescoreStatement(env: Pick<Env, "DB">, repo: string, downloads: number) {
  return env.DB.prepare(
    `UPDATE gizlets SET rating_count = x.n, rating_sum = x.s, score = ${SCORE_SQL},
       marks = CASE WHEN x.awesome AND x.scanned THEN '["awesome","scanned"]' WHEN x.awesome THEN '["awesome"]'
                    WHEN x.scanned THEN '["scanned"]' ELSE '[]' END
     FROM (SELECT g.repo,
             (SELECT count(*) FROM ratings WHERE repo = g.repo) AS n,
             (SELECT coalesce(sum(stars), 0) FROM ratings WHERE repo = g.repo) AS s,
             r.tag AS ready_tag,
             json_array_length(coalesce(r.warnings, '[]')) AS warnings,
             coalesce(r.scan = 'clean', 0) AS scanned,
             EXISTS (SELECT 1 FROM marks WHERE repo = g.repo AND mark = 'awesome') AS awesome,
             ?2 AS dl
           FROM gizlets g LEFT JOIN releases r ON r.repo = g.repo AND r.tag = g.latest_tag AND r.status = 'ready'
          WHERE g.repo = ?1) AS x
     WHERE gizlets.repo = x.repo`,
  ).bind(repo, downloadPoints(downloads));
}
