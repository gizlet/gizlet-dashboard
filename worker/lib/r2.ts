import type { Env } from "../env.ts";

export const packagesRoot = (repo: string, tag: string) => `${repo}/${tag}/packages/`;
export const packagesPrefix = (repo: string, tag: string, revision: number) => `${packagesRoot(repo, tag)}r${revision}/`;
export const assetsRoot = (repo: string, tag: string) => `${repo}/${tag}/assets/`;
export const assetsPrefix = (repo: string, tag: string, revision: number) => `${assetsRoot(repo, tag)}r${revision}/`;

export async function deletePrefix(env: Pick<Env, "BUCKET">, prefix: string): Promise<void> {
  for (;;) {
    const list = await env.BUCKET.list({ prefix });
    if (!list.objects.length) return;
    await env.BUCKET.delete(list.objects.map((o) => o.key));
    if (!list.truncated) return;
  }
}

export async function pruneRevisions(env: Pick<Env, "BUCKET">, repo: string, tag: string, revision: number): Promise<void> {
  for (const root of [packagesRoot(repo, tag), `${repo}/${tag}/assets/`, `${repo}/${tag}/device/`, `${repo}/${tag}/web/`]) {
    const old: string[] = [];
    let cursor: string | undefined;
    do {
      const list = await env.BUCKET.list({ prefix: root, delimiter: "/", cursor });
      for (const prefix of list.delimitedPrefixes) {
        const n = Number(/^r(\d+)\/$/.exec(prefix.slice(root.length))?.[1]);
        if (Number.isSafeInteger(n) && n < revision) old.push(prefix);
      }
      cursor = list.truncated ? list.cursor : undefined;
    } while (cursor);
    for (const prefix of old) await deletePrefix(env, prefix);
  }
}

export const TAINTED_LINEAGE_CTE = `WITH RECURSIVE
  edges(a, b) AS (
    SELECT p.sha256, l.source_sha256 FROM packages p
      JOIN releases r ON r.repo = p.repo AND r.tag = p.tag AND r.revision = p.revision
      JOIN package_lineage l ON l.repo = r.repo AND l.tag = r.tag
     WHERE p.sha256 IS NOT NULL
    UNION
    SELECT l.source_sha256, p.sha256 FROM packages p
      JOIN releases r ON r.repo = p.repo AND r.tag = p.tag AND r.revision = p.revision
      JOIN package_lineage l ON l.repo = r.repo AND l.tag = r.tag
     WHERE p.sha256 IS NOT NULL
  ),
  tainted(sha256) AS (
    SELECT sha256 FROM packages WHERE repo = $1 AND tag = $2 AND revision = $3 AND sha256 IS NOT NULL
    UNION
    SELECT sha256 FROM release_assets WHERE repo = $1 AND tag = $2 AND revision = $3 AND sha256 IS NOT NULL
    UNION
    SELECT source_sha256 FROM package_lineage WHERE repo = $1 AND tag = $2
    UNION
    SELECT e.b FROM tainted t JOIN edges e ON e.a = t.sha256
  )`;
