import type { Env } from "../env.ts";
import { clearTakedown } from "./dmca.ts";
import { listingState, localAuthorCheck, noteListing, type Actor } from "./fame.ts";
import { asJson, markExploreFacetsDirty, pgWrite, queryAll, queryExec, queryOne, toMs, withTransaction, type PgEnv, type PgExecutor } from "./pg.ts";
import { assetsPrefix, deletePrefix, packagesPrefix, pruneRevisions, TAINTED_LINEAGE_CTE } from "./r2.ts";
import { rescore } from "./score.ts";

export type Visibility = "published" | "listed" | "unpublished" | "blocked";
export const VISIBILITIES: readonly Visibility[] = ["published", "listed", "unpublished", "blocked"];
export const isBlocked = (v: string) => v === "blocked";

export interface GizletRow {
  repo: string;
  owner: string;
  name_repo: string;
  repository_id: number | null;
  app_id: string;
  name: string;
  names: Record<string, string> | string;
  description: string | null;
  descriptions: Record<string, string> | string;
  kind: string;
  category: string;
  platform: string | null;
  tags: string[] | string;
  color: string | null;
  license: string | null;
  icon: string | null;
  cover: string | null;
  latest_tag: string | null;
  stable_tag: string | null;
  previous_stable_tag: string | null;
  version: string | null;
  targets: string[] | string;
  tiers: string[] | string;
  downloads: number;
  visibility: Visibility;
  visibility_reason: string | null;
  visibility_locked: boolean;
  publish: boolean;
  awesome: boolean;
  hero: boolean;
  requires_local_assets?: boolean;
  web_play: boolean;
  background: string[] | string;
  permissions?: string[] | string;
  private: boolean;
  app_package_limit_bytes?: string | number | null;
  marks: string[] | string;
  rating_count: number;
  rating_sum: number;
  score: number;
  like_count: number;
  comment_count: number;
  flame: number;
  takedown_kind: string | null;
  takedown_reference: string | null;
  takedown_claimant: string | null;
  takedown_at: Date | string | number | null;
  created_at: Date | string | number;
  updated_at: Date | string | number;
  checked_at: Date | string | number;
}

export interface ReleaseRow {
  repo: string;
  tag: string;
  version: string;
  status: "pending" | "mirroring" | "checking" | "scanning" | "quarantined" | "ready" | "failed";
  source?: string;
  revision: number;
  error: string | null;
  warnings: string[] | string;
  spec_json: Record<string, unknown> | string;
  mirrored: boolean;
  published_at: Date | string | number;
  updated_at: Date | string | number;
  scan: "clean" | "review" | "infected" | null;
  scan_report: Record<string, unknown> | string | null;
  repository_id: number | null;
  stable_checked_revision?: number | null;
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

export function parseJson<T>(raw: unknown, fallback: T): T {
  return asJson<T>(raw, fallback);
}

export function dlUrl(env: Pick<Env, "DL_ORIGIN">, repo: string, tag: string, file: string): string {
  return `${env.DL_ORIGIN}/${repo}/${encodeURIComponent(tag)}/${file.split("/").map(encodeURIComponent).join("/")}`;
}

async function updateAutoVisibility(env: PgEnv, repo: string): Promise<void> {
  const pool = pgWrite(env);
  const newestReady = await queryOne<{ tag: string; warnings: unknown }>(
    pool,
    "SELECT tag, warnings FROM releases WHERE repo = $1 AND status = 'ready' ORDER BY published_at DESC LIMIT 1",
    [repo],
  );
  let reason = "no release has passed its checks yet";
  if (newestReady) {
    const warnings = parseJson<string[]>(newestReady.warnings, []);
    reason = warnings.length ? `${newestReady.tag}: ${warnings.join("; ")}` : AWAITING_APPROVAL;
  }
  await queryExec(
    pool,
    "UPDATE gizlets SET visibility = 'published', visibility_reason = $1 WHERE repo = $2 AND NOT visibility_locked",
    [reason, repo],
  );
}

export async function setVisibility(
  env: PgEnv & Pick<Env, "BUCKET">,
  repo: string,
  visibility: Visibility | "auto",
  reason: string | null,
  { keepBlocked = false, actor = null }: { keepBlocked?: boolean; actor?: Actor | null } = {},
): Promise<boolean> {
  const pool = pgWrite(env);
  const unblocked = keepBlocked ? " AND visibility <> 'blocked'" : "";
  const noActiveTakedown =
    keepBlocked && (visibility === "auto" || visibility === "published" || visibility === "listed")
      ? " AND NOT EXISTS (SELECT 1 FROM takedowns t WHERE t.repo = gizlets.repo AND t.reversed_at IS NULL)"
      : "";
  const target = await queryOne<{ repo: string; owner: string }>(pool, "SELECT repo, owner FROM gizlets WHERE repo = $1", [repo]);
  if (!target) return false;
  const before = await listingState(env, repo);

  if (visibility === "auto") {
    const changes = await queryExec(
      pool,
      `UPDATE gizlets SET visibility_locked = false WHERE repo = $1${unblocked}${noActiveTakedown}`,
      [repo],
    );
    if (!changes) return false;
    await clearTakedown(env, target, reason);
    await updateAutoVisibility(env, repo);
    await rescore(env, repo);
    await markExploreFacetsDirty(env).catch(() => {});
    await noteListing(env, repo, before, actor, localAuthorCheck(env)).catch((e) => console.error("noteListing failed", repo, e));
    return true;
  }

  const changes = await queryExec(
    pool,
    `UPDATE gizlets SET visibility = $1, visibility_reason = $2, visibility_locked = true WHERE repo = $3${unblocked}${noActiveTakedown}`,
    [visibility, reason, repo],
  );
  if (!changes) return false;

  if (visibility === "blocked") {
    await deletePrefix(env, `${repo}/`);
    await deletePrefix(env, `hosted/${repo}/`);
    await withTransaction(env, async (client) => {
      await client.query("UPDATE hosted_blobs SET complete = false, verified = false, upload_id = NULL WHERE repo = $1", [repo]);
      await client.query("DELETE FROM hosted_blob_parts WHERE repo = $1", [repo]);
    });
  }
  if (visibility === "published" || visibility === "listed") {
    await clearTakedown(env, target, reason);
  }
  await markExploreFacetsDirty(env).catch(() => {});
  await noteListing(env, repo, before, actor, localAuthorCheck(env)).catch((e) => console.error("noteListing failed", repo, e));
  return true;
}

export type SetGizletAwesomeResult =
  | { status: "ok"; before: boolean; changed: boolean; gizlet: GizletRow }
  | { status: "not_found" }
  | { status: "runtime" }
  | { status: "requires_local_assets" };

/** Toggle `public.gizlets.awesome` atomically without touching `marks`, `score`, or `fame_records`. */
export async function setGizletAwesome(
  env: PgEnv,
  repo: string,
  awesome: boolean,
): Promise<SetGizletAwesomeResult> {
  const result = await withTransaction<SetGizletAwesomeResult>(env, async (client) => {
    const existing = await queryOne<GizletRow>(client, "SELECT * FROM gizlets WHERE repo = $1 FOR UPDATE", [repo]);
    if (!existing) return { status: "not_found" };
    if (existing.kind === "runtime") return { status: "runtime" };
    if (awesome && Boolean(existing.requires_local_assets)) return { status: "requires_local_assets" };
    const before = Boolean(existing.awesome);
    if (before === awesome) {
      return { status: "ok", before, changed: false, gizlet: existing };
    }
    const updated = (await queryOne<GizletRow>(
      client,
      "UPDATE gizlets SET awesome = $1 WHERE repo = $2 RETURNING *",
      [awesome, repo],
    ))!;
    return { status: "ok", before, changed: true, gizlet: updated };
  });
  if (result.status === "ok" && result.changed) {
    await markExploreFacetsDirty(env).catch(() => {});
  }
  return result;
}

export type SetGizletHeroResult = SetGizletAwesomeResult;

/** Toggle `public.gizlets.hero` atomically without touching `awesome`, `marks`, `score`, or `fame_records`. */
export async function setGizletHero(
  env: PgEnv,
  repo: string,
  hero: boolean,
): Promise<SetGizletHeroResult> {
  const result = await withTransaction<SetGizletHeroResult>(env, async (client) => {
    const existing = await queryOne<GizletRow>(client, "SELECT * FROM gizlets WHERE repo = $1 FOR UPDATE", [repo]);
    if (!existing) return { status: "not_found" };
    if (existing.kind === "runtime") return { status: "runtime" };
    if (hero && Boolean(existing.requires_local_assets)) return { status: "requires_local_assets" };
    const before = Boolean(existing.hero);
    if (before === hero) {
      return { status: "ok", before, changed: false, gizlet: existing };
    }
    const updated = (await queryOne<GizletRow>(
      client,
      "UPDATE gizlets SET hero = $1 WHERE repo = $2 RETURNING *",
      [hero, repo],
    ))!;
    return { status: "ok", before, changed: true, gizlet: updated };
  });
  if (result.status === "ok" && result.changed) {
    await markExploreFacetsDirty(env).catch(() => {});
  }
  return result;
}

export async function deleteGizlet(env: PgEnv & Pick<Env, "BUCKET">, repo: string): Promise<boolean> {
  const pool = pgWrite(env);
  await queryExec(
    pool,
    "INSERT INTO deleted_gizlets (repo) SELECT repo FROM gizlets WHERE repo = $1 ON CONFLICT (repo) DO NOTHING",
    [repo],
  );
  const deleted = await queryOne<{ purged_at: Date | string | null }>(pool, "SELECT purged_at FROM deleted_gizlets WHERE repo = $1", [repo]);
  if (!deleted) return false;
  if (!deleted.purged_at) {
    await deletePrefix(env, `${repo}/`);
    await deletePrefix(env, `hosted/${repo}/`);
    await queryExec(pool, "UPDATE deleted_gizlets SET purged_at = $1 WHERE repo = $2", [new Date(), repo]);
  }
  await markExploreFacetsDirty(env).catch(() => {});
  return true;
}

/** Requeue a release onto the shared gizlet-mirror Queue (bumping revision and resetting status to pending). */
export async function requeueRelease(
  env: PgEnv & Pick<Env, "MIRROR">,
  repo: string,
  tag: string,
): Promise<ReleaseRow | null> {
  const nowDate = new Date();
  const updated = await withTransaction(env, async (client) => {
    // Canonical lock order matching scan/rescan/completeScan: release:ptr:<repo> -> gizlets -> releases.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`release:ptr:${repo}`]);
    await client.query("SELECT 1 FROM gizlets WHERE repo = $1 FOR NO KEY UPDATE", [repo]);
    const rel = await queryOne<ReleaseRow>(
      client,
      `UPDATE releases
          SET status = 'pending', error = NULL, mirrored = false, scan = NULL, scan_report = NULL, updated_at = $1, revision = revision + 1
        WHERE repo = $2 AND tag = $3 RETURNING *`,
      [nowDate, repo, tag],
    );
    if (!rel) return null;
    await client.query("UPDATE packages SET revision = $1 WHERE repo = $2 AND tag = $3", [rel.revision, repo, tag]);
    await rescore(env, repo, client);
    return rel;
  });
  if (!updated) return null;
  await markExploreFacetsDirty(env).catch(() => {});
  await env.MIRROR.send({ repo, tag, revision: updated.revision });
  return updated;
}

const INFECTED_PACKAGES = `EXISTS (
  SELECT 1 FROM packages p WHERE p.repo = releases.repo AND p.tag = releases.tag AND p.revision = releases.revision AND p.sha256 IN (SELECT sha256 FROM infected)
) OR EXISTS (
  SELECT 1 FROM release_assets a WHERE a.repo = releases.repo AND a.tag = releases.tag AND a.revision = releases.revision AND a.sha256 IN (SELECT sha256 FROM infected)
) OR EXISTS (
  SELECT 1 FROM package_lineage l WHERE l.repo = releases.repo AND l.tag = releases.tag AND l.source_sha256 IN (SELECT sha256 FROM infected)
)`;

/**
 * Record an infected malware scan report: quarantine all releases sharing any tainted package hash,
 * delete infected package objects and hosted blobs from R2, roll back stable_tag if affected, and rescore.
 */
export async function reportInfected(
  env: PgEnv & Pick<Env, "BUCKET" | "MIRROR">,
  job: { repo: string; tag: string; revision: number },
  reportJson: string,
  errorText: string,
): Promise<{ matched: boolean; affected: { repo: string; tag: string; revision: number }[]; quarantinedCount: number }> {
  const nowDate = new Date();
  const { marked, failed } = await withTransaction(env, async (client) => {
    // Share the global exclusive infection lock with gizlet's mirror/setStableTag transitions.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('infected:global', 0))");
    const m = await queryAll<{ repo: string; tag: string; revision: number }>(
      client,
      `UPDATE releases SET scan = 'infected', scan_report = $1::jsonb, status = 'failed', error = $2, updated_at = $3
        WHERE repo = $4 AND tag = $5 AND revision = $6
       RETURNING repo, tag, revision`,
      [reportJson, errorText, nowDate, job.repo, job.tag, job.revision],
    );
    if (m.length === 0) {
      return { marked: m, failed: [] as { repo: string; tag: string; revision: number }[] };
    }
    await client.query(
      `${TAINTED_LINEAGE_CTE}
       INSERT INTO infected (sha256, repo, tag, error, created_at)
       SELECT sha256, $1, $2, $4, $5
         FROM tainted
       ON CONFLICT (sha256) DO NOTHING`,
      [job.repo, job.tag, job.revision, errorText, nowDate],
    );
    const f = await queryAll<{ repo: string; tag: string; revision: number }>(
      client,
      `UPDATE releases SET status = 'failed', error = $1, updated_at = $2
        WHERE status <> 'failed'
          AND (${INFECTED_PACKAGES})
       RETURNING repo, tag, revision`,
      [errorText, nowDate],
    );
    return { marked: m, failed: f };
  });

  if (marked.length === 0) {
    return { matched: false, affected: [], quarantinedCount: 0 };
  }

  const affectedMap = new Map<string, { repo: string; tag: string; revision: number }>();
  for (const row of [...marked, ...failed]) {
    affectedMap.set(`${row.repo}\0${row.tag}`, row);
  }
  const affected = [...affectedMap.values()];

  const pool = pgWrite(env);
  // Purge infected hosted blobs immediately from R2 and mark incomplete
  const blobs = await queryAll<{ repo: string; sha256: string; object: string }>(
    pool,
    "SELECT repo, sha256, object FROM hosted_blobs WHERE sha256 IN (SELECT sha256 FROM infected)",
  );
  if (blobs.length) {
    await env.BUCKET.delete(blobs.map((b) => b.object)).catch(() => {});
    await withTransaction(env, async (client) => {
      await client.query("UPDATE hosted_blobs SET complete = false, verified = false, upload_id = NULL WHERE sha256 IN (SELECT sha256 FROM infected)");
      await client.query("DELETE FROM hosted_blob_parts WHERE sha256 IN (SELECT sha256 FROM infected)");
    });
  }

  // Delete mirrored package & asset prefixes (plus recorded release_assets objects), roll back stable_tag if broken, and rescore each affected repo
  const assetObjs = await queryAll<{ object: string }>(
    pool,
    `SELECT a.object FROM release_assets a
      WHERE a.object IS NOT NULL
        AND (a.sha256 IN (SELECT sha256 FROM infected)
             OR (a.repo, a.tag, a.revision) IN (
               SELECT u.repo, u.tag, u.revision
                 FROM unnest($1::text[], $2::text[], $3::integer[]) AS u(repo, tag, revision)
             ))`,
    [affected.map((a) => a.repo), affected.map((a) => a.tag), affected.map((a) => a.revision)],
  );
  if (assetObjs.length) {
    await env.BUCKET.delete([...new Set(assetObjs.map((a) => a.object))]).catch(() => {});
  }

  const repos = [...new Set(affected.map((a) => a.repo))];
  for (const item of affected) {
    await deletePrefix(env, packagesPrefix(item.repo, item.tag, item.revision)).catch(() => {});
    await deletePrefix(env, assetsPrefix(item.repo, item.tag, item.revision)).catch(() => {});
    await pruneRevisions(env, item.repo, item.tag, item.revision).catch(() => {});
  }

  for (const repo of repos) {
    const g = await queryOne<{ stable_tag: string | null; previous_stable_tag: string | null; latest_tag: string | null }>(
      pool,
      "SELECT stable_tag, previous_stable_tag, latest_tag FROM gizlets WHERE repo = $1",
      [repo],
    );
    if (!g) continue;
    const ready = await queryAll<{ tag: string; version: string }>(
      pool,
      "SELECT tag, version FROM releases WHERE repo = $1 AND status = 'ready' ORDER BY published_at DESC",
      [repo],
    );
    const readySet = new Set(ready.map((r) => r.tag));
    let nextStable = g.stable_tag;
    let nextPrev = g.previous_stable_tag && readySet.has(g.previous_stable_tag) ? g.previous_stable_tag : null;
    if (nextStable && !readySet.has(nextStable)) {
      nextStable = nextPrev;
      nextPrev = null;
    }
    const nextLatest = (nextStable ? ready.find((r) => r.tag === nextStable) : undefined) ?? ready[0] ?? null;
    await queryExec(
      pool,
      "UPDATE gizlets SET stable_tag = $1, previous_stable_tag = $2, latest_tag = $3, version = $4 WHERE repo = $5",
      [nextStable, nextPrev, nextLatest?.tag ?? null, nextLatest?.version ?? null, repo],
    );
    await rescore(env, repo);
  }

  await markExploreFacetsDirty(env).catch(() => {});
  return { matched: true, affected, quarantinedCount: affected.length };
}

/** Compare versions by SemVer precedence (matching gizlet/src/schema.ts). */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const s = v.replace(/^v/, "").split("+", 1)[0]!;
    const dash = s.indexOf("-");
    const core = dash < 0 ? s : s.slice(0, dash);
    return {
      core: core.split(".").map((x) => Number.parseInt(x, 10) || 0),
      pre: dash < 0 ? null : s.slice(dash + 1).split("."),
    };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i++) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (!x.pre || !y.pre) return x.pre === y.pre ? 0 : x.pre ? -1 : 1;
  const numeric = /^\d+$/;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    if (p === q) continue;
    const pn = numeric.test(p);
    const qn = numeric.test(q);
    if (pn && qn) return Math.sign(Number(p) - Number(q)) || (p < q ? -1 : 1);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export function channelOf(version: string): "stable" | "dev" {
  return version.replace(/^v/, "").split("+", 1)[0]!.includes("-") ? "dev" : "stable";
}

/**
 * Advance `gizlets.stable_tag` (for newer GitHub stable releases) and recompute `gizlets.latest_tag` /
 * `version` after a quarantined or scanning release transitions to `ready` via staff override.
 * Caller must already hold `infected:global` (shared), `release:ptr:<repo>`, `gizlets FOR UPDATE`,
 * and `releases FOR UPDATE` in the same transaction.
 */
export async function promoteReadyRelease(
  tx: PgExecutor,
  repo: string,
  tag: string,
  revision: number,
): Promise<void> {
  const [g, rel] = await Promise.all([
    queryOne<{
      stable_tag: string | null;
      previous_stable_tag: string | null;
      latest_tag: string | null;
      visibility: string;
    }>(tx, "SELECT stable_tag, previous_stable_tag, latest_tag, visibility FROM gizlets WHERE repo = $1", [repo]),
    queryOne<{
      tag: string;
      version: string;
      status: string;
      source: string | null;
      mirrored: boolean;
      published_at: Date | string;
      stable_checked_revision: number | null;
    }>(
      tx,
      "SELECT tag, version, status, source, mirrored, published_at, stable_checked_revision FROM releases WHERE repo = $1 AND tag = $2 AND revision = $3",
      [repo, tag, revision],
    ),
  ]);
  if (!g || !rel || rel.status !== "ready" || isBlocked(g.visibility)) return;

  let nextStable = g.stable_tag;
  let nextPrev = g.previous_stable_tag;

  if (rel.stable_checked_revision !== revision) {
    if ((rel.source ?? "github") === "github" && channelOf(rel.version) === "stable" && Boolean(rel.mirrored)) {
      let shouldAdvance = true;
      let curStableReady = false;
      if (g.stable_tag === tag) {
        shouldAdvance = false;
      } else if (g.stable_tag) {
        const cur = await queryOne<{ version: string; status: string }>(
          tx,
          "SELECT version, status FROM releases WHERE repo = $1 AND tag = $2",
          [repo, g.stable_tag],
        );
        curStableReady = Boolean(cur && cur.status === "ready");
        if (curStableReady && compareVersions(rel.version, cur!.version) <= 0) {
          shouldAdvance = false;
        }
      }
      if (shouldAdvance) {
        nextPrev = g.stable_tag && curStableReady && g.stable_tag !== tag ? g.stable_tag : nextPrev;
        nextStable = tag;
      }
    }
    await tx.query(
      "UPDATE releases SET stable_checked_revision = $1 WHERE repo = $2 AND tag = $3 AND revision = $1",
      [revision, repo, tag],
    );
  }

  const ready = await queryAll<{ tag: string; version: string; published_at: Date | string }>(
    tx,
    "SELECT tag, version, published_at FROM releases WHERE repo = $1 AND status = 'ready'",
    [repo],
  );
  ready.sort((a, b) => compareVersions(b.version, a.version) || toMs(b.published_at) - toMs(a.published_at));
  const stableReady = nextStable ? ready.find((r) => r.tag === nextStable) : undefined;
  const shown = stableReady ?? ready[0] ?? null;
  if (!shown) return;

  await tx.query(
    `UPDATE gizlets
        SET stable_tag = $1,
            previous_stable_tag = $2,
            latest_tag = $3,
            version = $4,
            updated_at = CASE WHEN latest_tag IS NOT DISTINCT FROM $3 THEN updated_at ELSE $5 END
      WHERE repo = $6`,
    [nextStable, nextPrev, shown.tag, shown.version, shown.published_at, repo],
  );
}
