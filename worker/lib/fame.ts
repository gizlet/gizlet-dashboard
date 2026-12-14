import type { Pool } from "pg";
import type { Env } from "../env.ts";
import { isHostedKey } from "./repo.ts";

export const FAME_ACTIONS = ["download", "like", "unlike", "comment", "uncomment", "rate", "rerate", "list", "unlist", "awesome", "unawesome"] as const;
export type FameAction = (typeof FAME_ACTIONS)[number];

export type ScoredKind = "download" | "like" | "comment" | "rate" | "list" | "awesome";
export const SCORED_KINDS: readonly ScoredKind[] = ["download", "like", "comment", "rate", "list", "awesome"];

export const FAME_POINTS: Record<ScoredKind, { user: number; gizlet: number }> = {
  download: { user: 1, gizlet: 1 },
  like: { user: 1, gizlet: 5 },
  comment: { user: 2, gizlet: 10 },
  rate: { user: 1, gizlet: 0 },
  list: { user: 0, gizlet: 50 },
  awesome: { user: 0, gizlet: 100 },
};

export const ONCE_PER_GIZLET: readonly ScoredKind[] = ["list", "awesome"];
export type Outcome = "scored" | "repeat" | "not_listed" | "author" | "unclaimed" | "reply" | "no_points" | "withdrawn";
export const PENDING_OUTCOMES: readonly Outcome[] = ["not_listed", "unclaimed"];

export const TIERS = [
  { key: "graphite", name: "GRAPHITE" },
  { key: "bronze", name: "BRONZE" },
  { key: "silver", name: "SILVER" },
  { key: "gold", name: "GOLD" },
  { key: "platinum", name: "PLATINUM" },
  { key: "blackgold", name: "BLACK GOLD" },
  { key: "prism", name: "PRISM" },
] as const;

export const DEFAULT_THRESHOLDS = [0, 100, 300, 800, 2000, 5000, 10000];
export const DAY_MS = 24 * 60 * 60 * 1000;
export const LOG_DAYS = 30;
export const GRACE_DAYS = 30;
export const SETTLE_AFTER_MS = 30 * 60 * 1000;
export const JUDGE_BUDGET = 100;
export const CRON_JUDGE_BUDGET = 150;

export const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const windowStart = (now = Date.now()) => now - LOG_DAYS * DAY_MS;

export function parseThresholds(json: string | null | undefined): number[] {
  try {
    const v = JSON.parse(json ?? "") as unknown;
    if (
      Array.isArray(v) &&
      v.length === TIERS.length &&
      v.every((n, i) => Number.isSafeInteger(n) && (i === 0 ? n === 0 : n > (v[i - 1] as number)))
    ) {
      return v as number[];
    }
  } catch {}
  return DEFAULT_THRESHOLDS;
}

export function validateThresholds(v: unknown): number[] | null {
  if (
    !Array.isArray(v) ||
    v.length !== TIERS.length ||
    !v.every((n, i) => typeof n === "number" && Number.isSafeInteger(n) && (i === 0 ? n === 0 : n > (v[i - 1] as number)))
  ) {
    return null;
  }
  return v as number[];
}

export function tierIndex(fame: number, thresholds: number[]): number {
  let idx = 0;
  thresholds.forEach((min, i) => {
    if (fame >= min) idx = i;
  });
  return idx;
}

export function recordKey(season: number, kind: ScoredKind, repo: string, userId: string | null): string {
  return ONCE_PER_GIZLET.includes(kind) ? `${repo}:${kind}` : `s${season}:${userId}:${repo}:${kind}`;
}

export function judge(input: { action: FameAction; listed: boolean; userId: string | null; author: boolean | null; reply?: boolean }): { outcome: Outcome; kind?: ScoredKind } {
  if (!(SCORED_KINDS as readonly string[]).includes(input.action)) return { outcome: "no_points" };
  const kind = input.action as ScoredKind;
  if (kind === "comment" && input.reply) return { outcome: "reply" };
  if (!input.listed) return { outcome: "not_listed" };
  if (ONCE_PER_GIZLET.includes(kind)) return { outcome: "scored", kind };
  if (!input.userId) return { outcome: "unclaimed" };
  if (input.author) return { outcome: "author" };
  return { outcome: "scored", kind };
}

export interface SeasonRow {
  number: number;
  started_at: number;
  ends_at: number | null;
  tiers: string;
  backfilled_at: number | null;
  settled_at: number | null;
  purged_at: number | null;
}

export interface Actor {
  id: string;
  name: string | null;
  image: string | null;
  github: string | null;
  handle: string | null;
}

export interface NewEvent {
  action: FameAction;
  repo: string;
  actor: Actor | null;
  deviceId?: string | null;
  detail?: Record<string, unknown>;
  author?: boolean | null;
  reply?: boolean;
  at?: number;
}

export interface GizletState {
  repo: string;
  owner: string;
  visibility: string;
  publish: number;
  kind: string;
}

export const isListed = (g: Pick<GizletState, "visibility" | "publish" | "kind">) =>
  g.visibility === "listed" && g.publish !== 0 && g.kind !== "runtime";

const FLAME = `fame_base
  + coalesce((SELECT sum(sg.fame) FROM fame_season_gizlets sg JOIN seasons s ON s.number = sg.season WHERE sg.repo = gizlets.repo AND s.settled_at IS NOT NULL), 0)
  + coalesce((SELECT sum(r.gizlet_points) FROM fame_records r JOIN seasons s ON s.number = r.season WHERE r.repo = gizlets.repo AND s.settled_at IS NULL), 0)`;

const STILL_SHOWN =
  "EXISTS (SELECT 1 FROM gizlets shown WHERE shown.repo = fame_records.repo AND shown.visibility NOT IN ('unpublished', 'blocked') AND shown.kind != 'runtime')";

const recountFlame = (env: Pick<Env, "DB">, repo: string) =>
  env.DB.prepare(`UPDATE gizlets SET flame = ${FLAME} WHERE repo = ?`).bind(repo);

export const listingState = (env: Pick<Env, "DB">, repo: string) =>
  env.DB.prepare("SELECT repo, owner, visibility, publish, kind FROM gizlets WHERE repo = ?").bind(repo).first<GizletState>();

export async function listSeasons(env: Pick<Env, "DB">): Promise<SeasonRow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM seasons ORDER BY number").all<SeasonRow>();
  return results;
}

export function seasonAt(seasons: SeasonRow[], now: number): SeasonRow {
  let found = seasons[0]!;
  for (const s of seasons) if (s.started_at <= now) found = s;
  return found;
}

export const seasonJson = (s: SeasonRow, now = Date.now()) => ({
  number: s.number,
  started_at: new Date(s.started_at).toISOString(),
  ends_at: s.ends_at === null ? null : new Date(s.ends_at).toISOString(),
  current: s.started_at <= now && (s.ends_at === null || s.ends_at > now),
  settled: s.settled_at !== null,
  backfilled_at: s.backfilled_at ? new Date(s.backfilled_at).toISOString() : null,
  purged_at: s.purged_at ? new Date(s.purged_at).toISOString() : null,
  tiers: parseThresholds(s.tiers),
});

function recordValues(season: SeasonRow, kind: ScoredKind, g: { repo: string; owner: string }, userId: string | null, eventId: number | null, day: string, now: number) {
  const points = FAME_POINTS[kind];
  const once = kind === "list" || kind === "awesome";
  return [recordKey(season.number, kind, g.repo, userId), season.number, kind, g.repo, g.owner.toLowerCase(), once ? null : userId, once ? 0 : points.user, points.gizlet, eventId, day, now];
}

function recordStatement(env: Pick<Env, "DB">, season: SeasonRow, kind: ScoredKind, g: GizletState, userId: string | null, eventId: number | null, day: string, now: number, judgedFor: number | null = null) {
  return env.DB.prepare(
    `INSERT INTO fame_records (key, season, kind, repo, owner, user_id, user_points, gizlet_points, event_id, day, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, coalesce(?9, last_insert_rowid()), ?10, ?11
      WHERE ?12 IS NULL OR EXISTS (SELECT 1 FROM fame_verdicts WHERE event_id = ?12 AND user_id IS ?13)
     ON CONFLICT (key) DO NOTHING`,
  ).bind(...recordValues(season, kind, g, userId, eventId, day, now), judgedFor, userId);
}

const ROWS_PER_STATEMENT = 400;
function insertRows(env: Pick<Env, "DB">, insert: string, rows: unknown[][], tail = ""): D1PreparedStatement[] {
  if (!rows.length) return [];
  const values = rows[0]!.map((_, i) => `json_extract(value, '$[${i}]')`).join(", ");
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_STATEMENT) {
    stmts.push(env.DB.prepare(`${insert} SELECT ${values} FROM json_each(?) WHERE true ${tail}`).bind(JSON.stringify(rows.slice(i, i + ROWS_PER_STATEMENT))));
  }
  return stmts;
}

export async function recordEvent(env: Pick<Env, "DB">, e: NewEvent): Promise<Outcome | null> {
  const g = await listingState(env, e.repo);
  if (!g) return null;
  const seasons = await listSeasons(env);
  if (!seasons.length) return null;
  const now = e.at ?? Date.now();
  const season = seasonAt(seasons, now);
  const actor = e.actor;
  const author = e.author ?? null;
  const verdict = judge({ action: e.action, listed: isListed(g), userId: actor?.id ?? null, author, reply: e.reply });
  const key = verdict.kind ? recordKey(season.number, verdict.kind, g.repo, actor?.id ?? null) : "";
  const insert = env.DB.prepare(
    `INSERT INTO fame_events (created_at, user_id, device_id, repo, action, detail, author, outcome, user_name, user_image, user_github, user_handle)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, CASE WHEN ?8 = 'scored' AND EXISTS (SELECT 1 FROM fame_records WHERE key = ?13) THEN 'repeat' ELSE ?8 END, ?9, ?10, ?11, ?12)
     RETURNING outcome`,
  ).bind(
    now,
    actor?.id ?? null,
    e.deviceId ?? null,
    g.repo,
    e.action,
    JSON.stringify(e.detail ?? {}),
    author === null ? null : author ? 1 : 0,
    verdict.outcome,
    actor?.name?.slice(0, 80) ?? null,
    actor?.image ?? null,
    actor?.github ?? null,
    actor?.handle ?? null,
    key,
  );
  if (!verdict.kind) {
    const row = await insert.first<{ outcome: Outcome }>();
    return row?.outcome ?? verdict.outcome;
  }
  const [written] = await env.DB.batch<{ outcome: Outcome }>([
    insert,
    recordStatement(env, season, verdict.kind, g, actor?.id ?? null, null, dayOf(now), now),
    recountFlame(env, g.repo),
  ]);
  return written?.results[0]?.outcome ?? verdict.outcome;
}

export function logEvent(env: Pick<Env, "DB">, ctx: { waitUntil(p: Promise<unknown>): void }, e: NewEvent): void {
  ctx.waitUntil(recordEvent(env, e).catch((err: unknown) => console.error("fame event failed", e.action, e.repo, err)));
}

export type AuthorCheck = (user: { id: string; githubLogin?: string | null }, repo: string) => Promise<boolean>;

/** Local + cached author check (checks hosted owner, GitHub owner match, and fame_authors cache). */
export function localAuthorCheck(env: Pick<Env, "DB">): AuthorCheck {
  return async (user, repo) => {
    if (isHostedKey(repo)) {
      const h = await env.DB.prepare("SELECT owner_user_id FROM hosted_gizlets WHERE repo = ?").bind(repo).first<{ owner_user_id: string }>();
      return h?.owner_user_id === user.id;
    }
    const g = await env.DB.prepare("SELECT owner FROM gizlets WHERE repo = ?").bind(repo).first<{ owner: string }>();
    if (!g) return false;
    if (user.githubLogin && user.githubLogin.toLowerCase() === g.owner.toLowerCase()) return true;
    const known = await env.DB.prepare("SELECT developer FROM fame_authors WHERE repo = ? AND user_id = ?").bind(repo, user.id).first<{ developer: number }>();
    return known?.developer === 1;
  };
}

interface EventRow {
  id: number;
  created_at: number;
  user_id: string | null;
  device_id: string | null;
  repo: string;
  action: FameAction;
  detail: string;
  author: number | null;
  outcome: Outcome;
  user_github: string | null;
  v_user_id: string | null;
  v_author: number | null;
  v_outcome: Outcome | null;
}

const EVENT_COLUMNS = "e.*, v.user_id AS v_user_id, v.author AS v_author, v.outcome AS v_outcome";
const PENDING = PENDING_OUTCOMES.map((o) => `'${o}'`).join(", ");
const creditDay = (season: SeasonRow, at: number, now: number) => dayOf(at >= season.started_at ? at : now);

const parseDetail = (s: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

async function stillThere(env: Pick<Env, "DB">, e: EventRow, userId: string | null): Promise<boolean> {
  if (e.action === "awesome") return Boolean(await env.DB.prepare("SELECT 1 FROM marks WHERE repo = ? AND mark = 'awesome'").bind(e.repo).first());
  if (userId === null) return true;
  if (e.action === "like") return Boolean(await env.DB.prepare("SELECT 1 FROM likes WHERE repo = ? AND user_id = ?").bind(e.repo, userId).first());
  if (e.action === "rate") return Boolean(await env.DB.prepare("SELECT 1 FROM ratings WHERE repo = ? AND user_id = ?").bind(e.repo, userId).first());
  if (e.action === "comment") {
    const id = parseDetail(e.detail).comment_id;
    return typeof id === "number" && Boolean(await env.DB.prepare("SELECT 1 FROM comments WHERE id = ? AND deleted_at IS NULL").bind(id).first());
  }
  return true;
}

async function rejudge(
  env: Pick<Env, "DB">,
  rows: EventRow[],
  userFor: (e: EventRow) => string | null,
  authorFor: (e: EventRow, userId: string) => Promise<boolean>,
): Promise<number> {
  if (!rows.length) return 0;
  const seasons = await listSeasons(env);
  if (!seasons.length) return 0;
  const now = Date.now();
  const season = seasonAt(seasons, now);
  const states = new Map<string, GizletState | null>();
  let scored = 0;
  for (const e of rows) {
    if (!states.has(e.repo)) states.set(e.repo, await listingState(env, e.repo));
    const g = states.get(e.repo);
    if (!g) continue;
    const userId = e.user_id ?? e.v_user_id ?? userFor(e);
    const known = e.author ?? e.v_author;
    const author = userId === null ? null : known !== null ? known === 1 : await authorFor(e, userId);
    const detail = parseDetail(e.detail);
    let verdict = judge({ action: e.action, listed: isListed(g), userId, author, reply: e.action === "comment" && detail.parent_id != null });
    if (verdict.kind && !(await stillThere(env, e, userId))) verdict = { outcome: "withdrawn" };
    const before = e.v_outcome ?? e.outcome;
    if (!verdict.kind && verdict.outcome === before && (e.v_user_id ?? e.user_id) === userId) continue;
    const key = verdict.kind ? recordKey(season.number, verdict.kind, g.repo, userId) : "";
    const writeVerdict = env.DB.prepare(
      `INSERT INTO fame_verdicts (event_id, user_id, author, outcome, judged_at)
       VALUES (?1, ?2, ?3, CASE WHEN ?4 = 'scored' AND EXISTS (SELECT 1 FROM fame_records WHERE key = ?5) THEN 'repeat' ELSE ?4 END, ?6)
       ON CONFLICT (event_id) DO UPDATE SET user_id = excluded.user_id, author = excluded.author, outcome = excluded.outcome, judged_at = excluded.judged_at
         WHERE fame_verdicts.user_id IS NULL OR fame_verdicts.user_id = excluded.user_id
       RETURNING outcome`,
    ).bind(e.id, userId, author === null ? null : author ? 1 : 0, verdict.outcome, key, now);
    if (!verdict.kind) {
      await writeVerdict.run();
      continue;
    }
    const [written] = await env.DB.batch<{ outcome: Outcome }>([
      writeVerdict,
      recordStatement(env, season, verdict.kind, g, userId, e.id, creditDay(season, e.created_at, now), now, e.id),
      recountFlame(env, g.repo),
    ]);
    if (written?.results[0]?.outcome === "scored") scored++;
  }
  return scored;
}

type Work = { kind: "gizlet"; repo: string } | { kind: "device"; deviceId: string; userId: string };
const workKey = (w: Work) => (w.kind === "gizlet" ? [w.kind, w.repo, ""] : [w.kind, w.deviceId, w.userId]);

async function judgeWork(env: Pick<Env, "DB">, work: Work, from: number, budget: number, authorFor: AuthorCheck): Promise<{ judged: number; scored: number }> {
  const now = Date.now();
  const query =
    work.kind === "gizlet"
      ? env.DB.prepare(
          `SELECT ${EVENT_COLUMNS} FROM fame_events e LEFT JOIN fame_verdicts v ON v.event_id = e.id
            WHERE e.repo = ?1 AND e.created_at > ?2 AND e.id > ?3 AND coalesce(v.outcome, e.outcome) IN (${PENDING})
              AND NOT (e.user_id IS NULL AND v.user_id IS NULL AND e.action = 'download')
            ORDER BY e.id LIMIT ?4`,
        )
      : env.DB.prepare(
          `SELECT ${EVENT_COLUMNS} FROM fame_events e LEFT JOIN fame_verdicts v ON v.event_id = e.id
            WHERE e.device_id = ?1 AND e.user_id IS NULL AND v.user_id IS NULL AND e.created_at > ?2 AND e.id > ?3 ORDER BY e.id LIMIT ?4`,
        );
  const target = work.kind === "gizlet" ? work.repo : work.deviceId;
  const judgeAgain = (rows: EventRow[]) =>
    work.kind === "gizlet"
      ? rejudge(env, rows, () => null, (e, userId) => authorFor({ id: userId, githubLogin: e.user_id === userId ? e.user_github : null }, e.repo))
      : rejudge(env, rows, () => work.userId, (e) => authorFor({ id: work.userId }, e.repo));
  const [kind, key, userId] = workKey(work);
  const save = (after: number) =>
    env.DB.prepare(
      `INSERT INTO fame_pending (kind, target, user_id, after_id, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (kind, target, user_id) DO UPDATE SET after_id = excluded.after_id`,
    ).bind(kind, key, userId, after, now).run();

  await save(from);
  let after = from;
  let judged = 0;
  let scored = 0;
  let done = false;
  while (!done && judged < budget) {
    const size = Math.min(500, budget - judged);
    const { results } = await query.bind(target, windowStart(now), after, size).all<EventRow>();
    scored += await judgeAgain(results);
    judged += results.length;
    if (results.length) after = results[results.length - 1]!.id;
    done = results.length < size;
    if (!done) await save(after);
  }
  if (done) {
    await env.DB.prepare("DELETE FROM fame_pending WHERE kind = ? AND target = ? AND user_id = ? AND created_at <= ?")
      .bind(kind, key, userId, now)
      .run();
  }
  return { judged, scored };
}

export async function noteListing(env: Pick<Env, "DB">, repo: string, before: GizletState | null, actor: Actor | null, authorFor: AuthorCheck): Promise<void> {
  const after = await listingState(env, repo);
  if (!before || !after || isListed(before) === isListed(after)) return;
  const listed = isListed(after);
  await recordEvent(env, { action: listed ? "list" : "unlist", repo, actor, detail: { from: before.visibility, to: after.visibility } });
  if (listed) await judgeWork(env, { kind: "gizlet", repo }, 0, JUDGE_BUDGET, authorFor);
}

async function judgePending(env: Pick<Env, "DB">, authorFor: AuthorCheck): Promise<number> {
  const { results } = await env.DB.prepare("SELECT kind, target, user_id, after_id FROM fame_pending WHERE kind IN ('gizlet', 'device') ORDER BY created_at LIMIT 20")
    .all<{ kind: string; target: string; user_id: string; after_id: number }>();
  let left = CRON_JUDGE_BUDGET;
  for (const row of results) {
    if (left <= 0) break;
    const work: Work = row.kind === "gizlet" ? { kind: "gizlet", repo: row.target } : { kind: "device", deviceId: row.target, userId: row.user_id };
    left -= (await judgeWork(env, work, row.after_id, left, authorFor)).judged;
  }
  return CRON_JUDGE_BUDGET - left;
}

const readyToSettle = (s: SeasonRow, now: number) =>
  s.settled_at === null && s.ends_at !== null && s.ends_at <= now - SETTLE_AFTER_MS && (s.number !== 0 || s.backfilled_at !== null);

async function settleSeason(env: Pick<Env, "DB">, pool: Pool, season: SeasonRow): Promise<void> {
  const thresholds = parseThresholds(season.tiers);
  type SettleRow = { user_id: string; hosted_by: string | null; owner: string; repo: string; day: string; p: number; dl: number; lk: number; cm: number; rt: number };
  const [users, owners, gizlets] = await env.DB.batch<SettleRow>([
    env.DB.prepare("SELECT user_id, day, sum(user_points) AS p, sum(kind = 'download') AS dl FROM fame_records WHERE season = ? AND user_id IS NOT NULL GROUP BY user_id, day").bind(season.number),
    env.DB.prepare(
      `SELECT h.owner_user_id AS hosted_by, fame_records.owner, day, sum(gizlet_points) AS p, sum(kind = 'download') AS dl, sum(kind = 'like') AS lk
         FROM fame_records LEFT JOIN hosted_gizlets h ON h.repo = fame_records.repo
        WHERE season = ? AND ${STILL_SHOWN} GROUP BY h.owner_user_id, fame_records.owner, day`,
    ).bind(season.number),
    env.DB.prepare(
      `SELECT repo, owner, day, sum(gizlet_points) AS p, sum(kind = 'download') AS dl, sum(kind = 'like') AS lk, sum(kind = 'comment') AS cm, sum(kind = 'rate') AS rt
         FROM fame_records WHERE season = ? GROUP BY repo, owner, day`,
    ).bind(season.number),
  ]);
  type Person = { fame: number; own: number; crafted: number; daily: Record<string, number>; collected: number; crafted_downloads: number; crafted_likes: number; login: string | null };
  const people = new Map<string, Person>();
  const person = (id: string) => {
    let p = people.get(id);
    if (!p) people.set(id, (p = { fame: 0, own: 0, crafted: 0, daily: {}, collected: 0, crafted_downloads: 0, crafted_likes: 0, login: null }));
    return p;
  };
  for (const r of users!.results) {
    const p = person(r.user_id);
    p.own += r.p;
    p.fame += r.p;
    p.collected += r.dl;
    p.daily[r.day] = (p.daily[r.day] ?? 0) + r.p;
  }
  const logins = [...new Set(owners!.results.flatMap((r) => (r.hosted_by ? [] : [r.owner.toLowerCase()])))];
  const hostIds = [...new Set(owners!.results.flatMap((r) => (r.hosted_by ? [r.hosted_by] : [])))];
  const [accounts, hosts] = await Promise.all([
    logins.length
      ? pool.query<{ id: string; login: string }>(`SELECT id, lower("githubLogin") AS login FROM "user" WHERE lower("githubLogin") = ANY($1::text[])`, [logins]).then((r) => new Map(r.rows.map((x) => [x.login, x.id])))
      : Promise.resolve(new Map<string, string>()),
    hostIds.length
      ? pool.query<{ id: string }>(`SELECT id FROM "user" WHERE id = ANY($1::text[])`, [hostIds]).then((r) => new Set(r.rows.map((x) => x.id)))
      : Promise.resolve(new Set<string>()),
  ]);
  for (const r of owners!.results) {
    const id = r.hosted_by ? (hosts.has(r.hosted_by) ? r.hosted_by : null) : accounts.get(r.owner.toLowerCase());
    if (!id) continue;
    const p = person(id);
    if (!r.hosted_by) p.login = r.owner;
    p.crafted += r.p;
    p.fame += r.p;
    p.crafted_downloads += r.dl;
    p.crafted_likes += r.lk;
    p.daily[r.day] = (p.daily[r.day] ?? 0) + r.p;
  }
  const works = new Map<string, { owner: string; fame: number; downloads: number; likes: number; comments: number; ratings: number; daily: Record<string, number> }>();
  for (const r of gizlets!.results) {
    let w = works.get(r.repo);
    if (!w) works.set(r.repo, (w = { owner: r.owner, fame: 0, downloads: 0, likes: 0, comments: 0, ratings: 0, daily: {} }));
    w.fame += r.p;
    w.downloads += r.dl;
    w.likes += r.lk;
    w.comments += r.cm;
    w.ratings += r.rt;
    w.daily[r.day] = (w.daily[r.day] ?? 0) + r.p;
  }
  await env.DB.batch([
    ...insertRows(
      env,
      "INSERT OR REPLACE INTO fame_season_users (season, user_id, github_login, fame, own, crafted, tier, daily, collected, crafted_downloads, crafted_likes)",
      [...people].map(([id, p]) => [season.number, id, p.login, p.fame, p.own, p.crafted, tierIndex(p.fame, thresholds), JSON.stringify(p.daily), p.collected, p.crafted_downloads, p.crafted_likes]),
    ),
    ...insertRows(
      env,
      "INSERT OR REPLACE INTO fame_season_gizlets (season, repo, owner, fame, downloads, likes, comments, ratings, daily)",
      [...works].map(([repo, w]) => [season.number, repo, w.owner, w.fame, w.downloads, w.likes, w.comments, w.ratings, JSON.stringify(w.daily)]),
    ),
    env.DB.prepare("UPDATE seasons SET settled_at = ? WHERE number = ? AND settled_at IS NULL").bind(Date.now(), season.number),
    env.DB.prepare(`UPDATE gizlets SET flame = ${FLAME} WHERE repo IN (SELECT DISTINCT repo FROM fame_records WHERE season = ?)`).bind(season.number),
  ]);
}

export async function maintainFame(
  env: Pick<Env, "DB">,
  pool: Pool | null,
): Promise<{ backfilled: boolean; judged: number; settled: number[]; purged: number[]; forgot: number }> {
  const now = Date.now();
  const authorFor = localAuthorCheck(env);
  const judged = await judgePending(env, authorFor);
  const seasons = await listSeasons(env);
  const settled: number[] = [];
  for (const s of pool ? seasons : []) {
    if (readyToSettle(s, now)) {
      await settleSeason(env, pool!, s);
      settled.push(s.number);
    }
  }
  const purged: number[] = [];
  for (const s of settled.length ? await listSeasons(env) : seasons) {
    if (s.settled_at !== null && s.purged_at === null && s.settled_at <= now - GRACE_DAYS * DAY_MS) {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM fame_records WHERE season = ? AND kind NOT IN ('list', 'awesome')").bind(s.number),
        env.DB.prepare("UPDATE seasons SET purged_at = ? WHERE number = ?").bind(now, s.number),
      ]);
      purged.push(s.number);
    }
  }
  const [forgot] = await env.DB.batch([
    env.DB.prepare("DELETE FROM fame_events WHERE created_at <= ?").bind(windowStart(now)),
    env.DB.prepare("DELETE FROM fame_verdicts WHERE NOT EXISTS (SELECT 1 FROM fame_events e WHERE e.id = fame_verdicts.event_id)"),
    env.DB.prepare("DELETE FROM fame_authors WHERE checked_at <= ?").bind(now - 7 * DAY_MS),
    env.DB.prepare("UPDATE fame_cards SET rendering_at = NULL WHERE rendering_at <= ?").bind(now - 5 * 60 * 1000),
  ]);
  return { backfilled: false, judged, settled, purged, forgot: forgot?.meta.changes ?? 0 };
}

export async function scheduleSeason(
  env: Pick<Env, "DB">,
  number: number,
  startsAt: number,
  tiers: number[] | null,
): Promise<"ok" | "not_next" | "started" | "too_early" | "too_late"> {
  const seasons = await listSeasons(env);
  if (!seasons.length) return "not_next";
  const newest = seasons[seasons.length - 1]!;
  const existing = seasons.find((s) => s.number === number);
  const now = Date.now();
  if (existing && existing.started_at <= now) return "started";
  if (!existing && number !== newest.number + 1) return "not_next";
  const previous = seasons.find((s) => s.number === number - 1);
  if (!previous || startsAt <= Math.max(previous.started_at, now)) return "too_early";
  const following = seasons.find((s) => s.number === number + 1);
  if (following && startsAt >= following.started_at) return "too_late";
  const json = JSON.stringify(tiers ?? parseThresholds(existing?.tiers ?? previous.tiers));
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO seasons (number, started_at, tiers) VALUES (?1, ?2, ?3) ON CONFLICT (number) DO UPDATE SET started_at = excluded.started_at, tiers = excluded.tiers",
    ).bind(number, startsAt, json),
    env.DB.prepare("UPDATE seasons SET ends_at = ? WHERE number = ?").bind(startsAt, number - 1),
  ]);
  return "ok";
}
