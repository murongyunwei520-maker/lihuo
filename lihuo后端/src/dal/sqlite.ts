import { AsyncLocalStorage } from "node:async_hooks";

import { rawDb } from "../db.ts";

import { assertAsyncTxContext, type AsyncTxContext } from "./context.ts";
import type { AsyncDatabase, ExecuteResult, QueryOptions } from "./types.ts";

/**
 * SQLite 异步适配器。
 *
 * 关键点：不是"把同步调用包一层 Promise"。`DatabaseSync` 只有一个连接，
 * 事务必须独占连接，否则其它 await 点上的查询会跑进未提交事务。
 *
 * 调度策略：
 * - 所有异步访问共用一条 FIFO 串行队列；
 * - 顶层事务在 BEGIN 前拿到队列，COMMIT/ROLLBACK 后才释放；
 * - 事务内的查询通过 AsyncLocalStorage 复用同一事务，不再排队；
 * - 非事务查询同样排队，保证不会插进任何事务；
 * - 队列在 finally 释放，异常/超时不会泄漏锁。
 *
 * Phase 5.1D 之后业务代码不再有同步数据库入口，因此不需要「同步接口冲突保护」：
 * 只有 rawDb()（初始化/本适配器）与测试脚本能触碰同步连接。
 */

const txStorage = new AsyncLocalStorage<AsyncTxContext>();

/** FIFO 串行队列：每个调用者等待前一个释放 */
let tail: Promise<void> = Promise.resolve();

async function withConnection<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = tail;
  tail = previous.then(
    () => gate,
    () => gate,
  );
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

function statement(sql: string) {
  return rawDb().prepare(sql);
}

function runOne<T>(sql: string, params: readonly unknown[]): T | undefined {
  return statement(sql).get(...(params as never[])) as T | undefined;
}

function runAll<T>(sql: string, params: readonly unknown[]): T[] {
  return statement(sql).all(...(params as never[])) as T[];
}

function runExecute(sql: string, params: readonly unknown[]): ExecuteResult {
  const result = statement(sql).run(...(params as never[]));
  return { affectedRows: Number(result.changes) };
}

function runInsertReturningId(sql: string, params: readonly unknown[]): number {
  const result = statement(sql).run(...(params as never[]));
  return Number(result.lastInsertRowid);
}

/* ------------------------------ 对外方法 ------------------------------ */

export async function queryOne<T = Record<string, unknown>>(
  sql: string,
  params: readonly unknown[] = [],
  // lock 在 SQLite 上不生效：写事务由单连接串行化，且 SQLite 不支持 FOR UPDATE。
  // 需要并发保护的地方一律用「条件 UPDATE + 检查 affectedRows」。
  _options?: QueryOptions,
): Promise<T | undefined> {
  const ctx = txStorage.getStore();
  if (ctx) {
    assertAsyncTxContext(ctx);
    return runOne<T>(sql, params);
  }
  return withConnection(async () => runOne<T>(sql, params));
}

export async function queryAll<T = Record<string, unknown>>(
  sql: string,
  params: readonly unknown[] = [],
  _options?: QueryOptions,
): Promise<T[]> {
  const ctx = txStorage.getStore();
  if (ctx) {
    assertAsyncTxContext(ctx);
    return runAll<T>(sql, params);
  }
  return withConnection(async () => runAll<T>(sql, params));
}

export async function execute(sql: string, params: readonly unknown[] = []): Promise<ExecuteResult> {
  const ctx = txStorage.getStore();
  if (ctx) {
    assertAsyncTxContext(ctx);
    return runExecute(sql, params);
  }
  return withConnection(async () => runExecute(sql, params));
}

export async function insertReturningId(sql: string, params: readonly unknown[] = []): Promise<number> {
  const ctx = txStorage.getStore();
  if (ctx) {
    assertAsyncTxContext(ctx);
    return runInsertReturningId(sql, params);
  }
  return withConnection(async () => runInsertReturningId(sql, params));
}

export async function transaction<T>(fn: (tx: AsyncDatabase) => Promise<T>): Promise<T> {
  const current = txStorage.getStore();
  if (current) {
    // 嵌套：复用外层事务，不单独提交；错误交给外层决定是否回滚
    assertAsyncTxContext(current);
    return fn(sqliteAsyncDb);
  }

  return withConnection(async () => {
    const conn = rawDb();
    conn.exec("BEGIN IMMEDIATE");
    const ctx: AsyncTxContext = { done: false, depth: 1 };
    try {
      const result = await txStorage.run(ctx, () => fn(sqliteAsyncDb));
      conn.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        // 保留原始异常：回滚失败不覆盖业务错误
      }
      throw error;
    } finally {
      ctx.done = true;
    }
  });
}

export const sqliteAsyncDb: AsyncDatabase = {
  queryOne,
  queryAll,
  execute,
  insertReturningId,
  transaction,
};

/** 测试/诊断用：当前是否处于异步事务上下文 */
export function inAsyncTransaction(): boolean {
  const ctx = txStorage.getStore();
  return Boolean(ctx && !ctx.done);
}
