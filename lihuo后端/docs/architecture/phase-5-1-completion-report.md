# Phase 5.1 完成报告：异步 DAL 全面迁移

- 分支：`feature/p1-unified-channels`
- HEAD：`6514e1b`（`feat(p5-1a): async DAL with sqlite connection scheduling and tx context`）
- 工作区：**全部改动未提交**（按要求不 commit / 不 push / 不部署）
- 时间：2026-11-20

---

## 1. Phase 5.1A～5.1D 完成情况

| 阶段 | 内容 | 状态 |
|---|---|---|
| 5.1A | 异步 DAL（5 个接口、FIFO 连接调度、AsyncLocalStorage 事务上下文） | **完成**（复核通过，39 项测试） |
| 5.1B-1 | Billing 资金模块 | **完成**（45 项测试） |
| 5.1B-2 | Tasks 任务模块 | **完成**（23 项专项 + E2E） |
| 5.1B-3 | 认证、用户、渠道、模型、BYOK | **完成** |
| 5.1B-4 | 其余业务模块 | **完成** |
| 5.1C | 三个后台 Worker | **完成** |
| 5.1D | 清理同步 DAL 兼容层 | **完成**（21 项边界扫描） |
| 全量验收 | 全仓扫描 + 回归 + 架构检查 | **完成** |

**Phase 5.1 全部完成。**

---

## 2. 迁移文件清单

### 2.1 数据访问层（新增/改造）

| 文件 | 说明 |
|---|---|
| `src/dal/types.ts` | `AsyncDatabase` 接口（未改结构，仅更新注释） |
| `src/dal/sqlite.ts` | SQLite 适配器；移除 `asyncTxState` 写入 |
| `src/dal/context.ts` | 事务上下文与「事务已结束」校验（保留） |
| `src/dal/index.ts` | 导出入口；移除 `AsyncTxConflictError` |
| `src/dal/state.ts` | **已删除**（冲突保护不再需要） |
| `src/db.ts` | 只剩 `now` / `parseJson` / `rawDb` / `useMemoryDb` / `closeDb` + 私有 `migrate` |

### 2.2 业务模块（29 个）

```
src/app.ts
src/http/context.ts
src/index.ts
src/seed.ts
src/core/audit.ts
src/core/registry.ts
src/core/session.ts
src/core/channel/executor.ts
src/core/channel/migrate.ts
src/core/channel/router.ts
src/core/channel/usage.ts
src/core/byok/executor.ts
src/core/byok/keys.ts
src/core/byok/model-map.ts
src/core/byok/models.ts
src/core/byok/usage.ts
src/core/byok/quota/plans.ts
src/core/byok/quota/service.ts
src/modules/admin.ts
src/modules/assets.ts
src/modules/auth.ts
src/modules/billing.ts
src/modules/byok-quota.ts
src/modules/byok.ts
src/modules/channel-health.ts
src/modules/channels.ts
src/modules/chat.ts
src/modules/generate.ts
src/modules/media.ts
src/modules/models.ts
src/modules/point-shop.ts
src/modules/points.ts
src/modules/projects.ts
src/modules/tasks.ts
src/modules/versions.ts
```

### 2.3 测试与文档

| 文件 | 类型 |
|---|---|
| `scripts/dal-async-test.mjs` | 改造（39 项） |
| `scripts/billing-async-test.mjs` | 新增（45 项） |
| `scripts/tasks-async-test.mjs` | 新增（23 项） |
| `scripts/phase-5-1-e2e.mjs` | 新增（69 项全链路） |
| `scripts/dal-cleanup-test.mjs` | 新增（21 项架构边界扫描） |
| `scripts/phase-5-1-verify.mjs` | 新增（一键跑完 20 个套件并汇总） |
| `scripts/byok-quota-unit-test.mjs` 等 5 个脚本 | 适配同步句柄与 await |
| `docs/architecture/phase-5-1b-1-billing-migration.md` | 子报告 |
| `docs/architecture/phase-5-1b-2-tasks-migration.md` | 子报告 |
| `docs/architecture/phase-5-1b-3-4-modules-migration.md` | 子报告 |
| `docs/architecture/phase-5-1c-worker-migration.md` | 子报告 |
| `docs/architecture/phase-5-1d-sync-dal-cleanup.md` | 子报告 |
| `docs/architecture/phase-5-1-completion-report.md` | 本报告 |

---

## 3. 原同步 DAL 调用总数

在 `HEAD 6514e1b` 上逐文件统计（仅计入从 `db.ts` 导入 `getOne/getAll/run/tx/db` 的文件）：

**合计 164 处**，分布在 28 个文件：

| 文件 | 处数 | 文件 | 处数 |
|---|---|---|---|
| `core/byok/keys.ts` | 19 | `modules/assets.ts` | 5 |
| `modules/auth.ts` | 17 | `modules/media.ts` | 5 |
| `modules/billing.ts` | 14 | `core/channel/executor.ts` | 4 |
| `modules/point-shop.ts` | 13 | `modules/admin.ts` | 4 |
| `modules/channels.ts` | 12 | `modules/channel-health.ts` | 4 |
| `core/byok/quota/plans.ts` | 10 | `modules/versions.ts` | 4 |
| `modules/tasks.ts` | 8 | `core/byok/models.ts` | 3 |
| `core/registry.ts` | 7 | `core/channel/migrate.ts` | 3 |
| `core/byok/quota/service.ts` | 6 | `modules/points.ts` | 3 |
| `core/session.ts` | 6 | `seed.ts` | 3 |
| `modules/projects.ts` | 6 | `modules/models.ts` | 2 |
| `core/audit.ts` | 1 | `core/byok/executor.ts` | 1 |
| `core/byok/usage.ts` | 1 | `core/channel/usage.ts` | 1 |
| `index.ts`（`db()`） | 1 | `modules/byok-quota.ts` | 1 |

另有 3 个文件导入了同步接口但当时已无调用点：`core/channel/router.ts`、`modules/chat.ts`、`modules/generate.ts`。

---

## 4. 最终剩余同步 DAL 调用数量

**业务代码：0 处。**

- `getOne` / `getAll` / `run` / `tx` / `db`：全部为 0；
- 全仓（含 `src/db.ts`）唯一保留的同步入口是 `rawDb()`。

---

## 5. 剩余同步调用的位置与保留原因

| 位置 | 次数 | 保留原因 | 约束 |
|---|---|---|---|
| `src/db.ts` 内部 | 4 | `rawDb()` 建连、`migrate()` 建表补列、`useMemoryDb()`、`closeDb()` | 不导出同步查询/事务接口 |
| `src/dal/sqlite.ts` | 3 | 异步适配器必须持有同一个同步连接并自行做 FIFO 调度 | 唯一的业务侧连接持有者 |
| `src/index.ts` | 1 | 启动期 `rawDb()` 建表；此时异步 DAL 尚不可用 | 只调用一次，不进入请求路径 |
| 测试脚本 | 若干 | 抛测试数据、断言库内状态 | 脚本内本地声明 `rawDb().prepare(...)` |

**这些都是有意保留的「同步专用入口」，使用范围由 `scripts/dal-cleanup-test.mjs` 静态扫描强制约束。**

---

## 6. 三个 Worker 迁移情况

| Worker | 位置 | 迁移 | 加固 |
|---|---|---|---|
| 任务轮询 | `modules/tasks.ts` | 全部 SQL → 异步 | 重入保护 + `.catch()` 兜底 + `stop` 重置标志 |
| 渠道健康检查 | `modules/channel-health.ts` | 全部 SQL → 异步 | 同上 + 健康状态写入加乐观条件（防旧结果覆盖新状态） |
| BYOK 日用量镜像 | `core/byok/quota/service.ts` | 全部 SQL → 异步 | 同上 + `stop` 重置 `mirrorRunning` |

- 执行频率未改：2s / 900s（首轮延迟 30s）/ 5s；
- 业务逻辑未改：任务状态机、健康判定阈值、镜像「绝对值 upsert」方向均保持；
- 明细见 `phase-5-1c-worker-migration.md`。

---

## 7. 数据库事务边界变化

| 位置 | 迁移前 | 迁移后 | 变化原因 |
|---|---|---|---|
| `billing` reserve / settle / refund / credit | 同步 `tx` | 异步 `transaction` | 1:1，边界不变 |
| `byok/keys` create / setDefault / delete / replaceKeyModels / migrateLegacyKeyModels | 同步 `tx` | 异步 `transaction` | 1:1 |
| `byok/quota/plans` seed / create | 同步 `tx` | 异步 `transaction` | 1:1 |
| `points.awardPoints` | 同步 `tx` | 异步 `transaction` | 1:1 |
| `point-shop.settleOrder` / `refund` | 同步 `tx` | 异步 `transaction` | 1:1 |
| `projects` 导入 | 同步 `tx` | 异步 `transaction` | 1:1 |
| `versions.recordVersion` | 同步 `tx` | 异步 `transaction` | 1:1 |
| `channel/migrate.insertChannel` | 同步 `tx` | 异步 `transaction` | 1:1 |
| **`auth` 注册** | 无事务（同步下天然原子） | **新增事务**：唯一性检查 + INSERT | 异步 `await` 间隙会让并发注册都通过查重 |
| **`auth` 重置密码** | 无事务 | **新增事务**：读未用令牌 + 置用 + 改密 | 保持「令牌一次性消费」语义 |
| **`auth` 邮箱验证** | 无事务 | **新增事务**：读未用令牌 + 置用 + 更新用户 | 同上 |

统计：迁移前 17 处事务调用 → 迁移后 20 处。**+3 全部是为了在异步化后保持原有的原子语义**，没有放宽或收紧任何业务规则。

事务内一律使用传入的 `tx` 对象；事务体内不包含任何网络调用（BYOK 密钥加解密、价格计算等纯计算除外）。

---

## 8. Billing / Tasks 并发测试结果

### 8.1 Billing（`scripts/billing-async-test.mjs`，45 项全通过）

| 场景 | 断言 | 结果 |
|---|---|---|
| 并发扣费（10 并发，余额仅够 5 次） | 恰好 5 笔成功，其余余额不足 | 通过 |
| 余额不会被扣成负数 | 最终 `quota_cents >= 0` | 通过 |
| 重复结算 | 第二次结算不再扣费 | 通过 |
| 重复退款 | 只退一次 | 通过 |
| 预扣与结算并发 | 账本与余额一致 | 通过 |
| 事务异常回滚 | 余额与流水同时回滚 | 通过 |
| 超额补扣 | `cost > reserved` 时按真实成本记账，欠款记 `overdraft_unpaid` | 通过 |
| 账单与余额一致性 | 所有 `usage_records` 之和 = 余额变化 | 通过 |

### 8.2 Tasks（`scripts/tasks-async-test.mjs`，23 项全通过）

| 场景 | 结果 |
|---|---|
| 6 并发创建：无 5xx，每个请求明确返回 202/429 | 通过 |
| 占满 3 个后第 4 个必须 429 | 通过 |
| 并发取消同一任务：只有 1 个 200，另外 1 个 409 | 通过 |
| 取消与完成竞争：终态唯一 | 通过 |
| 取消后退款只发生一次（余额回到创建前） | 通过 |
| 上游 500：创建失败 502，余额已退回 | 通过 |
| Worker 崩溃恢复：过期租约被重新认领并完成 | 通过 |
| 单任务 attempts 增幅受控（不重叠轮询） | 通过 |

### 8.3 并发压测（HTTP，单实例 SQLite）

| 场景 | 结果 |
|---|---|
| 120 并发 `GET /api/me` | 120 × 200，221ms，≈543 QPS，无死锁 |
| 30 并发写（建项目）+ 40 并发读 | 全部成功，260ms，0 个 5xx |
| 15 并发对话（预扣 + 结算） | 15 × 200，0 个 5xx |
| 混合 80 次查询（项目/统计/任务） | 101ms，0 非 200 |

---

## 9. 核心业务回归测试结果

全部为**真实执行**。可用一条命令复现：

```bash
node --experimental-strip-types --experimental-sqlite scripts/phase-5-1-verify.mjs
```

该脚本会自动建库、拉起实例、跑完全部套件并汇总：

| # | 套件 | 覆盖 | 通过 / 失败 |
|---|---|---|---|
| 1 | `dal-async-test.mjs` | DAL 基础：查询/插入/事务/嵌套/并发 50/锁释放/残留上下文 | 39 / 0 |
| 2 | `dal-cleanup-test.mjs` | 架构边界扫描（同步接口、rawDb 范围、await 完整性、手工事务、Worker 防护） | 21 / 0 |
| 3 | `billing-async-test.mjs` | 计费：并发扣费、重复结算/退款、回滚、超额补扣、账实一致 | 45 / 0 |
| 4 | `tasks-async-test.mjs` | 任务状态机 + Worker 崩溃恢复 + 不重叠 | 23 / 0 |
| 5 | `byok-quota-unit-test.mjs` | 配额计划校验、账本保留策略 | 21 / 0 |
| 6 | `channel-unit-test.mjs` | 选路与适配器单测 | 43 / 0 |
| 7 | `byok-unit-test.mjs` | Provider / 协议映射 | 20 / 0 |
| 8 | `migration-test.mjs` | 旧库补列迁移 | 4 / 0 |
| 9 | `byok-schema-migration-test.mjs` | BYOK 表结构迁移 | 5 / 0 |
| 10 | `redirect-test.mjs` | SSRF 重定向防护 | 14 / 0 |
| 11 | `phase-5-1-e2e.mjs` | 全链路 E2E（见下） | 69 / 0 |
| 12 | `channel-test.mjs` | 渠道管理 | 73 / 0 |
| 13 | `channel-unify-test.mjs` | 配置→渠道统一、旧 Key 补齐 | 46 / 0 |
| 14 | `byok-test.mjs` | BYOK 密钥隔离、脱敏、换钥失效 | 72 / 0 |
| 15 | `byok-custom-model-test.mjs` | 自定义模型命名空间、并发计费 | 53 / 0 |
| 16 | `security-test.mjs` | 越权、CSRF、上传校验、计费幂等 | 49 / 0 |
| 17 | `provider-request-id-test.mjs` | 上游请求 ID 保存与不暴露 | 6 / 0 |
| 18 | `smoke.mjs` | 全链路冒烟（独立干净实例） | 46 / 0 |
| 19 | `byok-quota-test.mjs` | BYOK 配额端到端（独立干净实例） | 36 / 0 |
| 20 | `tsc --noEmit` | TypeScript 严格模式 | 1 / 0 |

**合计 686 项断言，0 失败。**

E2E（第 11 项）覆盖的具体业务路径：

1. 认证：注册（邀请码 + 新用户额度）、登录、错误密码 401、会话解析（异步 onRequest）、改昵称、设备列表、登出后 401；
2. 项目与版本：创建（节点/连线计数）、列表、更新（revision+1）、revision 冲突 409、历史版本留档、恢复；
3. 素材：创建、更新、重复 409；
4. 媒体：签名 → 直传 → commit 201 → 重复 commit 幂等 → 取短期地址；
5. 积分：余额、套餐列表、下单、mock 支付、重复支付不重复入账、余额不变；
6. 管理端：用户列表、调额度、统计、审计日志、用量列表；
7. 渠道与模型：创建 mock 渠道、健康检查、绑定 3 个模型、模型列表标记可售；
8. 平台计费：非流式对话（预扣+结算）、流式 SSE（含 `[DONE]`）、图片生成；
9. BYOK：创建渠道（响应不含明文密钥）、模型映射、配额快照、对话 cost=0 且不扣平台额度、视频仍 400 拒绝；
10. 任务：创建 202 → 轮询到 succeeded 且产物入库 → 列表 → 取消 → 重复取消 409；
11. 路由决策与渠道用量有记录；
12. 有绑定的渠道不能删除（409）。

整套回归期间服务端日志无 `async_tx_conflict`、无 `UnhandledPromiseRejection`。

## 10. TypeScript 检查结果

```
$ npx tsc --noEmit
（无输出，退出码 0）
```

`strict: true`，未新增 `any`、未使用 `@ts-ignore`、未放宽 `tsconfig`。

---

## 11. 全仓同步接口扫描结果

```
$ node scripts/dal-cleanup-test.mjs
[1] 业务代码无同步数据接口
  ✓ modules/core 无 getOne/getAll/run/tx 调用
  ✓ 业务代码只从 db.ts 导入 now/parseJson
[2] rawDb 使用范围受限
  ✓ 除白名单外无 rawDb() 调用
  ✓ db.ts 不再导出同步业务接口
  ✓ src/dal/state.ts 已删除（冲突保护不再需要）
[3] 异步调用都带 await
  ✓ 无未 await 的异步数据库调用
[4] 手工事务已清零
  ✓ 无手工 BEGIN/COMMIT/ROLLBACK
[5] Worker 生命周期防护
  ✓（9 项）
[6] 路由注册链路已异步化
  ✓ attachUser 为异步函数
  ✓ app.ts await attachUser
结果：21 通过 / 0 失败
```

扫描器做过负向对照：向 `src/modules/assets.ts` 注入一行裸 `queryOne(...)` 后立即报 `src/modules/assets.ts:72`，还原后恢复全绿。

---

## 12. 是否存在未 await 的数据库操作

**不存在。**

- TypeScript 层面：`tsc --noEmit` 通过，所有「返回值被使用」的调用都已 await；
- 静态扫描：对 `void`/`Promise<void>` 返回的写操作（`audit`、`recordChannelAttempt`、`recordKeyCall`、`recordKeyTest`、`recordByokUsage`、`recordByokRoute`、`recordAdmission`、`recordVersion` 等）逐点检查，0 处遗漏；
- 唯一保留的「不 await」是有意的：
  - `void admission.release().catch(...)`（HTTP 连接已关闭时无法再等）；
  - `void tick().catch(...)`（定时器入口，异常已由 catch 兜住）。

---

## 13. 是否存在业务代码直接调用 rawDb

**不存在。**

`rawDb()` 仅出现在 `src/db.ts`（定义）、`src/dal/sqlite.ts`（适配器）、`src/index.ts`（启动建表），以及测试脚本。业务模块 `src/modules/**`、`src/core/**` 为 0 处，由扫描器强制。

---

## 14. 尚存风险与后续事项

### 14.1 已知限制（不阻塞 5.2）

| # | 风险 | 影响 | 建议处理阶段 |
|---|---|---|---|
| 1 | `billing.credit` 是「读余额 → 计算 → 写回」，非 PG 安全的原子操作 | 多实例并发入账可能丢失更新 | 5.3（改 `UPDATE ... SET quota_cents = quota_cents + ? RETURNING`） |
| 2 | 孤儿预扣（`status='reserved'` 且进程崩溃）没有回收任务 | 用户额度被长期占用 | 5.3 |
| 3 | 任务认领是「先 SELECT 到期任务，再 UPDATE 续租」两步 | 多实例下依赖续租的先后顺序，非严格原子 | 5.3（`FOR UPDATE SKIP LOCKED`） |
| 4 | 三个 Worker 是单进程定时器 | 多实例会重复跑（幂等，可接受） | 5.3 |
| 5 | SQLite 单连接 + FIFO 队列 | 写吞吐上限 ≈ 单核；压测 ≈543 QPS（读） | 5.2 接 PG 后消失 |
| 6 | 渠道健康检查在「同一秒内并发两次」时仍可能后写覆盖 | 概率极低，且两者结果通常一致 | 可接受 |
| 7 | `usage_daily.rejected` 恒为 0 | 拒绝报表缺失 | 5.3 之后（明确列为禁止项，本次未做） |

### 14.2 迁移前既有问题（已记录，未顺手修改）

| # | 位置 | 问题 |
|---|---|---|
| 1 | `modules/admin.ts` | `changed.status === "banned"` 判断的是对象，永不成立；封禁不会主动吊销会话（但 `resolveSession` 会拒绝已封禁用户） |
| 2 | `modules/projects.ts` | `PUT` 的 revision 检查与 `UPDATE` 之间存在间隙（异步化后更明显），并发写可能双双成功 |
| 3 | `modules/tasks.ts` | 并发上限判定与 INSERT 之间存在检查-写入间隙 |
| 4 | `modules/media.ts` | `PUT /api/media/raw` 对 `text/plain` 会命中 Fastify 内置文本解析器导致 400 |

以上均**未在本次迁移中改动**，以免混淆「迁移」与「重构」。

---

## 15. 当前 Git 状态

```
分支：feature/p1-unified-channels
HEAD：6514e1b
工作区：45 个文件修改、1 个文件删除（src/dal/state.ts）、11 个未跟踪文件
        diff 统计：46 files changed, +1650 / -1670
未提交、未推送、未部署。
```

未跟踪文件（全部为本次新增的测试与文档）：

```
docs/architecture/phase-5-1b-1-billing-migration.md
docs/architecture/phase-5-1b-2-tasks-migration.md
docs/architecture/phase-5-1b-3-4-modules-migration.md
docs/architecture/phase-5-1c-worker-migration.md
docs/architecture/phase-5-1d-sync-dal-cleanup.md
docs/architecture/phase-5-1-completion-report.md
scripts/billing-async-test.mjs
scripts/tasks-async-test.mjs
scripts/phase-5-1-e2e.mjs
scripts/dal-cleanup-test.mjs
scripts/phase-5-1-verify.mjs
```

未触碰：前端、Studio、Drama、数据库 Schema（表/列/索引保持 32 表 / 38 索引，`dal-async-test` 每次运行都会断言）、BYOK 配额默认值与全局硬上限、PostgreSQL 相关代码（未安装 `pg`、未写 Migration、未改占位符风格）。

## 16. 结论

### Phase 5.1 是否全部完成

**是。** 业务代码同步数据库调用 164 → 0；三个 Worker 异步化并加固；同步兼容层与冲突保护已删除；`db.ts` 只剩初始化职责；TypeScript 通过；20 个套件 686 项断言全绿。

### 是否具备进入 Phase 5.2（PostgreSQL Driver）的条件

**具备。** 理由：

1. 业务模块只依赖 `AsyncDatabase` 五个接口，没有泄漏任何 SQLite 专有调用；
2. 事务全部通过 `transaction(fn)` 表达，适配器可以在 PG 实现里换成 `BEGIN/COMMIT` + 连接池；
3. `insertReturningId` 已把「自增主键」抽象出来，PG 实现内部追加 `RETURNING id` 即可；
4. 已确认没有手工拼事务、没有跨模块共享连接、没有业务代码持有 `DatabaseSync`。

### 仍有哪些阻塞项

无硬阻塞。以下三项建议在 5.2 之前或同期确认：

1. SQL 占位符仍是 `?`（SQLite 风格），PG 需要 `$1..$n` 转换层——这是 5.2 的核心工作量，本次按要求**未改动**；
2. `INSERT OR IGNORE` / `ON CONFLICT(...) DO UPDATE` / `AUTOINCREMENT` 等 SQLite 方言在 PG 下需要逐一映射；
3. `billing.credit` 与任务认领的原子性（14.1 第 1、3 项）建议在 5.3 与 PG 事务一起强化，不要在 5.2 里顺手改。

### 下一阶段建议

1. **Phase 5.2**：新增 `src/dal/postgres.ts` + 占位符转换层 + 按 `env` 选择实现，先用「双写校验 / 影子读」验证语义一致，再切流量；
2. 切换前补一层「SQL 方言静态扫描」，把 `INSERT OR IGNORE`、`AUTOINCREMENT`、`strftime` 之类列成清单逐条处理；
3. **Phase 5.3**：`UPDATE ... RETURNING` 改造 `credit`、`FOR UPDATE SKIP LOCKED` 改造任务认领、孤儿预扣回收；
4. 多实例部署前把 Worker 改为抢占式，或加实例级选举。
