# Phase 5.1B-1：Billing 模块异步 DAL 迁移

- 分支：`feature/p1-unified-channels`
- HEAD：`6514e1b`（Phase 5.1A 异步 DAL）
- 范围：只迁移 `src/modules/billing.ts` 及其直接调用者；未接入 PostgreSQL、未改 Schema、未迁移 tasks.ts 本身
- 状态：已完成，测试通过；按要求**未提交 Git**

---

## 1. 修改文件清单

| 文件 | 类型 | 改动 |
|---|---|---|
| `src/modules/billing.ts` | 重写 | 全部数据库访问改为异步 DAL；4 个事务保留；金额/状态/幂等逻辑不变 |
| `src/modules/admin.ts` | 修改 | 3 处 billing 调用补 `await` |
| `src/modules/auth.ts` | 修改 | 3 处 billing 调用补 `await` |
| `src/modules/chat.ts` | 修改 | 对话/流式共 10 处补 `await`；流式断开退款改为可等待的 `refundTask` |
| `src/modules/generate.ts` | 修改 | 5 处补 `await` |
| `src/modules/tasks.ts` | 修改 | 仅给 8 处 billing 调用补 `await`；任务逻辑与同步 DAL 未改 |
| `scripts/billing-async-test.mjs` | 新增 | 45 项定向测试 |
| `docs/architecture/phase-5-1b-1-billing-migration.md` | 新增 | 本报告 |

未修改：数据库 Schema、`src/dal/*`、BYOK 配额、Redis、tasks 任务逻辑、前端。

---

## 2. 迁移前 Billing 数据库调用

`src/modules/billing.ts` 原实现：

| 接口 | 数量 |
|---|---:|
| `getOne` | 15 |
| `getAll` | 3 |
| `run` | 10 |
| **语句合计** | **28** |
| `tx()` 事务块 | 4（reserve / settle / refund / credit） |

`run` 中有 2 处用于插入后取 `lastInsertRowid`（`usage_records`、`credit_transactions`）。

---

## 3. 迁移后数据库调用

| 接口 | 数量 | 说明 |
|---|---:|---|
| `tx.queryOne` / 顶层 `queryOne` | 9 / 7 | 事务内 9，只读查询 7 |
| `tx.queryAll` / 顶层 `queryAll` | 0 / 3 | 账本、流水、价格列表 |
| `tx.execute` | 8 | 条件更新、余额调整、状态迁移 |
| `tx.insertReturningId` | 2 | 替代原 `run + lastInsertRowid` |
| **语句合计** | **29** | 比原来多 1：`spentTodayCents` 拆出事务内版本 |
| `transaction()` 事务 | 4 | 边界与迁移前一一对应 |

只读函数（`generationPrice`、`listGenerationPrices`、`spentTodayCents`、`listLedger`、`listUsage`、`accountSummary`）**没有**包事务，避免读路径抢写锁；与迁移前的查询行为一致。

---

## 4. 调用者与 await 修改

| 调用者 | 调用点 | 修改 |
|---|---:|---|
| `admin.ts` | 3 | `credit`×2、`listUsage`×1 |
| `auth.ts` | 3 | `credit`×1、`accountSummary`×1、`listLedger`×1 |
| `chat.ts` | 10 | `reserve`×2、`settle`×2、`refund`×6 |
| `generate.ts` | 5 | `reserve`×1、`settle`×1、`refund`×2、`listGenerationPrices`×1 |
| `tasks.ts` | 8 | `reserve`×1、`settle`×1、`refund`×6（仅补 await） |
| **合计** | **29** | 全部已 `await` |

静态检查结果：`admin/auth/chat/generate/tasks` 中不存在未 `await` 的 billing 调用。唯一的两个 `refundTask = refund(...)` 赋值位于流式断开/异常分支，均在 `finally` 中 `await refundTask`，不属于 fire-and-forget。

### 流式退款的特殊处理

原代码在 `req.raw.on("close", ...)` 同步回调里直接调用 `refund`。改为：

```ts
let refundTask: Promise<number> | null = null;
req.raw.on("close", () => {
  if (closed) return;
  closed = true;
  if (!settled) { settled = true; refundTask = refund(recordId, "client_aborted"); }
  ...
});
...
} finally {
  await reader.cancel().catch(() => undefined);
  if (refundTask) await refundTask;   // 错误不会被吞掉
}
```

事件回调本身无法被 await，但退款 Promise 会被请求处理链的 `finally` 等待，异常可传播到 Fastify 日志。

---

## 5. 事务边界变化

**没有变化。** 四个事务与迁移前完全对应：

| 事务 | 内容 | 迁移后 |
|---|---|---|
| `reserve` | 读余额 → 日上限 → 条件扣款 → 插 usage | 同一 `transaction` 回调，全部用 `tx` |
| `settle` | 条件改 usage → 多退少补 → 补扣失败记账 | 同上 |
| `refund` | 条件改 usage → 加回余额 | 同上 |
| `credit` | 读余额 → 写余额 → 插流水 | 同上 |

- 事务内**没有**任何同步 `getOne/getAll/run/tx` 调用；
- 事务外**没有**把关键计费写入改成 fire-and-forget；
- 所有资金写入仍与对应流水在同一事务内；
- 金额仍为整数「分」，未引入浮点或换算。

---

## 6. 并发与幂等测试结果

`scripts/billing-async-test.mjs`（45 项）：

| 场景 | 结果 |
|---|---|
| 入账余额、流水 `balance_after`、`spentTodayCents` | 通过 |
| 重复 `refId` → 409，余额与流水不变 | 通过 |
| 扣成负数被拒绝，余额不变 | 通过 |
| 预扣：余额扣减、状态 `reserved`、金额整数分 | 通过 |
| 余额不足 → 402，不写流水 | 通过 |
| 重复 `Idempotency-Key` → 409，**扣款已回滚**，只留一条流水 | 通过 |
| 结算多退少补；重复结算不改余额、不覆盖金额 | 通过 |
| 退款全额退回；重复退款返回 0、余额不变；已退款不能再结算 | 通过 |
| 超额补扣失败时余额保持 0，差额记 `overdraft_unpaid:50` | 通过 |
| 20 笔并发预扣全部成功，余额恰好少 2000，流水 20 条 | 通过 |
| 余额 500 时 10 笔并发预扣：恰好 5 成功、5 个 402，余额不为负 | 通过 |
| 静态检查：billing 不再引用同步 `getOne/getAll/run/tx` | 通过 |

HTTP 并发压测（实例 3270）：

```
80 × POST /api/chat（预扣+结算）
80 × GET /api/me（同步 DAL 读取）
30 × POST /api/admin/users/:id/credit（异步入账）
30 × GET /api/me/ledger
=> 220 个请求全部 200，无 5xx、无 async_tx_conflict
```

---

## 7. 完整测试结果

| 测试 | 结果 |
|---|---|
| `tsc --noEmit` | 通过 |
| Billing 定向 `billing-async-test` | **45 / 45** |
| 异步 DAL `dal-async-test` | 34 / 34 |
| 冒烟（平台计费/余额/错误码） | 46 / 46 |
| BYOK 端到端 | 72 / 72 |
| BYOK 配额端到端 | 36 / 36 |
| 渠道中心 | 73 / 73 |
| 自定义模型 | 53 / 53 |
| 渠道整合 | 46 / 46 |
| 任务请求 ID | 6 / 6 |
| 数据库迁移 / 结构迁移 | 4 / 4、5 / 5 |
| BYOK 单元 / 配额单元 / 渠道单元 | 20 / 20、21 / 21、43 / 43 |
| 重定向 | 14 / 14 |

合计 **518 项断言通过**。

---

## 8. 尚存风险

1. **同步/异步混跑的事务窗口（最重要）**
   异步事务执行期间，若同一进程内有同步 DAL 调用落在事务的 `await` 间隙，会触发 `async_tx_conflict`。实测：人为构造的纯微任务链会在 200/200 次尝试中全部触发；但真实 HTTP 请求的续体都来自 I/O 宏任务，220 个并发请求未触发。
   当前风险可控，但**不能在异步事务里 `await` 任何 I/O**，也不能在 `await Promise.all([...])` 这类纯微任务链之后立刻调用同步 DAL。5.1B-2 起应继续迁移其余模块，最终删除同步接口。
2. **`credit` 仍是读改写**
   SQLite 单连接串行事务下安全；PostgreSQL 并发事务会丢更新（审计 C-07）。必须在 5.3 改为 `UPDATE ... RETURNING`。
3. **`settle`/`refund` 仍是 SELECT + 条件 UPDATE**
   条件更新保证幂等，但依赖 SQLite 的写锁串行。PG 下需在事务内保持一致（条件更新本身可移植）。
4. **流式断开退款依赖请求链继续执行**
   `refundTask` 在 `finally` 等待；若进程直接崩溃，预扣仍会滞留，需 5.3 的孤儿预扣回收 Worker。
5. **读写快照不一致**
   `accountSummary`、`listUsage` 是多条独立查询（迁移前也是），余额与流水可能来自不同瞬间；未改变语义。
6. **billing 依赖 HTTP 层 `ApiError`**
   迁移前后一致（原来就 import 自 `http/context.ts`），保持错误码与响应格式不变。
7. **tasks.ts 仍是同步 DAL**
   本阶段只补了 billing 调用的 `await`；`tasks.ts` 自身的任务表操作仍走同步接口。按指令未迁移，后续阶段处理。

---

## 9. Git 状态

| 项目 | 值 |
|---|---|
| 分支 | `feature/p1-unified-channels` |
| HEAD | `6514e1b`（feat(p5-1a): async DAL with sqlite connection scheduling and tx context） |
| 工作区 | 6 个已修改文件 + 1 个新测试脚本 + 1 个新文档，**未提交** |
| 未提交文件 | `src/modules/{billing,admin,auth,chat,generate,tasks}.ts`、`scripts/billing-async-test.mjs`、`docs/architecture/phase-5-1b-1-billing-migration.md` |
| 前端 | 未触碰 |

按要求未部署、未推送、未提交 Git。下一步可进入 5.1B-2（建议 `tasks.ts` 或 `auth.ts`），本轮不自动开始。
