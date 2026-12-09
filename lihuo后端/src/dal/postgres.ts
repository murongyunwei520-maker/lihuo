/**
 * PostgreSQL 异步适配器。
 *
 * 与 SQLite 适配器的关键差异：
 * - SQLite 只有一条连接，必须用 FIFO 队列把访问串行化；
 * - PostgreSQL 有连接池，普通查询各自取连接即可，**事务必须绑定同一个 PoolClient**。
 *
 * 事务实现：
 * - `pool.connect()` 拿一个独占连接，`BEGIN` → 回调 → `COMMIT` / `ROLLBACK`；
 * - 事务内所有查询通过 AsyncLocalStorage 拿到同一个 `PoolClient`；
 * - AsyncLocalStorage 只负责「识别当前在事务里」，真正的连接绑定是 ctx.client；
 * - 嵌套事务复用外层（不引入 SAVEPOINT），与外层同生共死；
 * - `finally` 里一定 `release()`，回滚失败时把错误交给 release 让连接被销毁，而不是放回池子。
 *
 * 占位符：业务 SQL 全部是 `?`，这里在发出前统一转换成 `$1..$n`（见 sql-placeholder.ts）。
 */

import { AsyncLocalStorage } from "node:async_hooks";

import pg from "pg";
import type { Pool, PoolClient, QueryResult } from "pg";

import { env } from "../env.ts";
import { assertAsyncTxContext, type AsyncTxContext } from "./context.ts";
import { convertPlaceholders } from "./sql-placeholder.ts";
import type { AsyncDatabase, ExecuteResult, QueryOptions } from "./types.ts";

export class PostgresConfigError extends Error {
  readonly code = "postgres_config_error";

  constructor(message: string) {
    super(message);
    this.name = "PostgresConfigError";
  }
}

/** 事务上下文：连接是绑定点，done 用于拒绝事务结束后的残留操作 */
interface PgTxContext extends AsyncTxContext {
  client: PoolClient;
}

const txStorage = new AsyncLocalStorage<PgTxContext>();

let pool: Pool | null = null;
let typesConfigured = false;

/**
 * BIGINT(int8) 默认会被 pg 解析成字符串。本项目的 id / 时间 / 计数都是 JS number 语义，
 * 因此注册一个带安全整数校验的解析器：超出 Number.MAX_SAFE_INTEGER 直接报错，
 * 不允许静默丢精度；确实需要字符串语义的字段（如 NUMERIC 金额聚合）保持 pg 默认的 string。
 */
function configureTypes(): void {
  if (typesConfigured) return;
  pg.types.setTypeParser(20, (value: string) => {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      throw new RangeError(`BIGINT 超出 JS 安全整数范围（${value}），请改用字符串字段或调整列类型`);
    }
    return parsed;
  });
  typesConfigured = true;
}

function sslOption(): false | { rejectUnauthorized: boolean; minVersion: "TLSv1.2" } {
  const mode = env.db.postgres.ssl.mode;
  if (env.nodeEnv === "production" && mode !== "verify") throw new PostgresConfigError("生产 PostgreSQL 必须验证服务端证书");
  if (mode === "off") return false;
  if (mode === "no-verify") return { rejectUnauthorized: false, minVersion: "TLSv1.2" };
  return { rejectUnauthorized: true, minVersion: "TLSv1.2" };
}

function getPool(): Pool {
  if (pool) return pool;
  const cfg = env.db.postgres;
  if (!cfg.password) {
    throw new PostgresConfigError("LIHUO_DB_DRIVER=postgres 但未配置 PGPASSWORD");
  }
  configureTypes();
  pool = new pg.Pool({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    max: cfg.max,
    idleTimeoutMillis: cfg.idleTimeoutMs,
    connectionTimeoutMillis: cfg.connectionTimeoutMs,
    ssl: sslOption(),
    application_name: "lihuo-backend",
  });
  // 池内连接的空闲错误不能变成 unhandledRejection：只记录，不退出进程
  pool.on("error", (err) => {
    console.error("[pg] 连接池空闲连接异常：", err.message);
  });
  return pool;
}

/** 去掉连接串里的密码，只保留定位信息（日志安全） */
function describeTarget(): string {
  const cfg = env.db.postgres;
  return `${cfg.user}@${cfg.host}:${cfg.port}/${cfg.database}`;
}

/** 启动自检：连不上就明确失败，绝不回退 SQLite */
export async function pingPostgres(): Promise<{ serverVersion: string; target: string }> {
  const res = await getPool().query<{ version: string }>("SELECT version() AS version");
  return { serverVersion: String(res.rows[0]?.version ?? "").split(" ").slice(0, 2).join(" "), target: describeTarget() };
}

export async function closePostgresPool(): Promise<void> {
  if (!pool) return;
  const current = pool;
  pool = null;
  await current.end();
}

/**
 * 仅供迁移系统使用：暴露底层 Pool 以便执行不含参数的 DDL 并持有 advisory lock。
 * 业务模块禁止使用（由 scripts/dal-cleanup-test.mjs 扫描）。
 */
export function pgPoolForMigrations(): Pool {
  return getPool();
}

function prepare(sql: string, params: readonly unknown[]): { text: string; values: unknown[] } {
  const converted = convertPlaceholders(sql, params.length);
  return { text: converted.text, values: params as unknown[] };
}

/** 追加行锁子句。只允许 SELECT —— 对 UPDATE/DELETE 追加 FOR UPDATE 是语法错误。 */
function withLock(text: string, options?: QueryOptions): string {
  if (!options?.lock) return text;
  if (!/^\s*select\b/i.test(text)) {
    throw new Error(`lock 选项只能用于 SELECT 语句：${text.slice(0, 60)}`);
  }
  const suffix = options.lock === "update-skip-locked" ? " FOR UPDATE SKIP LOCKED" : " FOR UPDATE";
  // 已有 FOR UPDATE 时不重复追加
  if (/\bfor\s+update\b/i.test(text)) return text;
  return `${text}${suffix}`;
}

async function run(sql: string, params: readonly unknown[], options?: QueryOptions): Promise<QueryResult> {
  const prepared = prepare(sql, params);
  const text = withLock(prepared.text, options);
  const values = prepared.values;
  const ctx = txStorage.getStore();
  if (ctx) {
    assertAsyncTxContext(ctx);
    return ctx.client.query(text, values);
  }
  return getPool().query(text, values);
}

/* ------------------------------ 对外方法 ------------------------------ */

export async function queryOne<T = Record<string, unknown>>(
  sql: string,
  params: readonly unknown[] = [],
  options?: QueryOptions,
): Promise<T | undefined> {
  const result = await run(sql, params, options);
  return result.rows[0] as T | undefined;
}

export async function queryAll<T = Record<string, unknown>>(
  sql: string,
  params: readonly unknown[] = [],
  options?: QueryOptions,
): Promise<T[]> {
  const result = await run(sql, params, options);
  return result.rows as T[];
}

export async function execute(sql: string, params: readonly unknown[] = []): Promise<ExecuteResult> {
  const result = await run(sql, params);
  return { affectedRows: result.rowCount ?? 0 };
}

export async function insertReturningId(sql: string, params: readonly unknown[] = []): Promise<number> {
  const { text, values } = prepare(sql, params);
  const finalSql = /\breturning\b/i.test(text) ? text : `${text} RETURNING id`;
  const ctx = txStorage.getStore();
  if (ctx) assertAsyncTxContext(ctx);
  const result = ctx
    ? await ctx.client.query(finalSql, values)
    : await getPool().query(finalSql, values);
  const id = (result.rows[0] as { id?: unknown } | undefined)?.id;
  if (id === undefined || id === null) {
    throw new Error("insertReturningId 未返回 id（可能是 ON CONFLICT DO NOTHING 命中了冲突）");
  }
  if (typeof id === "number") return id;
  const parsed = Number(id);
  if (!Number.isSafeInteger(parsed)) throw new RangeError(`insertReturningId 返回值不是安全整数：${String(id)}`);
  return parsed;
}

export async function transaction<T>(fn: (tx: AsyncDatabase) => Promise<T>): Promise<T> {
  const current = txStorage.getStore();
  if (current) {
    // 嵌套：复用外层连接与事务，不单独 BEGIN/COMMIT（与 SQLite 实现的扁平语义一致）
    assertAsyncTxContext(current);
    return fn(postgresAsyncDb);
  }

  const client = await getPool().connect();
  const ctx: PgTxContext = { client, done: false, depth: 1 };
  /**
   * 连接能否放回池里复用：
   * - COMMIT 成功 → 可复用；
   * - ROLLBACK 成功 → **同样可复用**（SQL 错误回滚后连接本身是健康的，销毁它是浪费）；
   * - BEGIN / ROLLBACK 失败 → 连接状态未知，必须销毁（release(err)）。
   *
   * 之前的实现把「业务异常」当成「连接损坏」，任何一次回滚都会丢掉一条健康连接。
   */
  let reusable = false;
  let brokenReason: Error | null = null;
  try {
    await client.query("BEGIN");
    const result = await txStorage.run(ctx, () => fn(postgresAsyncDb));
    await client.query("COMMIT");
    reusable = true;
    return result;
  } catch (error) {
    const business = error instanceof Error ? error : new Error(String(error));
    try {
      await client.query("ROLLBACK");
      reusable = true;
    } catch (rollbackError) {
      brokenReason = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
    }
    // 业务异常原样抛出，不被回滚错误覆盖
    throw business;
  } finally {
    ctx.done = true;
    if (reusable) client.release();
    else client.release(brokenReason ?? new Error("事务未正常收尾（COMMIT 失败），连接状态未知，已丢弃"));
  }
}

export const postgresAsyncDb: AsyncDatabase = {
  queryOne,
  queryAll,
  execute,
  insertReturningId,
  transaction,
};

/** 测试/诊断用：当前是否处于 PG 事务上下文 */
export function inPgTransaction(): boolean {
  const ctx = txStorage.getStore();
  return Boolean(ctx && !ctx.done);
}

/** 测试/诊断用：连接池状态（不暴露连接串与密码） */
export function poolStats(): { total: number; idle: number; waiting: number } | null {
  if (!pool) return null;
  return { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
}
