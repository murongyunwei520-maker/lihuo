# Phase 5.1D：同步 DAL 兼容层清理

分支 `feature/p1-unified-channels`。

## 1. 目标与结论

| 目标 | 结论 |
|---|---|
| 业务运行代码不再使用 `getOne` | 达成（0 处） |
| 业务运行代码不再使用 `getAll` | 达成（0 处） |
| 业务运行代码不再使用 `run` | 达成（0 处） |
| 业务运行代码不再使用同步 `tx` | 达成（0 处） |
| 不存在绕过异步 DAL 的路径 | 达成（`rawDb()` 受白名单约束，见 §2） |
| 删除 `asyncTxState` 冲突保护 | 已删除（`src/dal/state.ts` 整个文件移除） |
| 删除同步兼容层 | 已删除（`db.ts` 只剩初始化职责） |

## 2. `db.ts` 的最终形态

保留：

| 导出 | 用途 | 使用方 |
|---|---|---|
| `now()` | 纯函数 | 全仓 |
| `parseJson()` | 纯函数 | 全仓 |
| `rawDb()` | 唯一同步连接句柄 | `src/dal/sqlite.ts`（异步适配器）、`src/index.ts`（启动建表）、测试脚本 |
| `useMemoryDb()` | 测试用内存库 | 测试脚本 |
| `closeDb()` | 关闭连接 | `src/index.ts`（优雅退出）、测试脚本 |

删除：`db()`、`tx()`、`getOne()`、`getAll()`、`run()`。

`migrate()` 保持私有，只在 `rawDb()` / `useMemoryDb()` 内部调用。

## 3. `rawDb()` 的使用边界

| 允许 | 原因 |
|---|---|
| `src/dal/sqlite.ts` | 异步适配器必须持有同步连接并自行调度 |
| `src/index.ts` | 启动期建表/补列，此时异步 DAL 尚不可用 |
| 测试脚本 | 抛数据、断言库内状态 |

禁止：`src/modules/**`、`src/core/**`。

强制手段：`scripts/dal-cleanup-test.mjs` 静态扫描，白名单之外出现 `rawDb(` 直接失败。

## 4. 冲突保护为何可以删除

`src/dal/state.ts` 的 `asyncTxState` 只解决一个问题：**同步接口在异步事务进行中写入别人的未提交事务**。

它在 5.1A 阶段是必要的（业务还在用同步接口）；5.1B/5.1C 把全部业务路径迁到异步 DAL 后，业务代码已经没有任何同步入口，这个保护没有可保护的对象，因此删除，同时移除 `AsyncTxConflictError` 的导出。

代价：如果未来有人在业务代码里重新引入 `rawDb()` 并手工拼 SQL，将不再有运行时保护。补偿措施是静态扫描 + 架构文档约束。这是有意的取舍：保留一个「已无触发路径」的运行时检查只会增加分支和误导。

`AsyncTxFinishedError` / `assertAsyncTxContext`（事务结束后拒绝残留上下文）**保留**，它保护的是异步上下文泄漏，与同步接口无关。

## 5. 测试脚本适配

4 个脚本原先直接 `import { db, getOne, getAll, run, tx } from "../src/db.ts"`，改为在脚本内部声明同步句柄：

```js
const { closeDb, rawDb, now } = await import("../src/db.ts");
// 测试脚本专用同步句柄（业务代码不允许这样用）
const getOne = (sql, ...params) => rawDb().prepare(sql).get(...params);
```

| 脚本 | 改动 |
|---|---|
| `dal-async-test.mjs` | 用 `rawDb()` 做「同步/异步看到同一份数据」对照；`[11]` 从「同步接口抛 async_tx_conflict」改为「db.ts 已不再导出同步业务接口」 |
| `billing-async-test.mjs` | 同上（`run`/`getOne` 本地声明） |
| `byok-quota-unit-test.mjs` | 同上；3 处 `createQuotaPlan` 断言改为 `await`（异步 API 需要 await 才能捕获 reject） |
| `byok-schema-migration-test.mjs` | 同上 |
| `security-test.mjs` | 同上；`reserve/settle/refund` 补 `await` |
| `migration-test.mjs` | 只用 `rawDb()` + `closeDb()` |

**没有删除任何断言**：`dal-async-test` 的 `[11]` 由 5 条断言变为 7 条（新增「dal 不再导出冲突保护」等），总数从 34 增至 39。

## 6. 边界扫描（`scripts/dal-cleanup-test.mjs`）

| 检查组 | 断言 |
|---|---|
| 1 业务代码无同步接口 | `modules/core` 中 `getOne/getAll/run/tx` 调用数为 0；从 `db.ts` 只导入 `now`/`parseJson` |
| 2 `rawDb` 范围 | 白名单外无 `rawDb()`；`db.ts` 不再 `export function getOne/...`；`dal/state.ts` 不存在 |
| 3 await 完整性 | 所有可见的 async 函数调用点都带 `await`（按「本文件定义 + 跨文件导出」确定作用域，避免同名局部函数误报） |
| 4 手工事务 | `db.ts`/`dal/sqlite.ts` 之外无 `exec("BEGIN/COMMIT/ROLLBACK")` |
| 5 Worker 防护 | 三个 Worker 都有重入保护、`stop*` 函数、`.catch()` 兜底 |
| 6 路由链路 | `attachUser` 为 async，`app.ts` 中 `await attachUser(req)` |

结果：`21 通过 / 0 失败`。

扫描器有效性用负向对照验证过：在 `assets.ts` 注入一行裸 `queryOne(...)` 后扫描立即失败（`src/modules/assets.ts:72`），还原后恢复全绿。

## 7. 最终架构

```
HTTP handler / Worker
        │  await
        ▼
src/dal/index.ts  (queryOne / queryAll / execute / insertReturningId / transaction)
        │
        ▼
src/dal/sqlite.ts (FIFO 连接调度 + AsyncLocalStorage 事务上下文)
        │
        ▼
rawDb()  ← 仅初始化与适配器
```

Phase 5.2 接入 PostgreSQL 时新增 `src/dal/postgres.ts`，在 `dal/index.ts` 按 `env` 选择实现，业务模块无需改动。
