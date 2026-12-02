# Phase 5.3H：上游任务补偿与账务一致性专项修复

> 范围：只修复 Phase 5.3G 遗留的「上游取消失败仍退款」「上游结果未知按失败退款」
> 「creating 宽限期靠经验值」三类风险。不进入 5.4，不重构无关模块，不修改前端。

- 分支：`feature/p1-unified-channels`
- HEAD：`6514e1bc9785968fd4797c6815b05f9b44f4ff27`（本阶段未产生任何提交）
- 工作区：全部改动未提交、未暂存、未推送、未部署

---

## 0. 执行前保护

| 项目 | 结果 |
| --- | --- |
| 分支 / HEAD | `feature/p1-unified-channels` / `6514e1b`，与 5.3G 报告一致 |
| 暂存区 | 空（`git diff --cached` 无输出） |
| 工作区条目 | 开工实测 97（改 49 / 删 1 / 新增 47），5.3G 报告记录 96 —— 差异见下方说明 |
| 仓库外备份 | `C:\Users\qq308\Desktop\lihuo-backups\p5.3h-baseline-20261123-2005`（robocopy `/MIR`，含 `.git`、已跟踪、未跟踪、未提交修改，8132 文件 / 75.9 MB；`src` `scripts` `docs` `data` `.git` 与源逐目录文件数一致，未改动文件抽样 md5 一致） |
| 补丁快照 | 同目录 `working-tree.patch`（8846 行）、`status-before.txt` |
| 对象快照 | `git stash create` → `008197dd34de5cf08d52e97e8ab11eee6065e385`（不改变工作区，仅留 commit 对象） |
| 破坏性操作 | 全程未执行 `git reset` / `git clean` / `git checkout` / 切分支 / commit / push |

**与上一阶段报告的差异（已分析，未擅自恢复或覆盖）**

5.3G 报告记录工作区 96 条目（改 49 / 删 1 / 新增 46），本阶段开工实测 97 条。
多出的一条是 `lihuo-backups/p5.3h-baseline-20261123-2005/` —— 我做仓库外备份时，
robocopy 在仓库内留下的一份**不完整副本**（1125 文件 / 8 MB；真正的备份在
`Desktop\lihuo-backups`，8132 文件，已校验）。处理方式：把该副本整体移到
`Desktop\lihuo-backups\_accidental-partial-copy-20261123\`（**未删除**），
仓库条目回到 96，与 5.3G 报告完全一致。业务文件零改动、零覆盖。

---

## 1. 审计：改造前的调用链与异常分支

### 1.1 主链路

```
POST /api/generate/video-generations
  ├─ reserve()                     usage_records: reserved（扣余额；Idempotency-Key 唯一）
  ├─ admitTaskSlot()               事务：SELECT users FOR UPDATE → COUNT 活跃 → INSERT tasks(creating)
  ├─ createVideoTask()             事务外调上游（op=video_create，重试策略 connect_only）
  ├─ confirmTaskCreated()          tasks: creating → running（带 status 条件）
  └─ 202 {taskId, providerTaskId}
Worker（每 2s）
  ├─ reapAbandonedAdmissions()     creating 超宽限期 → failed + refund
  ├─ claimTasks()                  running 且租约到期 → CAS（owner + token）
  └─ pollOne()                     poll → 取产物 → 事务内 succeeded + settle
POST /api/tasks/:id/cancel
  ├─ CAS running → cancel_requested
  ├─ cancelVideoTask() / gatewayRequest(DELETE)   ← 异常被吞掉
  └─ cancel_requested → canceled + refund
后台
  ├─ billing-reconcile             reserved 孤儿回收（5.3D）
  └─ （无）                        上游补偿核对 ← 本阶段新增
```

### 1.2 改造前的问题分支

| # | 现场 | 改造前行为 | 后果 |
| --- | --- | --- | --- |
| 1 | 取消返回 405/501（Provider 无取消能力） | 异常被 `catch {}` 吞掉，仍 `canceled` + 全额退款 | 上游继续跑并计费，离火已退款 |
| 2 | 取消返回 500 | 同上 | 同上 |
| 3 | 取消请求超时 / 连接中断 | 同上 | 上游状态未知却直接退款 |
| 4 | 上游回 409「任务已完成」 | 同上 | 用户拿到成品却免费 |
| 5 | 创建阶段 `upstream_timeout`（请求已发出） | `provider_create_failed` + 退款 | 上游已建任务并计费，本地已退款 |
| 6 | 创建 2xx 但响应体没有 task id | `provider_task_id_missing` + 退款 | 同上 |
| 7 | 上游已返回 id，`confirmTaskCreated` 失败 | 尽力取消（异常吞掉）→ 退款 | 取消未成功时同上 |
| 8 | 进程在「上游已创建、尚未写回 id」时崩溃 | creating 超宽限期 → failed + 退款 | 无 id 无法轮询、无法取消，钱退了但上游仍在跑 |
| 9 | 上述任一情况 | 无补偿记录、无核对入口 | 事后无法复盘；`tasks.result` 里只有一段自由文本 |

根因是同一个：**把「传输结果」直接当成「业务结论」**。超时、连接重置、405/500
都被折叠成「失败」，而「失败」在计费层等价于「全额退款」。

---

## 2. 修复总览

| 风险 | 修复 |
| --- | --- |
| P0 取消异常被吞 | 新增 `cancelUpstream()`：所有分支落到 5 种结论之一；只有 `cancelled` 允许自动退款 |
| P0 取消失败仍退款 | `applyCancelOutcome()`：非 `cancelled` → 任务置 `canceled` + **预扣转 review** + 补偿记录，保留上游标识与取消结论 |
| P0 创建超时即退款 | `classifyCreateError/Http()`：区分 `rejected`（可退款）与 `unknown`（禁止退款） |
| P0 上游已创建但本地未落库 | `handlePersistFailure()`：先取消，按取消结论决定钱；未知则 review + 补偿 |
| P0 崩溃遗留 creating | 回收器改为「先用幂等键重放确认，再决定」；确认不了就 review，不退款 |
| P1 宽限期经验值 | 配置化 `VIDEO_ADMISSION_GRACE_SECONDS`，由网关超时推导默认值，越界拒绝启动；进程内在途占位不回收 |
| P1 重复创建 | 稳定幂等键 `lihuo-video-<taskId>`；只有声明幂等的渠道才发送、才允许重放一次 |
| P1 无补偿机制 | 新表 `task_compensations` + 核对 Worker：记录尝试次数、最后错误、Provider 结果、下次核对时间 |

**新增/修改文件**

| 文件 | 说明 |
| --- | --- |
| `src/core/upstream-outcome.ts` | 新增。创建/取消/轮询结果的纯函数判定矩阵 |
| `src/core/channel/capabilities.ts` | 新增。渠道幂等能力判定（默认不支持） |
| `src/modules/task-compensation.ts` | 新增。补偿记录、认领、核对、后台 Worker |
| `src/dal/migrations/postgres/0004_task_compensations.sql` | 新增。PG 迁移 |
| `src/modules/tasks.ts` | 重写创建/取消/回收三条链路的账务决策 |
| `src/modules/billing.ts` | 新增 `markUsageReview()`（reserved → review，原子迁移） |
| `src/core/channel/executor.ts` | 支持 `idempotencyKey` / 取消超时覆盖 |
| `src/core/channel/providers/openai.ts` | 幂等渠道在创建请求上带 `Idempotency-Key` |
| `src/core/channel/providers/mock.ts` | 新增创建/取消/轮询故障注入与幂等去重（测试基础设施） |
| `src/core/channel/types.ts` | `AttemptContext.idempotencyKey` |
| `src/env.ts` | `env.video.*`；非法宽限期进入 `assertCriticalConfig` |
| `src/db.ts` | SQLite 建 `task_compensations` + 3 个索引 |
| `src/index.ts` | 启停补偿核对 Worker |
| `src/modules/admin.ts` | 只读接口 `GET /api/admin/task-compensations` |
| `.env.example` | 新增 5.3H 配置说明 |
| `scripts/upstream-outcome-test.mjs` | 新增。判定矩阵 + 配置校验（66 断言） |
| `scripts/upstream-compensation-test.mjs` | 新增。端到端 + 进程内补偿测试（88 断言 × 2 驱动） |
| `scripts/concurrency-test.mjs` | [A2] 期望值随语义更新（回收 → review 而非退款） |
| `scripts/migration-postgres-test.mjs` | 表/索引/版本数量更新（34 表 / 42 索引 / 0004） |
| `scripts/phase-5-3-verify.mjs` | 接入 5.3H 三个子测试 |

---

## 3. 新状态机

### 3.1 任务（tasks.status）

```
creating ──confirm──▶ running ──poll ok──▶ succeeded
   │                    │
   │                    ├──poll failed / 404 / 尝试次数耗尽──▶ failed
   │                    └──用户取消──▶ cancel_requested
   │                                        ├──上游确认 cancelled──────────▶ canceled（退款）
   │                                        └──其他四种结论────────────────▶ canceled（error_code=cancel_unconfirmed:*）
   │
   ├──上游明确拒绝 / 重放确认未创建──────────▶ failed（provider_create_rejected:*）
   ├──落库失败 + 取消确认───────────────────▶ failed（persist_failed，退款）
   ├──落库失败 + 取消未确认─────────────────▶ failed（persist_unconfirmed:*，review）
   ├──结果未知─────────────────────────────▶ failed（create_unknown:*，review）
   └──崩溃超期 + 幂等重放确认已创建──────────▶ running（恢复，不退款）
```

> 说明：`failed` 在这里只表示「本地不再占用名额」，**不再等价于「已退款」**。
> 钱的状态由 `usage_records.status` 单独表达，两者通过补偿记录关联。

### 3.2 预扣（usage_records.status）

```
reserved ──settle──▶ settled
    │
    ├──refund──▶ refunded                 （上游确认停止 / 明确未受理）
    │
    └──markUsageReview──▶ review ──人工结算──▶ settled
                              └──人工退款──▶ refunded
```

`review` 是本阶段新增的关键中间态：**金额不动、余额不动**，等人工依据补偿证据处置。
`markUsageReview` 带 `WHERE status='reserved'`，并发只有一次成功。

### 3.3 补偿（task_compensations.status）

```
pending ──claim(CAS+租约)──▶ checking ──┬─ 上游仍在跑 ──▶ pending（退避重试）
                                        ├─ 上游已结束/不存在/查不清 ──▶ needs_attention
                                        ├─ 重试次数耗尽 ──▶ exhausted
                                        └─ 确认无需处置 ──▶ resolved
```

---

## 4. 取消结果处理矩阵

| 上游响应 / 异常 | 结论 | 任务 | 预扣 | 是否自动退款 |
| --- | --- | --- | --- | --- |
| 2xx | `cancelled` | `canceled` | `refunded` | ✅ |
| 404 / 410 | `already_finished` | `canceled` + `cancel_unconfirmed:already_finished` | `review` | ❌ |
| 409 且响应体状态为终态 | `already_finished` | 同上 | `review` | ❌ |
| 405 / 501 | `unsupported` | `canceled` + `cancel_unconfirmed:unsupported` | `review` | ❌ |
| 其他 4xx / 5xx | `failed` | `canceled` + `cancel_unconfirmed:failed` | `review` | ❌ |
| 408 / 425 | `unknown` | `canceled` + `cancel_unconfirmed:unknown` | `review` | ❌ |
| 超时 / 连接中断 / 未分类异常 | `unknown` | 同上 | `review` | ❌ |
| 适配器不支持 `video_cancel` | `unsupported` | 同上 | `review` | ❌ |
| 选路失败（请求未发出） | `failed` | 同上 | `review` | ❌ |

对 `already_finished` 会额外做一次只读轮询，把上游最终状态写进补偿的
`provider_result`，但**不据此改账**（上游是否已计费无法从接口确认）。

---

## 5. 上游创建结果未知的恢复流程

### 5.1 判定

| 现场 | 结论 | 依据 |
| --- | --- | --- |
| 4xx（400/401/403/404/405/413/415/422/429） | `rejected` | 上游明确拒绝，且这类状态不会伴随资源创建 |
| 5xx + JSON 错误体（含 `error`/`message`） | `rejected` | 上游应用层已给出明确答复 |
| 5xx + HTML / 空响应体 | `unknown` | 多半是中间层故障，可能已转发 |
| 408 / 409 / 425 | `unknown` | 请求可能已进入上游，或命中幂等键 |
| 2xx 但无任务 ID | `unknown` | 上游可能已创建，只是响应形状不符 |
| `upstream_timeout` / `upstream_unreachable` / 响应体超限 | `unknown` | 请求已发出，响应丢失 |
| `no_available_channel` / 不支持的操作 / 密钥不可读 / 地址非法 | `rejected` | 请求根本没发出去 |

### 5.2 恢复动作

```
创建 → unknown
   │
   ├─ 可用渠道全部声明幂等（providerOptions.videoIdempotentCreate=true）
   │     └─ 用同一幂等键重放一次
   │           ├─ 2xx + id → 恢复：走正常 confirm（记账不变）
   │           ├─ rejected  → 确认未创建 → failed + 退款
   │           └─ unknown   → failed + review + 补偿（needs_attention）
   │
   └─ 未声明幂等
         └─ failed + review + 补偿（needs_attention）  ← 绝不重试
```

进程崩溃（creating 超宽限期）走同一套判定，只是重放发生在回收器里：

```
creating 超宽限期（且不在本进程在途集合）
   ├─ 幂等可用 → 重放 → 已创建：恢复到 running（不退款）
   │                    → 明确拒绝：failed + 退款
   │                    → 仍未知：failed + review + 补偿
   └─ 幂等不可用 → failed + review + 补偿（不退款、不重试）
```

> 设计保证：任务行（`tasks`，status=`creating`）在**上游调用之前**写入，幂等键由
> 任务 ID 推导。因此不存在「上游有任务、本地连一条记录都没有」的窗口 ——
> 唯一无法观测的是「上游已受理但响应丢失」，它会被补偿表以 `create_unknown` 记下。

### 5.3 幂等键

- 键值：`lihuo-video-<taskId>`，由任务 ID 推导，**不落库也不需要落库**，崩溃后可重新算出。
- 只有声明幂等的渠道才把键写进上游请求头（`Idempotency-Key`），避免给人「重试安全」的错觉。
- 重放仅一次：第一次未知已说明链路不稳，继续重放只会放大上游压力。

### 5.4 客户端重试

接口的 `Idempotency-Key` 只保证「同一 key 不会扣两次钱」，**不保证不会建两个上游任务**：
客户端超时后用新 key 重试仍会创建新任务。本次未改客户端协议，作为残余风险记录
（建议前端在超时重试时复用原 key）。

---

## 6. creating 宽限期：配置与依据

| 项目 | 内容 |
| --- | --- |
| 配置项 | `VIDEO_ADMISSION_GRACE_SECONDS` |
| 默认值 | `min(3600, max(300, ceil(NEW_API_TIMEOUT_MS/1000) + 120))`，默认网关超时 120s → **300s** |
| 合法范围 | `[120, 3600]` 的整数 |
| 非法值 | 写入 `assertCriticalConfig()`：**启动直接失败**，不静默回退 |
| 进程内保护 | `inflightAdmissions` 集合：本进程还在等上游响应的占位，回收器一律跳过 |
| 超时后动作 | 先核对上游（幂等重放）；确认未创建才退款，否则 review |

依据：
1. 宽限期必须 > 单次上游创建请求的最长合法耗时。渠道默认 `timeout_ms=120s`，
   加上建连、排队与网关自身重试，300s 是保守下界。
2. 上界 3600s 防止把「几小时前的占位」当成刚发生的请求而无限拖延名额回收。
3. 不再把「超过 N 分钟」当作充分条件 —— 超时只是**触发核对**的信号，不是退款依据。

---

## 7. 补偿核对机制

表 `task_compensations`（详见第 9 节）记录：类型、状态、用户、预扣 ID、任务 ID、
Provider/渠道/上游模型、`provider_task_id`、`provider_request_id`、幂等键、尝试次数、
最后错误、Provider 结果（JSON）、下次核对时间、租约、创建/更新/解决时间。

核对 Worker（`video.compensation_reconcile`，数据库租约保证全局唯一）每 60s 扫一批：

| 场景 | 核对动作 | 结论 |
| --- | --- | --- |
| 1. 本地有任务，上游任务不存在（404） | 轮询 | `needs_attention` + 证据 `state=missing` |
| 2. 上游任务存在，本地未落库 | 轮询 `provider_task_id` | 记录上游状态，`needs_attention` |
| 3. 上游已完成，本地仍在跑 | 由任务 Worker 正常轮询结算 | 补偿侧只做证据补充 |
| 4. 本地已退款，上游仍在执行/已完成 | 轮询 + 校验预扣状态 | `needs_attention` + `moneyRisk=true` + 专项审计 |
| 5. 预扣仍 reserved，任务已成功 | 由 5.3D 孤儿回收处理 | 转 `review`，不退款 |
| 6. 补偿多次失败 | 退避重试至上限 | `exhausted` + 审计 |

硬约束：**核对器不做任何账务动作**。它只写证据和状态，钱由管理员在
`/api/admin/usage-reviews/:id/settle|refund` 处置。这样「重复扣款/重复结算/重复退款」
在结构上就不可能由后台产生。

---

## 8. 新增测试与执行结果

| 测试 | 覆盖 | 结果 |
| --- | --- | --- |
| `scripts/upstream-outcome-test.mjs` | 创建异常/HTTP 矩阵、取消五态、轮询状态、宽限期配置校验 | **66 / 0** |
| `scripts/upstream-compensation-test.mjs`（SQLite） | 取消 6 组、创建 4 组、落库失败 2 组、崩溃恢复 3 组、补偿核对 6 组 | **88 / 0** |
| `scripts/upstream-compensation-test.mjs`（PostgreSQL） | 同上（真实多连接） | **88 / 0** |
| `scripts/concurrency-test.mjs` | [A2] 改为「回收不退款 + 不重复建补偿」 | **114 / 0**（SQLite）· **116 / 0**（PG） |
| `scripts/task-admission-test.mjs` | 5.3G 回归 | **30 / 0** × 2 驱动 |
| `scripts/review-admin-test.mjs` | 5.3G 回归 | **45 / 0** × 2 驱动 |
| `scripts/migration-postgres-test.mjs` | 迁移/表数/索引数/版本 | **47 / 0** |
| `scripts/dal-async-test.mjs` | DAL 基础 + Schema 数量 | **39 / 0** |
| `scripts/phase-5-3-verify.mjs` 全量 | 见第 10 节 | **1786 / 0** |

专项测试覆盖的具体场景：

**取消（6 组）**
- 取消成功 → `canceled` + 全额退款 + 预扣 `refunded`
- 405 不支持 → `unsupported` + `review` + 余额不动 + 补偿带 `provider_task_id`
- 500 失败 → `failed` + `review` + 审计 `video.cancel_unconfirmed`
- 超时 → `unknown` + `review`
- 409 已完成 → `already_finished` + `review` + 补偿记录上游最终状态
- 重复取消 → 第二次 409，余额只恢复一次，无额外退款审计

**创建（4 组）**
- 400 明确失败 → 退款、任务 `provider_create_rejected:*`、无补偿
- 响应丢失 + 渠道无幂等 → 503 `task_created_unknown`、`review`、补偿 `needs_attention`、`route_decisions` 仅 1 条（无盲目重试）、名额释放
- 响应丢失 + 渠道有幂等 → 202、`running`、`route_decisions` 恰好 2 条、审计 `video.create_replay` 中 `reused=true`
- 2xx 无任务 ID → 503、`review`

**落库失败与崩溃恢复（5 组）**
- 落库失败 + 取消失败 → `persist_unconfirmed`、`review`、`result` 保留 `vid_*`、补偿保留请求 ID 与原因
- 落库失败 + 取消成功 → 全额退款
- 崩溃占位 + 幂等 → 重放恢复 `running`、预扣仍 `reserved`
- 崩溃占位 + 幂等 + 明确拒绝 → 退款
- 崩溃占位 + 幂等 + 仍未知 → `review`

**补偿核对（6 组）**
- 5 路并发核对 → 只认领 1 次、`attempts` 只 +1
- 上游任务不存在（404）→ `needs_attention`，证据 `state=missing`，不动账
- 本地已退款 + 上游已完成 → `moneyRisk=true` + 专项审计
- 补偿核对与人工退款并发 → 三次调用只退一次
- 管理端列表接口可用且字段完整
- 每个测试账户 `余额 + 冻结 + 已花费 = 初始额度`

---

## 9. 数据库 Migration

`src/dal/migrations/postgres/0004_task_compensations.sql`：

- 新建 `task_compensations`，类型约定与 baseline 一致（时间/计数 `BIGINT`，JSON `TEXT`）；
- 3 个索引：`idx_compensation_dedupe`（唯一）、`idx_compensation_due(status,next_check_at)`、`idx_compensation_usage(usage_record_id)`；
- 不修改 0001/0002/0003；不删除/不改写任何历史数据；
- SQLite 侧在 `src/db.ts` 用 `CREATE TABLE IF NOT EXISTS` 同步建表（旧库升级无需手工操作）。

影响面：PG 表 33 → 34，显式索引 39 → 42；`schema-diff` 双库结构仍完全一致。

---

## 10. 验收执行记录

命令：`node --experimental-strip-types --experimental-sqlite scripts/phase-5-3-verify.mjs`

| # | 项目 | 结果 |
| --- | --- | --- |
| 1 | TypeScript 检查（`tsc --noEmit`） | 通过，0 错误 |
| 2 | Phase 5.1 回归（`phase-5-1-verify.mjs`，含 E2E / 渠道 / BYOK / 安全 / 冒烟） | 698 / 0 |
| 3 | Phase 5.2 回归（`phase-5-2-verify.mjs`，含 SQLite+PG E2E、迁移、schema-diff、双驱动） | 1126 / 0 |
| 4 | Phase 5.3 / 5.3G 回归（并发、准入、Review） | 114+116 / 30+30 / 45+45，全 0 失败 |
| 5 | 新增 5.3H 专项（判定矩阵 + 补偿 SQLite/PG） | 66 / 88 / 88，全 0 失败 |
| 6 | SQLite E2E | 69 / 0（包含在 5.1 回归内） |
| 7 | PostgreSQL E2E | 69 / 0（包含在 5.2 回归内） |
| 8 | Schema 与 Migration（含 `schema-diff` 双库逐项比对） | 迁移 47 / 0；结构「表、列、精确类型、可空、自增、默认值、主键、唯一约束、外键、索引、CHECK 全部对齐」 |
| 9 | Git 工作区状态 | 暂存区 0、条目自洽 106 vs 106、Diff 53 vs 53、无临时文件残留 |

**合计：1786 通过 / 0 失败**（Phase 5.3G 时为 1534，本阶段净增 252 条断言）。

---

## 11. 未解决风险

1. **5xx 判定假设**：带 JSON 错误体的 5xx 被判为「上游应用已明确拒绝 → 可退款」。
   如果某个中转层把自己的超时包装成 JSON 500，会被误判为未受理。缓解：此类退款前
   上游尚未返回任务 ID，若事后发现重复扣费，补偿表里没有记录可供追查 —— 这是本阶段
   最需要人工关注的一条假设。
2. **取消成功即退款**：上游确认取消后自动全额退款。若上游对「已开始的生成」仍按比例
   计费，平台会承担这部分成本（接口不返回实际费用，无法区分）。
3. **幂等能力靠声明**：`videoIdempotentCreate` 默认关闭，打开后完全信任上游按
   `Idempotency-Key` 去重；上游若忽略该头，重放会真的创建第二个任务。
4. **客户端超时重试**：同一 `Idempotency-Key` 只防重复扣款，不防重复建任务（见 5.4）。
5. **补偿核对依赖应用侧时钟**：`next_check_at` / 租约都用应用进程时间，多机时钟漂移
   会改变核对节奏（不影响账务正确性，只影响及时性）。
6. **对象存储仍在事务外**：视频产物先落盘再迁移状态，落盘成功而状态迁移失败时
   由 `discardArtifact` 清理；进程在两者之间崩溃会留下无主对象（5.3 已记录）。
7. **`review` 队列需要人工消化**：本阶段刻意不自动退款，运营侧需要有处理流程，
   否则预扣会长期挂在 `review`（资金不会丢，但对账会显示未结清）。
8. **前端未做浏览器验收**：`/api/admin/task-compensations` 只有接口，未接页面
   （按约定不改前端并行工作区）。

---

## 12. Git 状态

| 项目 | 值 |
| --- | --- |
| 分支 | `feature/p1-unified-channels` |
| HEAD | `6514e1bc9785968fd4797c6815b05f9b44f4ff27`（未变） |
| 暂存区 | 空 |
| 工作区 | 106 条目（修改 52 / 删除 1 / 新增 53），基线 96（49/1/46）→ 净增 10 |
| 本阶段新增文件 | 7 个：`src/core/upstream-outcome.ts`、`src/core/channel/capabilities.ts`、`src/modules/task-compensation.ts`、`src/dal/migrations/postgres/0004_task_compensations.sql`、`scripts/upstream-outcome-test.mjs`、`scripts/upstream-compensation-test.mjs`、本报告 |
| 本阶段新增修改 | 3 个：`src/core/channel/types.ts`、`src/core/channel/providers/openai.ts`、`src/core/channel/providers/mock.ts`（其余 9 个修改文件此前已是 M 状态） |
| 提交 / 推送 / 部署 | 均未执行 |

前端工作区（`Desktop/lihuo`）本阶段**零改动**。
