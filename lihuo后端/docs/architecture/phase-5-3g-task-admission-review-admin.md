# 离火后端 Phase 5.3G：任务并发准入与 Review 管理能力

- 分支：`feature/p1-unified-channels`
- HEAD：`6514e1b`（未变）
- 范围：只处理 5.3 遗留的两项；未进入 5.4
- 全部改动仍未提交、未推送、未部署

---

## 1. 原来的任务并发竞态

修复前 `tasks.ts` 的创建流程：

```
activeTaskCount()  ← 查当前活跃任务数
    ↓（此刻没有任何占位）
reserve()          ← 扣预扣
    ↓
createVideoTask()  ← 上游创建，可能几百毫秒到数分钟
    ↓
INSERT INTO tasks (status='running')
```

`activeTaskCount()` 与 `INSERT` 之间隔着整个上游请求，两个并发请求会同时读到 `N-1 → 通过`。
把计数挪到别处没有意义——只要「检查」和「占用」不在同一个原子操作里，窗口就一直在。

**采用的方案：预创建 `creating` 状态的任务记录（持久化占位）。**

对比过另外两种：

| 方案 | 结论 |
|---|---|
| 独立 admission 表 | 多一张表 + 一套生命周期，还要与任务记录保持同步，失败时容易两处不一致 |
| 用户维度原子计数列 | 需要新增列并维护增减，任务终态分散在多个路径，漏减就永久卡死 |
| **预创建任务行（选用）** | 占位就是任务本身，终态变化天然释放名额，不需要额外的同步逻辑 |

---

## 2. 名额的生命周期

```
admitTaskSlot()  ── 事务：锁用户行 → 数活跃任务 → 插入 creating
      │  超过上限 → 429（此时还没预扣）
      ↓
reserve()        ── 预扣（幂等键冲突在这里 409）
      │
      ↓   上游创建（事务之外）
confirmTaskCreated()  creating → running（带 provider_task_id）
      │
      ├─ 成功：running → succeeded（Worker，fencing）
      ├─ 失败/取消：running → failed / canceled
      └─ 创建失败：creating → failed（abort）
```

名额占用条件：`status IN ('creating','queued','running','cancel_requested')`。
任务一旦进入 `succeeded / failed / canceled`，计数自然不再包含它 —— 不需要「释放」这个动作，
也就不会出现「忘了释放导致名额泄漏」。

**为什么不是把 `activeTaskCount` 挪个位置**：现在是「检查 + 插入」在同一个事务里，
并且先 `SELECT ... FOR UPDATE` 锁住用户行（PostgreSQL），SQLite 侧依赖写事务串行。
两个并发请求的事务必须排队，第二个才能数到第一个插入的占位。

**上游调用仍在事务之外**：`admitTaskSlot` 提交后才发 HTTP，避免长事务持锁。

**顺序为什么是「先预扣、后占位」**：这样 `usage_record_id` 在插入时就能确定，不用二次更新；
预扣失败（402/409）时还没有占位，无需释放；占位失败（429）时退款在同一次请求内完成。

---

## 3. 异常退出与占位恢复

| 崩溃点 | 留下的状态 | 处理 |
|---|---|---|
| 预扣后、占位前 | 一条 `reserved` 预扣，无任务 | 由 5.3D 的孤儿回收（无任务关联）退款 |
| 占位后、上游请求前/中 | `creating` 任务 + 预扣 | `reapAbandonedAdmissions`：超过宽限期 → `failed` + 退款 |
| 上游成功后、本地落库前 | `creating` + 上游已有任务 | 同上；本地从未拿到 `provider_task_id`，无法轮询，退款是唯一合理处置 |
| 落库语句本身失败 | 上游任务存在、本地 `creating` | 立即补偿：尝试取消上游 → 标 `persist_failed` → 退款 → 返回 503；`providerTaskId` 写进 `tasks.result` 供人工核对 |

宽限期 `ADMISSION_GRACE_SECONDS = max(300, 网关超时 + 120s)`：
必须长于上游创建请求的最长耗时，否则会把「上游还在创建」误判为崩溃。

**不会误退仍在执行的任务**：
- `creating` 期间还没有 `provider_task_id`，Worker 不会认领（只认 `running`）；
- 一旦 `running`，就由租约 + 心跳 + fencing 管，不再走占位回收路径。

客户端重复提交：`reserve` 的 `Idempotency-Key` 唯一索引先拦（409），此时还未占位；
所以重复请求既不会重复扣费，也不会重复占名额。

---

## 4. Review 管理端 API

新增 4 个接口，全部 `requireAdmin`：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/usage-reviews` | 分页；`status=review\|settled\|refunded\|all`；`userId` / `taskId` / `from` / `to` 筛选 |
| GET | `/api/admin/usage-reviews/:id` | 预扣 + 关联任务 + 审计记录（`target=usage:<id>`，最多 50 条） |
| POST | `/api/admin/usage-reviews/:id/settle` | 人工结算，必须显式给 `costCents` 与 `note` |
| POST | `/api/admin/usage-reviews/:id/refund` | 人工退款，必须给 `note` |

设计要点：

- **只暴露走过 review 流程的记录**：待处理看 `status='review'`，已处理看 `reviewed_at IS NOT NULL`，
  不会把普通结算/退款记录混进列表；
- 列表用 `LEFT JOIN tasks ON t.id = (SELECT id FROM tasks WHERE usage_record_id = u.id ORDER BY created_at DESC LIMIT 1)`
  取最新关联任务，同时给出 `taskId` 与 `taskStatus`；
- 详情返回审计，前端不用再请求第二个接口；
- 权限边界在后端，普通用户访问任一接口都是 403（已有测试覆盖）。

---

## 5. 人工结算 / 退款状态机

```
review ──settle(costCents, note)──→ settled
   └────refund(note)──────────────→ refunded
```

- 两个迁移都是 `UPDATE ... WHERE id = ? AND status = 'review'`，
  `affectedRows = 0` 即 409（重复处理 / 并发处理只有一个成功）；
- 不允许把 review 改回 reserved：没有任何接口能写回 reserved，绕过审计的路径不存在；
- **不默认金额**：`costCents` 缺失直接 400；前端弹窗也不预填预扣金额，只在提示里展示；
- 金额规则复用既有账务语义：
  - 预扣 > 实际 → 退回差额（`quota_cents + diff`）；
  - 预扣 < 实际 → 条件补扣，余额不足记 `overdraft_unpaid:*`，绝不扣成负数；
- 每次处理都写 `audit_logs`：`billing.review.settle` / `billing.review.refund`，
  detail 包含 `from` / `to` / `reservedCents` / `costCents` / `refundedCents` / `chargedExtraCents` / `note`，
  `audit_logs.username` 即操作管理员；
- 处理人、时间、原因同时落库到 `usage_records.reviewed_by / reviewed_at / review_note`，
  触发原因单独存在 `review_reason`，二者不互相覆盖；
- 失败即回滚（事务内），可以直接重试；
- 已 `settled` / `refunded` 的记录不会被再次处理（状态条件拦截）。

---

## 6. 前端管理页面

**没有修改任何现有前端文件**：`Desktop/lihuo` 当前有 88 个已修改文件 + 204 个未跟踪文件
（含 `web/src/router.tsx`、多个 `web/src/pages/admin/*`），属于进行中的工作。

新增两个独立文件：

```
web/src/services/api/usage-reviews.ts     接口封装（复用 lihuo-server 的 request，自动带 CSRF）
web/src/pages/admin/usage-reviews.tsx     页面（antd 6，复用 ./shared 的 PageHead / LoadState / money / time）
```

页面能力：状态筛选（待处理/已结算/已退款/全部）、按用户 ID / 任务 ID 查询、分页、
详情抽屉（预扣 + 关联任务 + 审计）、结算弹窗（金额必填、不预填、原因必填）、退款弹窗（原因必填）。

已用 `tsc --noEmit` 验证：两个新文件无类型错误（仓库中 pre-existing 的 `src/lib/studio/*` 报错与本页面无关）。

**还需你接两行**（详见 `phase-5-3g-frontend-contract.md`）：

1. `web/src/router.tsx` 加 `{ path: "usage-reviews", element: <AdminUsageReviewsPage /> }`；
2. 管理后台菜单加一项「待处理预扣」。

---

## 7. Schema 与 Migration

| 对象 | 变更 | 用途 |
|---|---|---|
| `usage_records.review_reason` | 新增 TEXT | 触发 review 的原因（回收器写），与 `error` 解耦 |
| `usage_records.reviewed_at` | 新增 INTEGER | 人工处理时间；非空即「处理过」 |
| `usage_records.reviewed_by` | 新增 INTEGER | 处理人（admin user id） |
| `usage_records.review_note` | 新增 TEXT | 人工处理原因 |

- PostgreSQL：新增 `src/dal/migrations/postgres/0003_review_columns.sql`，**未修改** 0001/0002；
- SQLite：建表语句同步 + 老库 `ALTER TABLE ADD COLUMN`；
- 没有新增表和索引：查询只按 `status` / `reviewed_at` 过滤，量级很小，
  现有 `idx_usage_status(status, created_at)` 已能支撑待处理列表，不盲目加索引；
- `schema-diff` 结果：33 表 / 39 索引 / 25 布尔 CHECK，**结构一致**（新增列已纳入比对）。

任务准入**不需要新结构**：复用 `tasks` 表，`creating` 只是状态值的一个新取值，
旧任务和历史数据读取不受影响（`shape()` 直接返回 status）。

---

## 8. 修改 / 新增文件

### 后端新增

```
src/dal/migrations/postgres/0003_review_columns.sql   复核字段迁移
scripts/task-admission-test.mjs                       任务准入完整流程测试（HTTP）
scripts/review-admin-test.mjs                         Review 管理端接口测试（HTTP）
docs/architecture/phase-5-3g-frontend-contract.md     前端接入契约
docs/architecture/phase-5-3g-task-admission-review-admin.md  本报告
```

### 后端修改

```
src/modules/tasks.ts         admitTaskSlot / confirmTaskCreated / abortTaskAdmission / 占位回收；
                             创建路由改为「预扣 → 占位 → 上游 → 确认」，含落库失败补偿
src/modules/billing.ts       settleReviewed / refundReviewed（review 专用，条件状态迁移）
src/modules/billing-reconcile.ts  触发原因改写 review_reason
src/modules/admin.ts         4 个 review 管理接口
src/core/audit.ts            （复用）audit() 记录操作人
src/db.ts                    usage_records 四个复核列（建表 + 老库补列）
scripts/concurrency-test.mjs 新增准入/人工复核并发场景（A1–A2、V1–V5）
scripts/phase-5-3-verify.mjs 纳入 4 个新套件
scripts/migration-postgres-test.mjs 适配 0003
```

### 前端新增（另一个工作区，未修改任何现有文件）

```
web/src/services/api/usage-reviews.ts
web/src/pages/admin/usage-reviews.tsx
```

---

## 9. 测试与实际结果

一键命令（约 7 分 20 秒，退出码 0）：

```bash
node --experimental-strip-types --experimental-sqlite scripts/phase-5-3-verify.mjs
```

| 项 | 通过 / 失败 |
|---|---:|
| TypeScript `--noEmit` | 1 / 0 |
| 架构与并发边界扫描 | 33 / 0 |
| 并发与一致性 · SQLite（含 5.3 + 5.3G 新增场景） | 109 / 0 |
| 并发与一致性 · PostgreSQL | 111 / 0 |
| 任务准入全流程 · SQLite | 30 / 0 |
| 任务准入全流程 · PostgreSQL | 30 / 0 |
| Review 管理端 · SQLite | 45 / 0 |
| Review 管理端 · PostgreSQL | 45 / 0 |
| Phase 5.1 + 5.2 全量回归（29 个套件） | 1126 / 0 |
| 仓库状态一致性 | 4 / 0 |
| **合计** | **1534 / 0** |

### 任务准入测试（`task-admission-test.mjs`，双驱动各 30 项）

- 上限 3、并发 6：恰好 3 个 202、3 个 429，错误码 `too_many_concurrent`；
- 数据库活跃任务数 = 3，预扣记录 = 3，余额只扣 3 份；
- 任务完成后名额归零、结算金额正确；
- 同一 Idempotency-Key 第二次 409，且不额外占名额；
- 上游 500：返回 502，名额释放，余额全额退回，留下 `failed` 任务记录。

### 数据库层并发（`concurrency-test.mjs` 新增段落）

- A1：2N 并发 `admitTaskSlot` → 恰好 N 个成功；`creating → running` 仍占名额；`abort` 立即释放；
- A2：`creating` 超宽限期才回收，宽限期内不动；回收后 `failed` + 退款 + 名额释放；
- V1：3 并发人工结算 → 1 成功 2 冲突，余额只调整一次，保留触发原因与处理人；
- V2：3 并发人工退款 → 只退一次；
- V3：对 `reserved` 记录人工结算被拒（`not_in_review`），余额不变；
- V4：自动回收器不碰 `review`；
- V5：人工金额高于预扣时补扣，余额不足记 `overdraft_unpaid`，不为负。

### Review 管理端（`review-admin-test.mjs`，双驱动各 45 项）

- 普通用户：列表/详情/结算/退款全部 403，且状态未被改动；
- 管理员：列表、按用户/任务/时间筛选、非法状态 400、详情含任务与审计、404；
- 参数校验：缺金额 / 负金额 / 缺原因均 400，且不改变状态；
- 结算：金额按人工输入（60 分），退回差额 40，余额正确；
- 重复结算 409、已结算再退款 409、重复退款 409；
- 3 个请求并发处理同一条（含结算与退款混合）→ 只有 1 个 200，其余 409；
- 审计写入 `billing.review.settle` / `billing.review.refund`，detail 含原状态、目标状态、金额、原因。

---

## 10. SQLite / PostgreSQL 一致性

| 项 | SQLite | PostgreSQL |
|---|---:|---:|
| 并发与一致性（含 5.3） | 109 / 0 | 111 / 0 |
| 任务准入（HTTP 全流程） | 30 / 0 | 30 / 0 |
| Review 管理端 | 45 / 0 | 45 / 0 |

PG 多出的 2 项是连接池断言（确实使用多条连接、无等待堆积）。
Schema Diff：33 表 / 39 索引 / 25 布尔 CHECK 全对齐。
双驱动 E2E 均包含在 `Phase 5.1 + 5.2 回归`（1126 / 0）中。

---

## 11. 剩余风险

1. **`creating` 占位的宽限期是经验值**（网关超时 + 2 分钟，最少 5 分钟）。
   若上游创建接口比配置的超时慢很多，极端情况下会提前回收并退款——上游任务成为无人认领的孤儿，
   但用户不会因此多付钱。
2. **落库失败时的补偿是「尽力取消」**：上游没有取消接口或取消超时，任务可能在上游继续执行到完成。
   `providerTaskId` 已写入 `tasks.result`，但需要人工核对（本轮不做自动清理）。
3. **前端页面尚未接入路由/菜单**（因为前端工作区有其他未提交工作）。页面本身通过类型检查，
   但没有跑浏览器验证；接入后建议按契约做一次点击验收。
4. **Review 列表按 `usage_record_id` 关联最新任务**：一个预扣理论上只对应一个任务，
   但若历史上存在多条，列表只展示最新一条；详情同样只取最新。需要全量历史时可另加接口。
5. **人工结算上限 1 亿分**（100 万元）是防误输入的硬上限，不是业务规则；
   若未来有更高单价，需要同步调整。
6. **SQLite 仍是单实例定位**：本轮名额占位在 SQLite 上依赖单写者串行，
   多进程并发不在保障范围内（与 5.3 的结论一致）。

---

## 12. Git 状态

```
分支：feature/p1-unified-channels
HEAD：6514e1bc9785968fd4797c6815b05f9b44f4ff27（未变）
工作区：96 条目（修改 49 / 删除 1 / 新增 46，含本轮 5 个新文件与本报告）
Diff：50 files changed, +3049 / -1863（已跟踪部分）
暂存区：空
未提交、未推送、未部署
```

验收脚本 `[D]` 段自动核对：`96 vs 96`、`50 vs 50`、暂存区 0、无临时文件残留。

前端工作区（`Desktop/lihuo`）：

```
分支 main · HEAD 27b67bd
既有未提交改动：88 修改 + 204 未跟踪（开工前状态，未被本轮改动）
本轮新增：web/src/services/api/usage-reviews.ts
          web/src/pages/admin/usage-reviews.tsx
未修改、未删除任何现有前端文件
```
