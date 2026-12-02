# Phase 5.1A：异步 DAL 基础架构

- 分支：`feature/p1-unified-channels`
- 基线：`f099ac6`（与 `phase-5-postgresql-migration-audit.md` 一致）
- 范围：只建立异步数据访问层与 SQLite 适配器；**未接入 PostgreSQL、未改 Schema、未迁移业务模块**
- 状态：已完成，测试通过，未部署、未推送

> **后续变更（Phase 5.1D，2026-11-20）**
> 本文档描述的「同步接口防污染保护」（`src/dal/state.ts` 的 `asyncTxState` + `AsyncTxConflictError`）
> 已在 5.1D **删除**：全部业务模块迁到异步 DAL 后，`db.ts` 不再导出任何同步查询/事务接口，
> 该保护已无触发路径。`rawDb()` 成为唯一同步入口，使用范围由静态扫描强制约束。
> 详见 `phase-5-1d-sync-dal-cleanup.md`。以下 §3.3、§5 表格第 11 项为当时的实现记录，保留作历史依据。

---

## 1. 目标与边界

本阶段的唯一目标：让未来的业务代码可以用 `await` 访问数据库，并且**事务语义正确**。

不做的事：
- 不安装 `pg`、不连接 PostgreSQL；
- 不修改 31 个业务模块；
- 不修改表结构、索引、迁移逻辑；
- 不改计费、退款、BYOK 配额、Redis；
- 不删除现有同步接口。

现有同步接口（`getOne` / `getAll` / `run` / `tx`）保留为过渡兼容层，业务模块继续使用；等模块逐个迁移后再删除。

---

## 2. 新 DAL 接口

文件：`src/dal/types.ts`

```ts
export interface ExecuteResult {
  affectedRows: number;
}

export interface AsyncDatabase {
  queryOne<T>(sql: string, params?: readonly unknown[]): Promise<T | undefined>;
  queryAll<T>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  execute(sql: string, params?: readonly unknown[]): Promise<ExecuteResult>;
  insertReturningId(sql: string, params?: readonly unknown[]): Promise<number>;
  transaction<T>(fn: (tx: AsyncDatabase) => Promise<T>): Promise<T>;
}
```

约定：

| 项目 | 规则 |
|---|---|
| 参数 | 统一数组，按位置绑定；不接受拼接 SQL |
| 查询单行 | 无结果返回 `undefined`，多行只取第一行（与 SQLite `.get()` 一致） |
| 写入结果 | `affectedRows` 来自 `changes`（PG 为 `rowCount`） |
| 插入主键 | `insertReturningId` 只用于自增整数主键；SQL 里不写 `RETURNING` |
| 错误 | 不包装、不吞掉；回滚后原样抛出 |
| 事务对象 | 回调参数是绑定当前连接的 `AsyncDatabase`，可直接 `tx.queryOne(...)` |

入口：`src/dal/index.ts`。

---

## 3. SQLite 连接调度机制

文件：`src/dal/sqlite.ts`

### 3.1 为什么不能只包 Promise

`DatabaseSync` 只有一个连接。假设把同步调用包成 `Promise.resolve(...)`：

```
请求 A: BEGIN → INSERT → await 上游 → COMMIT
请求 B:            ↑ 在这个 await 点执行 INSERT
```

B 的写入会落进 A 的未提交事务：A 回滚时 B 的数据一起消失，A 提交时 B 的数据被提前提交。这就是"包一层 Promise 就以为异步事务安全"的典型错误。

### 3.2 FIFO 串行队列

```ts
let tail: Promise<void> = Promise.resolve();

async function withConnection<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const previous = tail;
  tail = previous.then(() => gate, () => gate);
  await previous;
  try {
    return await fn();
  } finally {
    release();       // 异常/超时也释放，避免锁泄漏
  }
}
```

规则：
- 所有**非事务**异步查询先排队，拿到独占权后执行，执行完立即释放；
- **顶层事务**在 `BEGIN` 前排队，`COMMIT`/`ROLLBACK` 之后才释放；
- 事务内查询通过 `AsyncLocalStorage` 识别，直接复用当前连接，不再排队（否则自己等自己，死锁）；
- 队列只在进程内；跨进程仍由 SQLite 文件锁 + `busy_timeout` 兜底。

### 3.3 同步接口的防污染保护

新增 `src/dal/state.ts`：`asyncTxState.active` 在异步事务期间为 `true`。

`src/db.ts` 拆成两个入口：

```ts
export function rawDb(): DatabaseSync { /* 原始连接，仅供 DAL 与初始化 */ }

export function db(): DatabaseSync {
  if (asyncTxState.active) throw new AsyncTxConflictError();
  return rawDb();
}
```

效果：异步事务执行期间，任何业务代码调用 `getOne/run/tx` 都会得到明确的 `async_tx_conflict` 错误，而不是把写入悄悄塞进别人的事务。

本阶段异步 DAL 尚未接入业务，所以正常请求不会触发该错误；这是为后续混合迁移期准备的安全网。

---

## 4. 事务上下文设计

文件：`src/dal/context.ts` + `sqlite.ts`

```ts
interface AsyncTxContext {
  done: boolean;   // 事务已结束
  depth: number;   // 顶层为 1
}
const txStorage = new AsyncLocalStorage<AsyncTxContext>();
```

顶层事务：

```ts
return withConnection(async () => {
  const conn = rawDb();
  conn.exec("BEGIN IMMEDIATE");
  asyncTxState.active = true;
  const ctx = { done: false, depth: 1 };
  try {
    const result = await txStorage.run(ctx, () => fn(sqliteAsyncDb));
    conn.exec("COMMIT");
    return result;
  } catch (error) {
    try { conn.exec("ROLLBACK"); } catch {}
    throw error;
  } finally {
    ctx.done = true;
    asyncTxState.active = false;
  }
});
```

- `BEGIN IMMEDIATE` 与现有 `tx()` 保持一致，避免 WAL 下读事务升级写锁失败。
- 事务体在 ALS 上下文中执行，所有 `await` 后的查询自动命中同一连接。
- `done` 标记用于拒绝"事务结束后才执行的残留异步任务"（例如事务内创建的定时器），抛 `async_tx_finished`。
- 回滚失败不覆盖原始业务异常。

---

## 5. 嵌套事务行为

先核对现有同步 `tx()`（`src/db.ts:32-48`）：**`depth > 0` 时直接执行回调，不开 SAVEPOINT**。也就是说：

- 内层不做独立提交/回滚；
- 内层抛错且外层捕获 → 外层继续，内层已写入的数据**随外层一起提交**；
- 内层抛错且外层不捕获 → 整体回滚。

异步 `transaction()` 完全复刻该语义：

```ts
const current = txStorage.getStore();
if (current) {
  assertAsyncTxContext(current);
  return fn(sqliteAsyncDb);   // 复用外层，不 COMMIT
}
```

因此**没有引入 SAVEPOINT**，异常处理行为与现状一致。

测试 [5] 用同一组场景分别跑异步与同步，断言结果一致（内层写入保留 / 未捕获则整体回滚）。

---

## 6. PostgreSQL 兼容预留

本阶段不安装 `pg`，但接口已按以下方式预留：

| 能力 | SQLite 现状 | PostgreSQL 未来实现 |
|---|---|---|
| 连接池 | 单连接 + FIFO 队列 | `pg.Pool`；非事务查询 `pool.query()` |
| 事务固定连接 | 队列独占 | `pool.connect()` 取 `PoolClient`，事务期间只用它 |
| 提交/回滚后释放 | 释放队列 | `client.release()`（`finally`） |
| 并发请求不同连接 | 串行（单连接限制） | 不同 `PoolClient` 并行 |
| affectedRows | `changes` | `rowCount` |
| 插入返回 ID | `lastInsertRowid` | SQL 末尾追加 `RETURNING id`，取 `rows[0].id` |
| 单行查询 | `.get()` | 查询后取第一行（或由调用方写 `LIMIT 1`） |

数据访问层选择点：`src/dal/index.ts` 按 `LIHUO_DB_DRIVER` 导出 `sqliteAsyncDb` 或未来的 `postgresAsyncDb`；业务只依赖 `AsyncDatabase` 类型。

### 6.1 SQL 占位符转换（未来）

当前 SQL 全部使用 `?`。PostgreSQL 需要 `$1..$n`。转换**禁止**简单正则替换，必须词法扫描，至少识别：

- 单引号字符串 `'...'`（含 `''` 转义）
- 双引号标识符 `"..."`
- 行注释 `-- ...`
- 块注释 `/* ... */`（可嵌套）
- PostgreSQL dollar-quoted `$$...$$` / `$tag$...$tag$`

只有出现在这些结构之外的 `?` 才替换为 `$n`。本阶段不实现，留给 5.2 并配单元测试。

### 6.2 BIGINT / Numeric 解析（未来）

`pg` 默认把 `int8` 与 `numeric` 解析为字符串。5.2 实现时必须：

```ts
const parsed = Number(value);
if (!Number.isSafeInteger(parsed)) throw new Error("数值超出安全整数范围");
```

不能无条件 `Number(value)`，否则金额/ID 超限会静默丢精度。

---

## 7. 数据类型与 SQL 规则（本阶段明确）

| 类型 | 规则 |
|---|---|
| 自增 ID | 保留 `BIGINT`；现有 ID 格式不变（用户/流水自增，业务实体随机 TEXT） |
| 金额 | 整数「分」；上游成本整数「微分」；禁止浮点与 `NUMERIC` 换算 |
| 时间 | 继续 Unix 秒（`BIGINT`），不引入 `TIMESTAMPTZ` |
| 布尔 | `SMALLINT` 0/1；不改为 `BOOLEAN`，避免现有读写全面改动 |
| JSON | 继续 `TEXT`；不引入 `JSONB` |
| 占位符 | 参数化数组；未来词法转换 `?` → `$n` |

---

## 8. 测试结果

### 8.1 新增 DAL 测试

`scripts/dal-async-test.mjs`：**34 项断言全部通过**。

| # | 场景 | 结果 |
|---|---|---|
| 1 | 普通查询与同步接口结果一致、无结果返回 undefined | 通过 |
| 2 | `insertReturningId` 返回主键、`execute` 返回受影响行数 | 通过 |
| 3 | 事务提交后数据可见 | 通过 |
| 4 | 事务抛错回滚、异常原样传播 | 通过 |
| 5 | 嵌套事务：内层被捕获则随外层提交；未捕获则整体回滚；与同步 `tx` 行为一致 | 通过 |
| 6 | 两个并发事务串行执行、写入互不污染 | 通过 |
| 7 | 事务期间外部查询等待，且看不到未提交数据（回滚后读到 0） | 通过 |
| 8 | 异常退出后队列释放，查询 < 1s 返回 | 通过 |
| 9 | 50 个并发查询/事务混合操作 5s 内全部完成，无死锁 | 通过 |
| 10 | 表仍为 32 张、索引 38 个，既有数据不变 | 通过 |
| 11 | 事务期间同步接口抛 `async_tx_conflict`，事务内异步接口仍可用 | 通过 |
| 12 | 事务结束后残留上下文抛 `async_tx_finished` | 通过 |

### 8.2 现有回归

| 测试 | 结果 |
|---|---|
| TypeScript `tsc --noEmit` | 通过 |
| 数据库迁移 `migration-test` | 4 / 4 |
| BYOK 结构迁移 `byok-schema-migration-test` | 5 / 5 |
| BYOK 单元 | 20 / 20 |
| 配额单元 | 21 / 21 |
| 渠道单元 | 43 / 43 |
| 重定向 | 14 / 14 |
| 冒烟（含平台计费） | 46 / 46 |
| 任务请求 ID | 6 / 6 |
| BYOK 端到端 | 72 / 72 |
| 配额端到端 | 36 / 36 |

合计 **301 项断言通过**。

未跑：渠道中心端到端、渠道整合、自定义模型端到端（本轮未触碰相关代码；如需完整基线可补跑）。前端未运行（未改动）。

---

## 9. 修改文件清单

新增：

```
src/dal/types.ts          异步接口定义
src/dal/state.ts          异步事务占用标记 + AsyncTxConflictError
src/dal/context.ts        事务上下文类型 + async_tx_finished
src/dal/sqlite.ts         SQLite 异步适配器（FIFO 队列 + ALS）
src/dal/index.ts          DAL 入口
scripts/dal-async-test.mjs
docs/architecture/phase-5-1a-async-dal.md
```

修改：

```
src/db.ts    新增 rawDb()；db() 增加异步事务冲突保护；注释更新
```

未修改：31 个业务模块、Schema、迁移脚本、计费/退款、BYOK 配额、Redis、前端。

---

## 10. 已知限制

1. **异步 DAL 尚未接入业务**：目前只有测试在用；业务仍走同步接口。
2. **混合期不能随意混用**：异步事务期间同步接口会抛错（设计如此）。迁移模块时必须整文件切换，不能一半同步一半异步。
3. **进程内队列**：多进程各自排队，跨进程依赖 SQLite 文件锁；`busy_timeout=5000` 下高并发写可能超时。这是 SQLite 本身的限制，PG 阶段消失。
4. **没有语句超时**：SQLite 侧未设置查询超时；PG 阶段由 `statement_timeout` 提供。
5. **`insertReturningId` 只适用于自增整数主键**：`projects`、`assets` 等复合/文本主键表不适用。
6. **没有 SAVEPOINT**：嵌套事务是"扁平复用"，与现有 `tx()` 一致；如果未来需要部分回滚，需单独设计并同步修改同步接口。
7. **`queryOne` 的多行语义**：SQLite 取第一行；PG 实现必须显式 `LIMIT 1` 或取 `rows[0]`，否则会多传数据。
8. **占位符转换未实现**：5.2 才引入，且必须词法处理。
9. **残留上下文保护有边界**：只有仍携带 ALS 上下文的异步任务会被拒绝；如果代码在事务外用普通回调访问数据库，属于正常查询，不受限制。
10. **同步兼容层仍无连接调度**：它依赖"同步执行不跨 await"这一前提；异步事务期间的冲突已被显式拦截，但同步路径之间仍是串行执行。

---

## 11. 下一阶段建议（5.1B）

1. 按"资金 → 任务 → 认证 → 其余"的顺序逐模块迁移到异步 DAL；每迁一个模块跑一次相关回归。
2. 优先迁移 `billing.ts`、`tasks.ts`：它们的事务边界问题最多，迁完才能进入 5.3 的事务强化。
3. 迁移时禁止同步/异步混用；模块入口函数改为 `async`，调用方补 `await`。
4. 全部模块迁完后，删除 `db.ts` 的同步 `getOne/getAll/run/tx`，并移除 `asyncTxState` 保护（届时不再需要）。
5. 5.2 再引入 `pg` 与词法占位符转换，不提前实现。
