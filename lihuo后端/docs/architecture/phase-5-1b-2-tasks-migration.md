# Phase 5.1B-2：Tasks 模块异步化

分支 `feature/p1-unified-channels`，基线 `6514e1b`（5.1A）+ 5.1B-1 工作区改动。

## 1. 范围

`src/modules/tasks.ts` 及其直接依赖链：

| 文件 | 改动 |
|---|---|
| `src/modules/tasks.ts` | 全部同步 DAL → 异步 DAL；Worker 生命周期加固 |
| `src/core/registry.ts` | 模型注册表全部函数异步化（9 个导出函数） |
| `src/core/session.ts` | 会话读取/签发/吊销异步化（5 个函数） |
| `src/core/audit.ts` | `audit()` 改为 `Promise<void>` |
| `src/core/channel/usage.ts` | `recordChannelAttempt` / 用量汇总异步化 |
| `src/http/context.ts` | `attachUser` 改为异步（onRequest 中 await） |
| `src/app.ts` | `await attachUser(req)` |

迁移前 `tasks.ts` 有 8 处同步调用（`getAll`×3、`getOne`×2、`run`×3），迁移后为 0。

## 2. 逐函数对照

| 原实现 | 现实现 | 说明 |
|---|---|---|
| `activeTaskCount()`（同步 getOne） | `async activeTaskCount()` | 返回 `Promise<number>`，路由内 `await` |
| `tick()` 内 `getAll` 取到期任务 | `await queryAll` | 查询条件、排序、LIMIT 不变 |
| `tick()` 内续租 `run(UPDATE)` | `await execute` | 续租在轮询之前，语义不变 |
| `tick()` 内超时任务 `getAll` | `await queryAll` | 15 分钟 TTL 不变 |
| `pollOne()` 写 `media` | `await execute` | 先落盘再登记，顺序不变 |
| `pollOne()` 抢占任务 `run(UPDATE ... AND status='running')` | `await execute`，判 `affectedRows` | 条件更新仍是唯一的「抢占」凭据 |
| `pollOne()` 读渠道成本 `getOne` | `await queryOne` | 查询条件不变 |
| `pollOne()` 结算 + 渠道用量 | `await settle` / `await recordChannelAttempt` | 结算仍幂等；用量统计失败仍被吞掉 |
| `failTask()` 条件失败 `run(UPDATE ... status IN (...))` | `await execute`，判 `affectedRows` | 只有真正完成状态迁移的那次才退款 |
| 路由 GET/列表/详情 | `await queryAll` / `await queryOne` | 响应结构 `{ items, total, page, limit }` 不变 |
| 路由 cancel | `await queryOne` → `await execute` ×2 | 先占位 `cancel_requested`，再请求上游取消，再置终态 |

## 3. Worker 生命周期（同时属于 5.1C）

原实现：

```ts
void tick(log).finally(() => { running = false; });
```

问题：`tick` 内部若抛出未捕获异常，`.finally()` 返回的 Promise 会 reject 且被 `void` 丢弃，形成 unhandledRejection。

现实现：

```ts
void tick(log)
  .catch((err) => log.error({ err: ... }, "任务轮询循环异常"))
  .finally(() => { running = false; });
```

- `running` 标志仍在，保证上一次 tick 未结束时跳过本次触发（不重叠）；
- `stopTaskWorker()` 额外把 `running` 置回 false，允许 stop 后重新 start；
- `POLL_INTERVAL_MS`、`LEASE_SECONDS`、`MAX_ATTEMPTS`、`TASK_TTL_SECONDS` 全部未改。

## 4. 状态机与退款规则

未改动：

```
queued → running → (succeeded | failed | canceled)
running --cancel--> cancel_requested --上游取消--> canceled
running --超时/轮询失败--> failed
succeeded 抢占失败（已被取消）→ 删除产物 + refund(canceled_before_finish)
```

退款始终由「条件更新的受影响行数」触发一次，重复调用由 `billing.refund` 的幂等（`usage_records.status` 校验）兜底。

## 5. 测试

`scripts/tasks-async-test.mjs`（新增，真实 HTTP + 独立临时库）：

| # | 用例 | 结果 |
|---|---|---|
| 1 | 并发冲击无 5xx；3 个占位任务后第 4 个 429 | 通过 |
| 2 | 并发取消只有一个 200，另一个 409；终态唯一 | 通过 |
| 3 | 取消后余额只回退一次 | 通过 |
| 4 | 上游 500 时创建失败 502 且余额已退回 | 通过 |
| 5 | Worker 崩溃恢复：租约置为过去后被重新认领并完成 | 通过 |
| 6 | 单任务 attempts 增幅受控（不重叠轮询） | 通过 |
| 7 | 列表/按状态过滤/详情产物 mediaKey | 通过 |

结果：`23 通过 / 0 失败`。

同时 `scripts/phase-5-1-e2e.mjs` 的 `[10] 异步任务` 段覆盖创建 → 轮询到成功 → 产物入库 → 取消 → 重复取消 409。

## 6. 遗留问题（迁移前既有，未在本次修复）

1. **并发上限判定存在检查-写入间隙**：`activeTaskCount()` 与 `INSERT INTO tasks` 之间隔着上游创建调用（数百毫秒），并发请求可能同时通过上限检查。同步实现下同样存在（`run(INSERT)` 之前已有 `await createVideoTask`）。本次未改动判定逻辑，仅记录。
2. **`tasks.provider_request_id` 未在 `shape()` 中返回**（按设计不暴露给普通用户，`provider-request-id-test` 已断言）。
