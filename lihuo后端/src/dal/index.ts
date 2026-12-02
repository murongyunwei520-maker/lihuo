/**
 * 异步 DAL 入口：业务模块访问数据库的唯一通道。
 *
 * 驱动选择由 `LIHUO_DB_DRIVER` 决定：
 * - 未设置 / `sqlite` → SQLite 适配器（默认，保持既有部署行为）
 * - `postgres` → PostgreSQL 适配器（连接失败直接报错，不会回退 SQLite）
 *
 * 业务代码只 import 这里的函数，不感知驱动；
 * 禁止业务模块 import `pg` / `pg.Pool` / PoolClient。
 */

import { env } from "../env.ts";
import { closePostgresPool, pingPostgres, poolStats, postgresAsyncDb } from "./postgres.ts";
import { sqliteAsyncDb } from "./sqlite.ts";
import type { AsyncDatabase, DbDriver } from "./types.ts";

const driver: DbDriver = env.db.driver === "postgres" ? "postgres" : "sqlite";
const active: AsyncDatabase = driver === "postgres" ? postgresAsyncDb : sqliteAsyncDb;

/** 当前驱动（仅用于启动日志/健康检查/诊断，业务逻辑不应据此分支） */
export function dbDriver(): DbDriver {
  return driver;
}

/** 当前生效的 AsyncDatabase 实例（DI/测试用） */
export function activeDb(): AsyncDatabase {
  return active;
}

export const queryOne: AsyncDatabase["queryOne"] = (sql, params, options) => active.queryOne(sql, params, options);
export const queryAll: AsyncDatabase["queryAll"] = (sql, params, options) => active.queryAll(sql, params, options);
export const execute: AsyncDatabase["execute"] = (sql, params) => active.execute(sql, params);
export const insertReturningId: AsyncDatabase["insertReturningId"] = (sql, params) =>
  active.insertReturningId(sql, params);
export const transaction: AsyncDatabase["transaction"] = (fn) => active.transaction(fn);

/**
 * 启动自检。PostgreSQL 模式下连不上会直接抛错，由调用方决定是否终止启动。
 */
export async function pingDatabase(): Promise<{ driver: DbDriver; detail: string }> {
  if (driver === "postgres") {
    const info = await pingPostgres();
    return { driver, detail: `${info.serverVersion} @ ${info.target}` };
  }
  return { driver, detail: "sqlite" };
}

/** 优雅关闭：SQLite 由 closeDb() 负责，这里只处理连接池 */
export async function closeDatabase(): Promise<void> {
  if (driver === "postgres") await closePostgresPool();
}

export { inAsyncTransaction } from "./sqlite.ts";
export { inPgTransaction, poolStats } from "./postgres.ts";
export { sqliteAsyncDb, postgresAsyncDb };
export type { AsyncDatabase, DbDriver, ExecuteResult, QueryOptions, RowLock } from "./types.ts";
export { AsyncTxFinishedError } from "./context.ts";
export { SqlPlaceholderError, convertPlaceholders } from "./sql-placeholder.ts";
