/**
 * Unified request-scoped Postgres access for Gizlet Dashboard over Cloudflare Hyperdrive (and PGlite locally).
 *
 * Uses uncached `HYPERDRIVE` for strong consistency across `public.*` (shared with gizlet/gizlet)
 * and `dashboard.*` (owned exclusively by gizlet/gizlet-dashboard).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Pool, types, type PoolClient, type QueryResultRow } from "pg";
import type { Waiter } from "../env.ts";

// Parse Postgres int8 (OID 20: count(*), size, downloads, repository_id, IDENTITY id) as JS number.
types.setTypeParser(20, (value: string) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new RangeError(`Postgres int8 out of safe JS integer range: ${value}`);
  return n;
});

export interface PgEnv {
  HYPERDRIVE: Hyperdrive;
  DEV_HOST_OVERRIDE?: string;
}

export type PgExecutor = Pick<Pool, "query">;

interface RequestPools {
  env: PgEnv;
  write?: Pool;
  pending: Promise<unknown>[];
  closed: boolean;
}

const scopeStorage = new AsyncLocalStorage<RequestPools>();
const testPools = new WeakMap<object, Pool>();

/** Attach an in-memory PGlite-backed Pool to an `env` object for unit tests. */
export function attachTestPool<E extends object>(env: E, pool: Pool): E {
  testPools.set(env, pool);
  return env;
}

function makePool(env: PgEnv, connectionString: string): Pool {
  const max = env.DEV_HOST_OVERRIDE === "1" ? 1 : 4;
  return new Pool({ connectionString, max });
}

/** Strong-consistency pool (`HYPERDRIVE`, caching disabled). */
export function pgWrite(env: PgEnv): Pool {
  const test = testPools.get(env);
  if (test) return test;
  const scope = scopeStorage.getStore();
  if (scope && !scope.closed) {
    scope.write ??= makePool(env, env.HYPERDRIVE.connectionString);
    return scope.write;
  }
  throw new Error("pgWrite() called outside withPgScope() or withPgPool()");
}

/** Run `fn` inside a request scope that shares a Pool and closes it after all `waitUntil` tasks settle. */
export async function withPgScope<T>(
  env: PgEnv,
  ctx: Waiter | undefined,
  fn: (trackedCtx: ExecutionContext) => Promise<T>,
): Promise<T> {
  const scope: RequestPools = { env, pending: [], closed: false };
  const trackedCtx = {
    waitUntil(promise: Promise<unknown>) {
      const guarded = Promise.resolve(promise).catch((err) => {
        console.error("background task failed", err);
      });
      scope.pending.push(guarded);
      ctx?.waitUntil(guarded);
    },
    passThroughOnException() {
      (ctx as ExecutionContext | undefined)?.passThroughOnException?.();
    },
    props: {},
  } as ExecutionContext;

  const closePools = async () => {
    if (scope.closed) return;
    scope.closed = true;
    await Promise.allSettled([scope.write?.end().catch(() => {})]);
  };

  return scopeStorage.run(scope, async () => {
    try {
      return await fn(trackedCtx);
    } finally {
      if (scope.pending.length && ctx) {
        const drain = (async () => {
          let checked = 0;
          while (checked < scope.pending.length) {
            const batch = scope.pending.slice(checked);
            checked = scope.pending.length;
            await Promise.allSettled(batch);
          }
          await closePools();
        })();
        ctx.waitUntil(drain);
      } else {
        await closePools();
      }
    }
  });
}

/** Reuse the active request-scoped Pool, or open a standalone scoped Pool if called outside a request. */
export async function withPgPool<T>(env: PgEnv, fn: (pool: Pool) => Promise<T>): Promise<T> {
  const test = testPools.get(env);
  if (test) return fn(test);
  const existing = scopeStorage.getStore();
  if (existing && !existing.closed) return fn(pgWrite(env));
  const scope: RequestPools = { env, pending: [], closed: false };
  return scopeStorage.run(scope, async () => {
    try {
      return await fn(pgWrite(env));
    } finally {
      scope.closed = true;
      await Promise.allSettled([scope.write?.end().catch(() => {})]);
    }
  });
}

/** Run `fn` inside a Postgres transaction (`BEGIN` / `COMMIT` / `ROLLBACK`). */
export async function withTransaction<T>(
  target: PgEnv | Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const pool = "connect" in target ? target : pgWrite(target);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function queryOne<T extends QueryResultRow = QueryResultRow>(
  exec: PgExecutor,
  sql: string,
  params?: unknown[],
): Promise<T | null> {
  const { rows } = await exec.query<T>(sql, params);
  return rows[0] ?? null;
}

export async function queryAll<T extends QueryResultRow = QueryResultRow>(
  exec: PgExecutor,
  sql: string,
  params?: unknown[],
): Promise<T[]> {
  const { rows } = await exec.query<T>(sql, params);
  return rows;
}

export async function queryExec(exec: PgExecutor, sql: string, params?: unknown[]): Promise<number> {
  const res = await exec.query(sql, params);
  return res.rowCount ?? 0;
}

export function isPgCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === code;
}

/** Convert a PG timestamptz (Date | ISO string | ms number) into Unix milliseconds. */
export function toMs(v: Date | string | number): number {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "number") return v;
  return Date.parse(v);
}

export function toMsOrNull(v: Date | string | number | null | undefined): number | null {
  return v === null || v === undefined ? null : toMs(v);
}

export function fromMs(ms: number): Date {
  return new Date(ms);
}

export function fromMsOrNull(ms: number | null | undefined): Date | null {
  return ms === null || ms === undefined ? null : new Date(ms);
}

/** Safely normalize a PG jsonb object/array or legacy JSON string. */
export function asJson<T>(v: unknown, fallback: T): T {
  if (v === null || v === undefined) return fallback;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return v as T;
}

/** Parameter builder producing `$1`, `$2`, ... placeholders for dynamic SQL queries. */
export function sqlBinder(initial: unknown[] = []) {
  const params = [...initial];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  return { params, bind };
}

/** Mark explore facets dirty in `system_state`, and refresh synchronously in local dev/test runs. */
export async function markExploreFacetsDirty(env: PgEnv, exec?: PgExecutor): Promise<void> {
  const db = exec ?? pgWrite(env);
  await db.query(
    `INSERT INTO system_state (key, updated_at) VALUES ('explore_facets_dirty', now())
     ON CONFLICT (key) DO UPDATE SET updated_at = now()`,
  );
  if (env.DEV_HOST_OVERRIDE === "1") {
    await db.query("REFRESH MATERIALIZED VIEW mv_explore_facets").catch(() => {});
  }
}
