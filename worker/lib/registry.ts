import type { Env } from "../env.ts";
import { clearTakedown } from "./dmca.ts";
import { listingState, localAuthorCheck, logEvent, noteListing, type Actor } from "./fame.ts";
import { deletePrefix, packagesPrefix, pruneRevisions, TAINTED_LINEAGE_CTE } from "./r2.ts";
import { rescore } from "./score.ts";

export type Visibility = "published" | "listed" | "unpublished" | "blocked";
export const VISIBILITIES: readonly Visibility[] = ["published", "listed", "unpublished", "blocked"];
export const isRemoved = (v: string) => v === "unpublished" || v === "blocked";

export interface GizletRow {
  repo: string;
  owner: string;
  name_repo: string;
  repository_id: number | null;
  app_id: string;
  name: string;
  names: string;
  description: string | null;
  descriptions: string;
  kind: string;
  category: string;
  platform: string | null;
  tags: string;
  color: string | null;
  license: string | null;
  icon: string | null;
  cover: string | null;
  latest_tag: string | null;
  stable_tag: string | null;
  previous_stable_tag: string | null;
  version: string | null;
  targets: string;
  tiers: string;
  downloads: number;
  visibility: Visibility;
  visibility_reason: string | null;
  visibility_locked: number;
  publish: number;
  web_play: number;
  background: string;
  private: number;
  marks: string;
  rating_count: number;
  rating_sum: number;
  score: number;
  like_count: number;
  comment_count: number;
  flame: number;
  takedown_kind: string | null;
  takedown_reference: string | null;
  takedown_claimant: string | null;
  takedown_at: number | null;
  created_at: number;
  updated_at: number;
  checked_at: number;
}

export interface ReleaseRow {
  repo: string;
  tag: string;
  version: string;
  status: "pending" | "mirroring" | "checking" | "ready" | "failed";
  source?: string;
  revision: number;
  error: string | null;
  warnings: string;
  spec_json: string;
  mirrored: number;
  published_at: number;
  updated_at: number;
  scan: "clean" | "infected" | null;
  scan_report: string | null;
  repository_id: number | null;
}

export interface PackageRow {
  repo: string;
  tag: string;
  file: string;
  target: string;
  tier: string;
  entry: string;
  size: number | null;
  sha256: string | null;
  object: string | null;
  revision: number;
}

export const AWAITING_APPROVAL = "awaiting editorial approval";

export function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function dlUrl(env: Pick<Env, "DL_ORIGIN">, repo: string, tag: string, file: string): string {
  return `${env.DL_ORIGIN}/${repo}/${encodeURIComponent(tag)}/${file.split("/").map(encodeURIComponent).join("/")}`;
}

async function updateAutoVisibility(env: Pick<Env, "DB">, repo: string): Promise<void> {
  const newestReady = await env.DB.prepare(
    "SELECT tag, warnings FROM releases WHERE repo = ? AND status = 'ready' ORDER BY published_at DESC LIMIT 1",
  )
    .bind(repo)
    .first<{ tag: string; warnings: string }>();
  let reason = "no release has passed its checks yet";
  if (newestReady) {
    const warnings = parseJson<string[]>(newestReady.warnings, []);
    reason = warnings.length ? `${newestReady.tag}: ${warnings.join("; ")}` : AWAITING_APPROVAL;
  }
  await env.DB.prepare(
    "UPDATE gizlets SET visibility = 'published', visibility_reason = ? WHERE repo = ? AND visibility_locked = 0",
  )
    .bind(reason, repo)
    .run();
}

export async function setVisibility(
  env: Pick<Env, "DB" | "BUCKET">,
  repo: string,
  visibility: Visibility | "auto",
  reason: string | null,
  { keepBlocked = false, actor = null }: { keepBlocked?: boolean; actor?: Actor | null } = {},
): Promise<boolean> {
  const unblocked = keepBlocked ? " AND visibility != 'blocked'" : "";
  const noActiveTakedown =
    keepBlocked && (visibility === "auto" || visibility === "published" || visibility === "listed")
      ? " AND NOT EXISTS (SELECT 1 FROM takedowns t WHERE t.repo = gizlets.repo AND t.reversed_at IS NULL)"
      : "";
  const target = await env.DB.prepare("SELECT repo, owner FROM gizlets WHERE repo = ?")
    .bind(repo)
    .first<{ repo: string; owner: string }>();
  if (!target) return false;
  const before = await listingState(env, repo);

  if (visibility === "auto") {
    const res = await env.DB.prepare(`UPDATE gizlets SET visibility_locked = 0 WHERE repo = ?${unblocked}${noActiveTakedown}`)
      .bind(repo)
      .run();
    if (!res.meta.changes) return false;
    await clearTakedown(env, target, reason);
    await updateAutoVisibility(env, repo);
    await rescore(env, repo);
    await noteListing(env, repo, before, actor, localAuthorCheck(env)).catch((e) => console.error("noteListing failed", repo, e));
    return true;
  }

  const res = await env.DB.prepare(
    `UPDATE gizlets SET visibility = ?, visibility_reason = ?, visibility_locked = 1 WHERE repo = ?${unblocked}${noActiveTakedown}`,
  )
    .bind(visibility, reason, repo)
    .run();
  if (!res.meta.changes) return false;

  if (visibility === "blocked") {
    await deletePrefix(env, `${repo}/`);
    await deletePrefix(env, `hosted/${repo}/`);
    await env.DB.batch([
      env.DB.prepare("UPDATE hosted_blobs SET complete = 0, verified = 0, upload_id = NULL WHERE repo = ?").bind(repo),
      env.DB.prepare("DELETE FROM hosted_blob_parts WHERE repo = ?").bind(repo),
    ]);
  }
  if (visibility === "published" || visibility === "listed") {
    await clearTakedown(env, target, reason);
  }
  await noteListing(env, repo, before, actor, localAuthorCheck(env)).catch((e) => console.error("noteListing failed", repo, e));
  return true;
}

export async function deleteGizlet(env: Pick<Env, "DB" | "BUCKET">, repo: string): Promise<boolean> {
  await env.DB.prepare("INSERT OR IGNORE INTO deleted_gizlets (repo) SELECT repo FROM gizlets WHERE repo = ?").bind(repo).run();
  const deleted = await env.DB.prepare("SELECT purged_at FROM deleted_gizlets WHERE repo = ?")
    .bind(repo)
    .first<{ purged_at: number }>();
  if (!deleted) return false;
  if (!deleted.purged_at) {
    await deletePrefix(env, `${repo}/`);
    await deletePrefix(env, `hosted/${repo}/`);
    await env.DB.prepare("UPDATE deleted_gizlets SET purged_at = ? WHERE repo = ?").bind(Date.now(), repo).run();
  }
  return true;
}

export async function markAwesome(
  env: Pick<Env, "DB">,
  ctx: { waitUntil(p: Promise<unknown>): void },
  repo: string,
  on: boolean,
  note: string | null,
  actor: Actor | null,
): Promise<{ changed: boolean; marks: string[]; score: number } | null> {
  const had = Boolean(
    await env.DB.prepare("SELECT 1 FROM marks WHERE repo = ? AND mark = 'awesome'").bind(repo).first(),
  );
  if (on) {
    await env.DB.prepare(
      `INSERT INTO marks (repo, mark, note, created_at) VALUES (?, 'awesome', ?, ?)
       ON CONFLICT (repo, mark) DO UPDATE SET note = excluded.note`,
    )
      .bind(repo, note, Date.now())
      .run();
  } else {
    await env.DB.prepare("DELETE FROM marks WHERE repo = ? AND mark = 'awesome'").bind(repo).run();
  }
  await rescore(env, repo);
  const g = await env.DB.prepare("SELECT marks, score FROM gizlets WHERE repo = ?")
    .bind(repo)
    .first<{ marks: string; score: number }>();
  if (!g) return null;
  if (had !== on) {
    logEvent(env, ctx, {
      action: on ? "awesome" : "unawesome",
      repo,
      actor,
      detail: on && note ? { note } : {},
    });
  }
  return { changed: had !== on, marks: parseJson<string[]>(g.marks, []), score: g.score };
}

/** Requeue a release onto the shared gizlet-mirror Queue (bumping revision and resetting status to pending). */
export async function requeueRelease(
  env: Pick<Env, "DB" | "MIRROR">,
  repo: string,
  tag: string,
): Promise<ReleaseRow | null> {
  const now = Date.now();
  const updated = await env.DB.prepare(
    `UPDATE releases
        SET status = 'pending', error = NULL, mirrored = 0, scan = NULL, scan_report = NULL, updated_at = ?, revision = revision + 1
      WHERE repo = ? AND tag = ? RETURNING *`,
  )
    .bind(now, repo, tag)
    .first<ReleaseRow>();
  if (!updated) return null;
  await env.DB.prepare("UPDATE packages SET revision = ? WHERE repo = ? AND tag = ?")
    .bind(updated.revision, repo, tag)
    .run();
  await rescore(env, repo);
  await env.MIRROR.send({ repo, tag, revision: updated.revision });
  return updated;
}

const INFECTED_PACKAGES = `EXISTS (
  SELECT 1 FROM packages p WHERE p.repo = releases.repo AND p.tag = releases.tag AND p.revision = releases.revision AND p.sha256 IN (SELECT sha256 FROM infected)
) OR EXISTS (
  SELECT 1 FROM package_lineage l WHERE l.repo = releases.repo AND l.tag = releases.tag AND l.source_sha256 IN (SELECT sha256 FROM infected)
)`;

/**
 * Record an infected malware scan report: quarantine all releases sharing any tainted package hash,
 * delete infected package objects and hosted blobs from R2, roll back stable_tag if affected, and rescore.
 */
export async function reportInfected(
  env: Pick<Env, "DB" | "BUCKET" | "MIRROR">,
  job: { repo: string; tag: string; revision: number },
  reportJson: string,
  errorText: string,
): Promise<{ matched: boolean; affected: { repo: string; tag: string; revision: number }[]; quarantinedCount: number }> {
  const now = Date.now();
  const [marked, , failed] = await env.DB.batch<{ repo: string; tag: string; revision: number }>([
    env.DB.prepare(
      "UPDATE releases SET scan = 'infected', scan_report = ?, status = 'failed', error = ?, updated_at = ? WHERE repo = ? AND tag = ? AND revision = ? RETURNING repo, tag, revision",
    ).bind(reportJson, errorText, now, job.repo, job.tag, job.revision),
    env.DB.prepare(
      `${TAINTED_LINEAGE_CTE}
       INSERT OR IGNORE INTO infected (sha256, repo, tag, error, created_at)
       SELECT sha256, ?1, ?2, ?4, ?5
         FROM tainted
        WHERE EXISTS (SELECT 1 FROM releases WHERE repo = ?1 AND tag = ?2 AND revision = ?3 AND scan = 'infected')`,
    ).bind(job.repo, job.tag, job.revision, errorText, now),
    env.DB.prepare(
      `UPDATE releases SET status = 'failed', error = ?1, updated_at = ?2
        WHERE status != 'failed'
          AND EXISTS (SELECT 1 FROM releases WHERE repo = ?3 AND tag = ?4 AND revision = ?5 AND scan = 'infected')
          AND (${INFECTED_PACKAGES})
       RETURNING repo, tag, revision`,
    ).bind(errorText, now, job.repo, job.tag, job.revision),
  ]);

  if ((marked?.results?.length ?? 0) === 0) {
    return { matched: false, affected: [], quarantinedCount: 0 };
  }

  const affectedMap = new Map<string, { repo: string; tag: string; revision: number }>();
  for (const row of [...(marked?.results ?? []), ...(failed?.results ?? [])]) {
    affectedMap.set(`${row.repo}\0${row.tag}`, row);
  }
  const affected = [...affectedMap.values()];

  // Purge infected hosted blobs immediately from R2 and mark incomplete
  const { results: blobs } = await env.DB.prepare(
    "SELECT repo, sha256, object FROM hosted_blobs WHERE sha256 IN (SELECT sha256 FROM infected)",
  ).all<{ repo: string; sha256: string; object: string }>();
  if (blobs.length) {
    await env.BUCKET.delete(blobs.map((b) => b.object)).catch(() => {});
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE hosted_blobs SET complete = 0, verified = 0, upload_id = NULL WHERE sha256 IN (SELECT sha256 FROM infected)",
      ),
      env.DB.prepare("DELETE FROM hosted_blob_parts WHERE sha256 IN (SELECT sha256 FROM infected)"),
    ]);
  }

  // Delete mirrored package prefixes, roll back stable_tag if broken, and rescore each affected repo
  const repos = [...new Set(affected.map((a) => a.repo))];
  for (const item of affected) {
    await deletePrefix(env, packagesPrefix(item.repo, item.tag, item.revision)).catch(() => {});
    await pruneRevisions(env, item.repo, item.tag, item.revision).catch(() => {});
  }

  for (const repo of repos) {
    const g = await env.DB.prepare("SELECT stable_tag, previous_stable_tag, latest_tag FROM gizlets WHERE repo = ?")
      .bind(repo)
      .first<{ stable_tag: string | null; previous_stable_tag: string | null; latest_tag: string | null }>();
    if (!g) continue;
    const { results: ready } = await env.DB.prepare(
      "SELECT tag, version FROM releases WHERE repo = ? AND status = 'ready' ORDER BY published_at DESC",
    )
      .bind(repo)
      .all<{ tag: string; version: string }>();
    const readySet = new Set(ready.map((r) => r.tag));
    let nextStable = g.stable_tag;
    let nextPrev = g.previous_stable_tag && readySet.has(g.previous_stable_tag) ? g.previous_stable_tag : null;
    if (nextStable && !readySet.has(nextStable)) {
      nextStable = nextPrev;
      nextPrev = null;
    }
    const nextLatest = (nextStable ? ready.find((r) => r.tag === nextStable) : undefined) ?? ready[0] ?? null;
    await env.DB.prepare(
      "UPDATE gizlets SET stable_tag = ?, previous_stable_tag = ?, latest_tag = ?, version = ? WHERE repo = ?",
    )
      .bind(nextStable, nextPrev, nextLatest?.tag ?? null, nextLatest?.version ?? null, repo)
      .run();
    await rescore(env, repo);
  }

  return { matched: true, affected, quarantinedCount: affected.length };
}
