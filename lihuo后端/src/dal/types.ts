/**
 * 异步数据访问层接口。
 *
 * 设计目标：同一套接口未来可分别由 SQLite / PostgreSQL 实现，
 * 业务代码只依赖这里的类型，不依赖具体驱动。
 *
 * 约定：
 * - 所有方法返回 Promise；参数化查询统一用数组占位。
 * - 金额为整数「分」，时间为 Unix 秒，布尔用 0/1，JSON 用 TEXT —— 与现有一致。
 * - `insertReturningId` 只用于自增整数主键；PostgreSQL 实现会在内部追加 `RETURNING id`。
 * - 事务内抛出的错误必须原样向上传播；回滚由 transaction 负责，不吞异常。
 */

export interface ExecuteResult {
  /** 受影响行数；INSERT/UPDATE/DELETE 之外通常为 0 */
  affectedRows: number;
}

/**
 * 行锁语义（只影响 PostgreSQL；SQLite 忽略）。
 *
 * 作用：让「先查后改」在 PostgreSQL 上变成「查的时候就把行锁住」，
 * 避免两个事务都读到同一版本再各自覆盖（lost update）。
 *
 * - `update`：`FOR UPDATE`，并发事务排队
 * - `update-skip-locked`：`FOR UPDATE SKIP LOCKED`，用于任务认领这类「抢到就干、抢不到换下一个」
 *
 * SQLite 侧不追加任何语法（也不支持），因为写事务本身是串行的，
 * 原子性由「条件 UPDATE + affectedRows」保证。业务代码因此不需要判断驱动。
 */
export type RowLock = "update" | "update-skip-locked";

export interface QueryOptions {
  lock?: RowLock;
}

export interface AsyncDatabase {
  /**
   * 查询单行；无结果返回 undefined。
   * 多行时只取第一行，语义与 SQLite `Statement.get()` 一致。
   */
  queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
    options?: QueryOptions,
  ): Promise<T | undefined>;

  /** 查询多行 */
  queryAll<T = Record<string, unknown>>(sql: string, params?: readonly unknown[], options?: QueryOptions): Promise<T[]>;

  /** 执行写入，返回受影响行数 */
  execute(sql: string, params?: readonly unknown[]): Promise<ExecuteResult>;

  /**
   * 插入并返回自增主键。
   * SQL 中不要写 RETURNING；SQLite 用 lastInsertRowid，PostgreSQL 由适配器追加。
   */
  insertReturningId(sql: string, params?: readonly unknown[]): Promise<number>;

  /**
   * 事务：
   * - 顶层调用开启事务并独占连接；
   * - 嵌套调用复用外层事务，不单独提交/回滚（扁平化，内层抛错由外层决定是否回滚）；
   * - 回调抛错则回滚并原样抛出。
   */
  transaction<T>(fn: (tx: AsyncDatabase) => Promise<T>): Promise<T>;
}

/** 数据库驱动：sqlite（默认）或 postgres */
export type DbDriver = "sqlite" | "postgres";
