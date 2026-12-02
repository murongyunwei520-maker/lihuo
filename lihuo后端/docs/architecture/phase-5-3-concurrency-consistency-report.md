# 离火后端 Phase 5.3：事务并发控制与多实例一致性

- 分支：`feature/p1-unified-channels`
- HEAD：`6514e1b`（未变）
- 范围：仅 Phase 5.3；未进入 5.4
- 未触碰：前端、Studio、Drama、定价与计费规则、BYOK 配额参数
- 全部改动仍未提交、未推送、未部署

---

## 1. 开工前的状态核查

```
分支：feature/p1-unified-channels
HEAD：6514e1bc9785968fd4797c6815b05f9b44f4ff27
工作区：85 条目（修改 49 / 删除 1 / 新增 35），暂存区为空
Diff：50 files changed, +2090 / -1717（已跟踪部分）
```

与 `phase-5-2-correction-report.md` 记录一致，未发现偏差，因此继续实施。

全程**未执行** `git reset` / `git clean` / `git checkout --` / `git restore`，
没有删除或重建任何现有文件；所有改动都是在现有文件上定向替换 + 新增文件。

---

## 2. 修复前的架构与风险

逐文件审计后的结论（都是真实存在的问题，不是假设）：

| 位置 | 问题 | 后果 |
|---|---|---|
| `billing.credit` | `SELECT quota_cents` → JS 里相加 → `UPDATE ... SET quota_cents = ?` | **丢失更新**：两笔并发入账只剩一笔 |
| `points.awardPoints` | 同上（`points`） | 并发发放/扣减积分互相覆盖 |
| `billing.reserve` | 先查余额、再查今日上限、再扣款 | 上限检查是 check-then-act；余额扣减本身是条件更新，安全 |
| `points.settleOrder` | 状态更新不检查 `affectedRows` | 并发支付时第二个请求走到发积分环节，被唯一键拦下变成 409（已付款却报错） |
| `point-shop` 退款 | 事务外判断 `paid`，事务内先扣积分再改状态 | 并发退款可扣两次积分 |
| `tasks` 认领 | `SELECT` 到期任务后无条件 `UPDATE lease_until` | 两个实例都会认为自己抢到了同一个任务 |
| `tasks` 完成/失败 | `WHERE id = ? AND status = 'running'` | **无 fencing**：失去租约的旧 Worker 仍能提交结果或置失败（后者会误退款） |
| `tasks` 超时 | `created_at < now - 15min` 直接置失败退款 | 与 5.3D 要求冲突：长任务会被误杀 |
| Worker 唯一性 | `let running = false` | 只防进程内重叠，多实例各跑一份 |
| 孤儿预扣 | 不存在 | 崩溃后预扣永久挂着，钱退不回来 |

---

## 3. Phase 5.3A：账务并发安全

### 3.1 余额与积分：原子增量替代读改写

`billing.credit` 与 `points.awardPoints` 改为：

```sql
-- 正向
UPDATE users SET quota_cents = quota_cents + ?, updated_at = ? WHERE id = ?
-- 负向（不允许扣成负数）
UPDATE users SET quota_cents = quota_cents + ?, updated_at = ? WHERE id = ? AND quota_cents >= ?
```

- `affectedRows = 0` 时区分「用户不存在」与「余额不足」，不再静默；
- `balance_after` 在**同一事务内**读回：该行已被上面的 UPDATE 锁住，
  其它事务的并发更新会排队，读到的是本次入账后的准确值；
- 流水插入仍在同一事务：流水写失败（含 `ref_id` 唯一冲突）会连余额一起回滚。

积分同构。这是本轮最关键的一处修复：之前 20 笔并发入账会丢更新。

### 3.2 预扣：把行锁当作临界区

`reserve` 调整顺序为「条件扣款 → 今日上限检查 → 写预扣流水」：

1. `UPDATE ... WHERE quota_cents >= ?` 原子扣减，同时（PostgreSQL）锁住该用户行；
2. 上限检查此时处在这个临界区内，并发请求无法同时通过；
3. 超限抛错 → 整个事务回滚，扣款与流水都不留下。

金额仍是整数「分」，没有引入任何浮点。

### 3.3 订单：状态机先行，副作用在后

- 支付：`UPDATE ... WHERE id = ? AND status = 'pending'`，`affectedRows = 0` 时
  重新读取订单——已是 `paid` 就按幂等返回，否则 409。避免「已付款却报重复单号」。
- 退款：把状态迁移（`paid → refunded`）放在扣回积分**之前**，
  并发退款只有一个能命中 `paid`，扣回只执行一次；
  扣回失败会连状态一起回滚。

### 3.4 幂等与状态流转

- `usage_records.status`：`reserved → settled | refunded`，两条迁移都带
  `WHERE status = 'reserved'`，结算/退款天然幂等；
- 新增 `review` 状态：无法自动判定的记录转人工，`settle`/`refund` 都不会碰它；
- `credit_transactions.ref_id`、`point_transactions.ref_id` 唯一索引作为业务幂等键，
  冲突映射为 409 而不是吞掉。

### 3.5 事务内没有外部网络请求

审计结果：`billing.ts`、`points.ts`、`point-shop.ts`、`channel/usage.ts`、`byok/usage.ts`
的事务体内只有 SQL。任务路径的网络调用（创建/轮询/下载）都在事务**之外**，
事务只覆盖状态迁移与结算。

---

## 4. Phase 5.3B：任务原子认领与 fencing

### 4.1 认领

```ts
// 外层：一个事务，PostgreSQL 侧 SELECT ... FOR UPDATE SKIP LOCKED
SELECT * FROM tasks
 WHERE status = 'running' AND (lease_until IS NULL OR lease_until <= ?)
 ORDER BY created_at LIMIT ?  [FOR UPDATE SKIP LOCKED]

// 内层：CAS 更新（SQLite 也走这条，PG 上因行已锁必然成功）
UPDATE tasks
   SET lease_owner = ?, lease_token = lease_token + 1,
       lease_until = ?, lease_heartbeat_at = ?, attempts = attempts + 1
 WHERE id = ? AND status = 'running'
   AND (lease_until IS NULL OR lease_until <= ?) AND lease_token = ?
```

- **行锁不跨驱动泄漏**：业务代码写 `{ lock: "update-skip-locked" }`，
  PostgreSQL 适配器追加 `FOR UPDATE SKIP LOCKED`，SQLite 适配器忽略该选项
  （SQLite 不支持、也不需要，单写者 + CAS 已足够）；
- 认领整体在一个事务里，避免行锁提前释放退化成「先查后改」。

### 4.2 fencing token

新增 `tasks.lease_token`：每次认领 +1。所有「以租约身份写任务」的语句都带
`AND lease_owner = ? AND lease_token = ?`：

- 完成：`status='succeeded'` 迁移；
- 失败：`status='failed'` 迁移 + 退款（同一事务）。

旧 Worker 即使进程还活着，只要租约被接管，写入就是 0 行 —— 这正是
「失去租约后不得继续提交结果」的硬保证，而不是靠时间窗口碰运气。

**迟到的产物处理**：fencing 失败时清理刚写入的对象存储与 `media` 行，
但**不退款**。取消路径已经退过；被别人接管时由新持有者结算，
这里再退一次会把已成功的任务变成免费调用。

### 4.3 心跳与超时

- 单次上游轮询可能超过租约，轮询期间每 4 秒续租一次（`lease_until` + `lease_heartbeat_at`）；
- 续租失败只置位 `lostLease`，真正的拦截在 fencing 条件上；
- 删除了原先「`created_at` 超过 15 分钟就失败退款」的逻辑，
  改为「租约过期 + 心跳停止 + 认领次数耗尽」才失败，避免误杀长任务。

---

## 5. Phase 5.3C：Worker 租约与生命周期

按「是否允许并行」分类，没有把所有 Worker 都改成单实例：

| Worker | 语义 | 协调方式 |
|---|---|---|
| 任务轮询 | 可多实例并行 | 任务行原子认领 + fencing（不需要全局锁） |
| 渠道健康检查 | 可多实例并行 | 探测幂等 + 写入带 `last_health_check_at` 乐观条件 |
| BYOK 日用量镜像 | 可重复执行、必须幂等 | 绝对值 upsert（重复跑不会重复计数） |
| 孤儿预扣回收 | **必须全局唯一** | `worker_leases` 数据库租约 + fencing token |

`worker_leases` 抢占是一条语句：

```sql
INSERT INTO worker_leases (name, owner, token, expires_at, heartbeat_at, updated_at)
VALUES (?, ?, 1, ?, ?, ?)
ON CONFLICT(name) DO UPDATE SET
  owner = excluded.owner, token = worker_leases.token + 1,
  expires_at = excluded.expires_at, heartbeat_at = excluded.heartbeat_at, updated_at = excluded.updated_at
WHERE worker_leases.expires_at <= ?
```

- PostgreSQL 上 `ON CONFLICT` 会锁住该行，并发抢占的第二个实例等待后条件重新求值 → 0 行；
- 续约、释放都带 `owner + token`，旧持有者无法续约；
- Worker 崩溃后租约在 TTL（120s）后自然过期，另一实例抢占并接管；
- `withWorkerLease` 在 `finally` 里释放，续约间隔为 TTL 的 1/3。

进程内 `running` 标志保留，但只用于「防同进程 setInterval 重叠」，不再承担跨实例唯一性。

---

## 6. Phase 5.3D：孤儿预扣与退款恢复

判定不只看时间，按「任务状态 + 租约 + 心跳 + 账务状态」组合：

| 场景 | 判定 | 动作 |
|---|---|---|
| 无任何任务关联，预扣超过宽限期（10 分钟） | 预扣后崩溃 | 退款 + 审计 |
| 任务 running/queued/cancel_requested，租约或心跳仍新鲜 | 可能只是慢 | 跳过 |
| 任务 running，租约过期且心跳停止超过 60s | Worker 已死 | CAS 抢租约 → 置 `lease_expired` → 退款（同事务） |
| 任务 failed / canceled，预扣仍 reserved | 漏退 | 补退 + 审计 |
| 任务 succeeded，预扣仍 reserved | 无法判定 | 置 `review` + 审计，**不退款** |
| 其它未知状态 | 无法判定 | 跳过，下轮再看 |

- 退款与状态迁移在同一事务；`refund` 自身依赖 `status='reserved'` 的原子迁移，天然幂等；
- 每笔动作写 `audit_logs`（`billing.orphan_refund` / `billing.orphan_review`，`username='system'`）；
- 回收函数本身可并发调用（每个决策都有条件更新兜底），生产环境再套一层全局租约减少竞争；
- 单条失败不影响整批，下一轮重试安全。

---

## 7. Phase 5.3F：Schema 与 Migration

### 7.1 变更

| 对象 | 变更 | 用途 |
|---|---|---|
| `tasks.lease_owner` | 新增 TEXT | 租约归属（实例标识） |
| `tasks.lease_token` | 新增 BIGINT NOT NULL DEFAULT 0 | **fencing token**，每次认领 +1 |
| `tasks.lease_heartbeat_at` | 新增 BIGINT | 最后一次续租时间，判断 Worker 是否存活 |
| `worker_leases` | 新表 | 全局唯一 Worker 的数据库租约（name PK + owner/token/expires_at/heartbeat_at） |
| `idx_usage_status` | 新索引 `(status, created_at)` | 孤儿预扣扫描 `WHERE status='reserved' AND created_at < ?`；对账按状态聚合 |

索引没有盲目加：`idx_tasks_status(status, lease_until)` 已能支撑认领查询
（先按 status 等值，再按 lease_until 范围），因此没有为 `lease_until` 单独建索引。

### 7.2 迁移方式

- PostgreSQL：新增 `src/dal/migrations/postgres/0002_concurrency_leases.sql`，
  **未修改** `0001_baseline.sql`；由 Migration Runner 在 advisory lock 下执行；
- SQLite：`db.ts` 的建表语句同步新列/新表，并对老库用 `ALTER TABLE ADD COLUMN` 补列；
- 双库结构由 `schema-diff.mjs` 逐列比对（含默认值、精确类型、索引、CHECK）。

Schema Diff 结果：32 → **33 张表**，38 → **39 个显式索引**，布尔 CHECK 仍为 25 个，
`结构一致`。

---

## 8. 修改文件清单

### 新增

```
src/core/worker-lease.ts                         数据库租约 + fencing（跨实例互斥）
src/modules/billing-reconcile.ts                 孤儿预扣回收 + 定时 Worker
src/dal/migrations/postgres/0002_concurrency_leases.sql   任务租约/Worker 租约/索引
scripts/concurrency-test.mjs                     并发与一致性测试（双驱动）
scripts/phase-5-3-verify.mjs                     5.3 一键验收
docs/architecture/phase-5-3-concurrency-consistency-report.md  本报告
```

### 修改

```
src/dal/types.ts            新增 QueryOptions / RowLock（业务代码不判断驱动）
src/dal/postgres.ts         追加 FOR UPDATE [SKIP LOCKED]，仅允许 SELECT
src/dal/sqlite.ts           lock 选项显式忽略（注释说明原因）
src/dal/index.ts            透传 QueryOptions
src/db.ts                   tasks 三个新列 + worker_leases 表 + idx_usage_status（含老库补列）
src/modules/billing.ts      credit 原子增量；reserve 调整临界区顺序
src/modules/points.ts       awardPoints 原子增量
src/modules/point-shop.ts   支付检查 affectedRows；退款状态机前置；抽出 refundPointOrder
src/modules/tasks.ts        原子认领、fencing 完成/失败、心跳、去掉基于创建时间的超时
src/core/audit.ts           新增 auditSystem（无请求上下文的后台审计）
src/index.ts                启动/停止孤儿回收 Worker
scripts/dal-cleanup-test.mjs  新增 12 项并发边界静态检查
scripts/migration-postgres-test.mjs  适配 0002 迁移与新的表/索引数量
```

---

## 9. 新增测试清单

`scripts/concurrency-test.mjs`（同一套断言跑两个驱动）：

**账务（B1–B9）**
1. 20 并发预扣、余额只够 10 次 → 恰好 10 成功、余额 0、10 条预扣；
2. 20 并发入账 → 余额 +2000，`balance_after` 覆盖 100..2000 无重复；
3. 20 并发积分发放 → 200；
4. 20 并发积分扣减（余额 100，每次 -30）→ 恰好 3 成功，余额 10，无负数；
5. 同一预扣 5 次并发结算 → 只结算一次，余额 940；
6. 同一预扣 5 次并发退款 → 只退 100，余额回 1000；
7. 10 条预扣 ×（结算 vs 退款）并发竞争 → 每条只有确定结果，余额与状态分布吻合；
8. 同一订单 5 次并发支付 → 5 次都成功返回（幂等），积分只入账一次；
9. 同一订单 4 次并发退款 → 只有 1 次成功，积分只扣回一次。

**任务（T1–T4）**
1. 4 个 Worker 并发认领 8 个任务（每个单次最多 2 个）→ 无重复、token 均为 1、分散到多个 Worker；
2. 租约过期后 B 接管（token 2），A 的迟到提交被拒，B 的提交生效；
3. 同一租约 3 次并发提交 → 恰好一次成功；
4. 过期 Worker 无法置失败/退款；当前持有者可以，且退款恰好一次。

**Worker 租约（W1–W2）**
1. 6 个实例并发抢占 → 恰好 1 个；续约成功；过期后接管 token+1；旧持有者续约失败；释放后记录清除；
2. `withWorkerLease` 并发调用只有一个真正执行，结束后租约必被释放。

**孤儿回收（R1–R4）**
1. 5 条无任务孤儿预扣，两个回收器并发 → 合计退款 5 次（不重复），余额复原，5 条审计；
2. 租约仍有效的运行中任务 → 跳过，不因超时误退；
3. 租约过期且无心跳 → 置 `lease_expired` 并退款；
4. 任务 succeeded 但未结算 → 置 `review`，不退款。

**BYOK（Q1）**
1. `maxConcurrent=2` 下 8 个并发准入 → 恰好 2 个通过，6 个 429，账本只记 2 条。

---

## 10. 测试结果

一键命令：

```bash
node --experimental-strip-types --experimental-sqlite scripts/phase-5-3-verify.mjs
```

约 6 分 43 秒，退出码 0。

### 5.3 专项：并发与一致性（`scripts/concurrency-test.mjs`）

| 组 | 覆盖 | SQLite | PostgreSQL |
|---|---|---:|---:|
| B1–B9 | 账务并发：预扣 / 入账 / 积分 / 结算 / 退款 / 订单支付与退款 | 33 / 0 | 33 / 0 |
| T1–T4 | 任务认领、租约接管、fencing、取消与失败竞争 | 15 / 0 | 15 / 0 |
| W1–W2 | 全局 Worker 租约抢占、续约、接管、释放 | 10 / 0 | 10 / 0 |
| R1–R4 | 孤儿预扣回收：并发回收、不误退、过期回收、转人工 | 15 / 0 | 15 / 0 |
| Q1 | BYOK 并发准入上限 | 3 / 0 | 5 / 0 |
| **小计** | | **76 / 0** | **78 / 0** |

### 静态检查与全量回归（`scripts/phase-5-3-verify.mjs`）

| 项 | 通过 / 失败 |
|---|---:|
| TypeScript `--noEmit` | 1 / 0 |
| 架构与并发边界扫描（含本轮新增 12 项） | 33 / 0 |
| 并发 · SQLite | 76 / 0 |
| 并发 · PostgreSQL | 78 / 0 |
| Phase 5.1 + 5.2 全量回归（20 + 9 个套件，含双驱动 E2E） | 1126 / 0 |
| 仓库状态一致性（暂存区 / 条目 / Diff / 临时文件） | 4 / 0 |
| **合计** | **1318 / 0** |

### 过程中出现过的失败与处理

首轮全量验收在 Phase 5.1 回归里报出 4 个失败计数。直接复跑 `dal-async-test`
可以看到其中两条是**硬编码的结构数量断言**：

- `表数量为 32` → 实际 33（新增 `worker_leases`）；
- `索引数量为 38` → 实际 39（新增 `idx_usage_status`）。

处理方式是把断言更新为 33 / 39 并注明来源（而不是放宽成 `>=` 或跳过），
修正后该套件 39/0；全量重跑 1318/0，未再出现失败。

---

## 11. 并发测试的实际规模

| 驱动 | 连接模型 | 并发度 | 说明 |
|---|---|---|---|
| PostgreSQL | 连接池 `PGPOOL_MAX=8`，每个事务独占一条连接 | 20 个并发事务（B1/B2/B3/B4）、5 个并发结算/退款、4 个并发 Worker 认领、6 个并发租约抢占 | 真实多连接，非串行模拟 |
| SQLite | 单连接 FIFO 队列 | 同样的 20/5/4/6 个并发调用 | 部署模型为单实例；并发表现为 Promise 交错，正确性由条件更新保证 |

PostgreSQL 侧额外断言：`poolStats().total >= 2`（确实用了多条连接）、`waiting = 0`（无堆积）。

---

## 12. SQLite / PostgreSQL 一致性

- 同一套 `concurrency-test.mjs` 断言，SQLite 76 项全过，PostgreSQL 78 项全过
  （PG 多出的 2 项是连接池断言）；
- 双驱动 E2E：两侧各 69/0；
- Schema Diff：33 表 / 39 索引 / 25 布尔 CHECK 全对齐；
- 金额、时间、布尔、JSON 的存储形态未变，账务仍全部使用整数最小单位。

---

## 13. 仍未解决的风险

1. **任务并发上限仍是 check-then-act**：`activeTaskCount` 与插入之间隔着上游创建调用，
   两个并发请求可能同时通过上限检查。这是既有行为，本轮未改（改动会牵涉创建流程与退款顺序），
   建议后续用「按用户计数 + 条件插入」或 advisory lock 处理。
2. **SQLite 多进程并发未纳入保障**：SQLite 定位仍是单实例；多进程写同一文件会依赖文件锁与
   busy 超时，本轮不承诺该场景。多实例部署必须使用 PostgreSQL。
3. **对象存储写入不在事务内**：任务完成时先写对象存储与 `media` 行，再迁移任务状态。
   若状态迁移失败会留下孤儿 `media` 行（无引用，不影响账务），后续可加清理任务。
4. **回收器宽限期是经验值**（10 分钟 / 60 秒）：对超长任务，如果 Worker 心跳间隔异常，
   可能被判定为死亡。已通过「租约 + 心跳 + 次数」三重条件降低误判，但仍需观察线上指标。
5. **`review` 状态没有管理端界面**：目前只能通过 SQL/审计日志查看，后续需要补一个
   「待人工处理的预扣」列表。
6. **Worker 租约依赖时钟**：`expires_at` 用应用侧 `now()`，多实例时钟漂移过大时可能提前/延后接管。
   当前同一主机部署无影响；跨机房部署建议改用数据库 `now()`。

---

## 14. Git 状态

```
```
分支：feature/p1-unified-channels
HEAD：6514e1bc9785968fd4797c6815b05f9b44f4ff27（未变）
工作区：91 条目（修改 49 / 删除 1 / 新增 41）
Diff：50 files changed, +2490 / -1852（已跟踪部分）；含 41 个新增文件合计 +12556 / -1852
暂存区：空
未提交、未推送、未部署
```

`git status -uall` 与实际 Diff 的数量一致性由验收脚本 `[D]` 段每次运行自动核对：
`91 vs 91`、`50 vs 50`、暂存区 0、无临时文件残留。
```

---

## 15. 结论

Phase 5.3 的六项子任务全部完成并通过验收：

1. **账务**：余额与积分改为原子增量，消除了并发入账的丢失更新；
   预扣把条件扣款当作临界区，今日上限不再有 check-then-act 窗口；
   订单支付/退款的状态迁移先行，并发下不会重复发/扣积分。
2. **任务**：PostgreSQL 用 `FOR UPDATE SKIP LOCKED` 原子认领，SQLite 用 CAS 更新；
   `lease_token` 作为 fencing token，旧 Worker 失去租约后**写不进任何结果**。
3. **Worker**：按「可并行 / 可重复 / 必须唯一」分类，只有孤儿回收用数据库租约串行化，
   其余保持并行或幂等，没有一刀切。
4. **退款**：孤儿判定结合任务状态、租约与心跳，任务已成功但未结算的记录转人工而不是退款。
5. **结构**：PostgreSQL 新增 `0002` 迁移、SQLite 同步建表与补列，schema-diff 0 差异。
6. **验证**：同一套并发断言在 SQLite（76/0）与 PostgreSQL（78/0，真实 8 连接）上通过，
   加上静态检查与 5.1/5.2 全量回归，合计 **1318 项断言 / 0 失败**。

核心验收标准逐条对照：

| 标准 | 结果 |
|---|---|
| 多实例下同一笔账务不会重复执行 | 满足（原子更新 + 状态机 + 幂等键，B5–B9 / T3–T4） |
| 同一任务不会被多个有效 Worker 同时认领 | 满足（SKIP LOCKED + CAS，T1） |
| 异常退出后能够安全恢复 | 满足（租约过期接管 + fencing + 孤儿回收，T2 / R1–R4） |
| SQLite 与 PostgreSQL 业务结果一致 | 满足（同一套断言 76 vs 78，差异仅为连接池断言） |

**结论：Phase 5.3 完成，具备进入下一阶段的条件。**
剩余风险见第 13 节，均不阻塞；其中「任务并发上限仍是 check-then-act」建议在后续阶段单独处理。

按约定停在此处：未进入 Phase 5.4，未提交、未推送、未部署。
