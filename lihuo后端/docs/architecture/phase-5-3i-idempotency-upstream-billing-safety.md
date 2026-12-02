# Phase 5.3I：任务幂等、上游状态确认与账务安全专项加固

> 目标：把「上游到底受理了没有」「到底收钱了没有」「同一个客户端请求是不是已经处理过」
> 从猜测变成可持久化、可核对、可审计的事实。不进入 5.4。

- 分支：`feature/p1-unified-channels`
- HEAD：`6514e1bc9785968fd4797c6815b05f9b44f4ff27`（本阶段未产生任何提交）
- 工作区：109 条目（改 52 / 删 1 / 新增 56），全部未暂存、未提交、未推送、未部署

---

## 0. 执行前保护

| 项目 | 结果 |
| --- | --- |
| 分支 / HEAD | `feature/p1-unified-channels` / `6514e1b`，与 5.3H 交付一致 |
| 暂存区 | 空 |
| 开工工作区 | 106 条目（改 52 / 删 1 / 新增 53），与 5.3H 报告一致 |
| 仓库外备份 | `C:\Users\qq308\Desktop\lihuo-backups\p5.3i-baseline-20261123-2125`（robocopy `/MIR`，7089 文件 / 76.3 MB，含 `.git`、已跟踪、未跟踪与未提交修改） |
| 备份校验 | `src` 77/77、`scripts` 46/46、`docs` 26/26、`data` 25/25 文件数一致；未改动文件抽样 md5 一致；`working-tree.patch`（sha256 `470878af…d2300`）与 `status-before.txt` 同目录留存 |
| 附加快照 | `git stash create` → `dd9b66360a1d03af66c529fecb94a51fb77b3238`（不改变工作区） |
| 仓库污染检查 | 备份完成后立即复查 `git status` 仍为 106 条，未在仓库内产生副本 |
| 破坏性操作 | 未执行 `git reset` / `git clean` / `git checkout` / 切分支 / commit / push |

---

## 1. 当前实现审计结果

审计对象：`src/modules/tasks.ts`、`src/modules/billing.ts`、`src/modules/task-compensation.ts`、
`src/modules/admin.ts`、`src/core/upstream-outcome.ts`、`src/core/channel/{executor,capabilities,providers/mock,providers/openai}.ts`、
`src/db.ts`、`src/env.ts`、`src/dal/migrations/postgres/*`、相关脚本。

审计结论（与 5.3H 报告逐项对照，未发现报告与代码不一致）：

| # | 5.3H 遗留风险 | 代码现状（5.3I 开工时） | 影响 |
| --- | --- | --- | --- |
| 1 | 中转层把超时包装成 JSON 5xx | `classifyCreateHttp`：`5xx + JSON 错误体 → rejected` | 上游已建任务、本地已退款 |
| 2 | 取消成功 ≠ 零费用 | `applyCancelOutcome`：`cancelled → refund()` | 上游按比例计费时平台承担成本 |
| 3 | 声明幂等 ≠ 真幂等 | `videoIdempotentCreate()` 读 `providerOptions` 直接当作能力 | 上游忽略 `Idempotency-Key` 时会重复创建 |
| 4 | 客户端换新键重试 | 幂等只到 `usage_records(user_id, idempotency_key)`：重复键返回 409，不保存原结果 | 客户端只能换键重来 → 第二个任务 |
| 5 | Review 队列无运营闭环 | 只有列表/详情/结算/退款，无统计、无阈值、无告警 | 队列积压不可观测 |

额外发现的两个实现细节（本阶段一并处理）：

- `usage_records` 的幂等索引不区分接口：同一个键用在两个接口会互相顶掉。
- 预扣记录里的幂等键没有「尝试次数」维度：一个已被安全拒绝的键无法在同键重试时复用（会撞旧记录）。

---

## 2. 修改文件清单

| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `src/core/upstream-outcome.ts` | 改写 | 5xx 一律 unknown；4xx 需 Provider 拒绝语义；新增费用信号解析 |
| `src/modules/request-idempotency.ts` | 新增 | 客户端请求幂等：占键、指纹、状态机、崩溃恢复、同键重放 |
| `src/core/channel/capabilities.ts` | 改写 | `declared/verified/unsupported/unknown` 四级 + 验证记录 + 重放准入 |
| `src/modules/tasks.ts` | 改写 | 创建路由接入幂等；取消按「取消结论 × 费用结论」结算；补偿链路同步幂等状态 |
| `src/modules/admin.ts` | 修改 | 能力查询/验证接口；Review 统计、每日汇总、告警、原因/渠道筛选 |
| `src/modules/billing.ts` | 未改 | `refund/settle/markUsageReview` 的条件迁移已满足复用要求 |
| `src/db.ts` | 修改 | SQLite 建 `request_idempotency`、`provider_capability_verifications` |
| `src/dal/migrations/postgres/0005_request_idempotency_capabilities.sql` | 新增 | PG 迁移（不改历史迁移） |
| `src/core/channel/providers/mock.ts` | 修改 | 新增 `error500_created` / `error400_relay` / 取消费用三态 / 轮询费用信号 |
| `src/env.ts` | 修改 | 幂等与 Review 阈值配置 + 启动期边界校验 |
| `.env.example` | 修改 | 新增配置说明 |
| `scripts/idempotency-billing-safety-test.mjs` | 新增 | 5.3I 专项（幂等 / 受理 / 能力 / Review 统计） |
| `scripts/upstream-outcome-test.mjs` | 改写 | 新的判定矩阵 + 费用矩阵 + 配置边界（92 断言） |
| `scripts/upstream-compensation-test.mjs` | 修改 | 取消用例补费用三态；重放前先记录 verified |
| `scripts/task-admission-test.mjs` | 修改 | 同键重试语义（202 原任务）、5xx → 503 未知、明确拒绝才退款 |
| `scripts/tasks-async-test.mjs` | 修改 | 取消渠道显式无费用；故障渠道改为明确拒绝 |
| `scripts/security-test.mjs` | 修改 | 取消不再自动退款，改为断言「只扣一次、余额不退回」 |
| `scripts/dal-async-test.mjs` / `scripts/migration-postgres-test.mjs` | 修改 | 表/索引/迁移版本数量（36 表 / 45 索引 / 0005） |
| `scripts/phase-5-3-verify.mjs` | 修改 | 接入 5.3I 双驱动测试 |

---

## 3. 新的任务创建状态机

### 3.1 三层状态分离

```
┌─ 请求层 request_idempotency.status ──────────────────────────────┐
│ creating → accepted | not_accepted | unknown                     │
│      ↑         ↑            ↑            │                        │
│      │         │            │            └─ 核实后 → accepted/not_accepted
│      └─ abandoned（本地拒绝，可同键重试）                          │
└──────────────────────────────────────────────────────────────────┘
┌─ 任务层 tasks.status ────────────────────────────────────────────┐
│ creating → running → succeeded | failed | canceled               │
└──────────────────────────────────────────────────────────────────┘
┌─ 资金层 usage_records.status ────────────────────────────────────┐
│ reserved → settled | refunded | review → settled | refunded      │
└──────────────────────────────────────────────────────────────────┘
```

三层各自单调、互相通过 id 关联：**「任务失败」不再等价于「已退款」，「请求已受理」也不等于「任务成功」**。

### 3.2 创建流程（含幂等）

```
POST /api/generate/video-generations
  ├─ 校验 Idempotency-Key（格式/长度）
  ├─ claimRequest(user, endpoint, key, fingerprint)
  │    ├─ conflict  → 409 idempotency_key_reused
  │    ├─ in_progress → 409 request_in_progress（不创建新任务）
  │    ├─ replay    → 返回原结论（accepted 202 / unknown 503 / not_accepted 原状态）
  │    └─ new       → 继续
  ├─ reserve()                       资金层 reserved（幂等键按 endpoint+attempt 隔离）
  ├─ admitTaskSlot()                 任务层 creating + 请求层 task_id（同一事务）
  ├─ createVideoTask()               事务外调用上游
  │    ├─ accepted      → markAccepted + confirmTaskCreated → running → 202
  │    ├─ not_accepted  → markNotAccepted + failed + refund
  │    └─ unknown       → markUnknown + failed + review + 补偿（不退款）
  └─ 落库失败 → 先取消 → 按「取消结论 × 费用结论」处理（见第 6 节）
```

`creating` 记录超过 `IDEMPOTENCY_CLAIM_TIMEOUT_SECONDS` 后的处理：

| 记录里有没有 task_id | 结论 | 动作 |
| --- | --- | --- |
| 有 | 上游可能已受理（进程崩在写回之前） | 记录转 `unknown`，同键重试返回 503，不创建新任务 |
| 无 | 可证明上游从未被调用（任务行与记录同事务写入） | 允许同键重新占用 |

---

## 4. 客户端请求幂等机制

### 4.1 作用域与键约束

- 唯一约束：`UNIQUE(user_id, endpoint, idempotency_key)` —— 不同用户、不同接口互不影响。
- 键格式：8–`IDEMPOTENCY_KEY_MAX_LENGTH`（默认 128）个字符，字符集 `[A-Za-z0-9._:+-]`；
  过短、超长、含空格/中文等一律 400 `invalid_idempotency_key`。
- **不接受**从请求正文推导的键：只认 `Idempotency-Key` 请求头，避免"相同提示词被当成同一请求"。

### 4.2 持久化内容（`request_idempotency`）

用户、endpoint、key、请求指纹（sha256，不存正文）、状态、受理状态、task_id、usage_record_id、
provider/channel/provider_task_id、尝试次数、原响应状态与错误码、最后错误、未知原因、
创建/更新时间、过期时间（保留策略提示，不自动删除）。

### 4.3 重复请求处理

| 原请求状态 | 重试行为 | HTTP |
| --- | --- | --- |
| creating（未超时） | 返回处理中，不创建新任务 | 409 `request_in_progress` |
| accepted | 返回原 taskId（含当前任务状态） | 202 + `replayed:true` |
| unknown | 返回原结论，进入核对流程，不重新创建 | 503 `task_created_unknown` |
| not_accepted | 返回原状态码与原错误码 | 原状态（如 400） |
| abandoned | 重新占用并正常处理 | 正常流程 |
| 参数指纹不同 | 拒绝 | 409 `idempotency_key_reused` |

### 4.4 客户端换新键

服务端无法从两个不同键证明是同一意图，因此：

1. 文档要求同一次逻辑操作重试必须复用原键（`.env.example` 与报告第 14 节）；
2. 提供 `GET /api/idempotency/:key?endpoint=video-generations` 查询原请求状态；
3. 同键在 `creating` / `unknown` 时**不会**释放旧预扣，也不会因为客户端重发而新建任务；
4. 不按「相同参数」自动合并两次请求 —— 那会误伤合法的重复生成。

---

## 5. Provider 受理状态分类规则

### 5.1 三态定义

- `accepted`：拿到可解析的上游任务 ID；
- `not_accepted`：有**可验证的拒绝语义**，且该语义保证没有创建资源；
- `unknown`：其余一切情况（默认）。

### 5.2 明确不作为「未受理」证据的信息（对应需求 3.1）

HTTP 500/502/503/504、任意 JSON 错误响应、`error`/`message`/`success=false` 字段、
连接超时、响应解析失败、中转服务通用错误码 —— 全部**不再**作为拒绝证据。

### 5.3 规则表

| 输入 | 判定 | 依据 |
| --- | --- | --- |
| 5xx（任意响应体） | unknown | 中转层可能把上游超时包装成自己的 5xx |
| 3xx | unknown | 请求可能已进入上游；executor 不跟随跳转 |
| 408 / 409 / 425 | unknown | 请求可能已在处理，或命中幂等键 |
| 401 / 403 / 429 | not_accepted | 鉴权/限流层拒绝，不会创建资源 |
| 400/404/405/413/415/422 + `error.type ∈ {invalid_request_error, authentication_error, permission_error, not_found_error, unprocessable_entity_error, invalid_api_key, unsupported_parameter, unsupported_value, invalid_value}` | not_accepted | Provider 自己的请求级拒绝语义（OpenAI 兼容协议） |
| 4xx + 中转层类型（`new_api_error` / `one_api_error` / `system_error` / `upstream_error` / `channel_error` …） | unknown | 中转层自造错误 |
| 4xx 无 type/code、HTML、空响应体 | unknown | 无法证明未受理 |
| 2xx 但无任务 ID | unknown | 上游可能已创建，响应形状不符 |
| 连接超时 / 连接重置 / 响应体超限 | unknown | 请求可能已送达 |
| 选路失败 / 密钥不可读 / 地址非法 / 适配器不支持 | not_accepted | 请求根本没发出去 |

### 5.4 未知结果的行为

保留预扣、保留幂等记录、保留创建请求标识（taskId + idempotency key）、**不重新创建**、
**不自动退款**；先尝试用上游查询接口核对（补偿器），核不清就进 Review；
审计记录 request id、provider、错误类型、HTTP 状态、核对时间。
日志与审计只写脱敏后的错误摘要，不写 API Key / Authorization / 完整请求体。

---

## 6. 取消状态与费用状态的独立规则

### 6.1 两个维度

取消结论：`cancelled / already_finished / unsupported / failed / unknown`
费用结论：`no_charge_confirmed / partial_charge_confirmed / full_charge_confirmed / charge_unknown`

费用只从**上游显式字段**解析（`charged`、`charge`、`billing.status`、`cost_cents`、`usage.cost_cents`），
不从「取消成功」「状态 failed」推断；`charged:true` 但没金额也算 `charge_unknown`（不拿预扣当实际费用）。

### 6.2 处理矩阵（已实现）

| 取消结果 | 费用结果 | 处理 | 代码路径 |
| --- | --- | --- | --- |
| cancelled | no_charge_confirmed | 自动全额退款 | `refund()` |
| cancelled | partial_charge_confirmed | 按实际费用结算 | `settle(costCents)` |
| cancelled | full_charge_confirmed | 按实际费用结算 | `settle(costCents)` |
| cancelled | charge_unknown | Review | `markUsageReview()` + 补偿 |
| already_finished | no_charge_confirmed | 自动全额退款 | `refund()` |
| already_finished | 部分/完整费用 | 按实际费用结算 | `settle(costCents)` |
| already_finished | charge_unknown | Review | `markUsageReview()` + 补偿 |
| unsupported / failed / unknown | 任意 | Review | `markUsageReview()` + 补偿 |

任务状态统一置 `canceled`，`error_code` 区分 `canceled_charged` / `cancel_unconfirmed:*`。
所有迁移都在事务内、带 `WHERE status='cancel_requested'` 条件；重复取消第二次返回 409，
重复结算/退款由 billing 的条件迁移兜底。

> 唯一允许「没有上游任务也退款」的场景：任务没有 `provider_task_id`（可证明上游从未创建）。

---

## 7. Provider 幂等能力验证机制

| 等级 | 含义 | 是否允许自动重放 |
| --- | --- | --- |
| `verified` | 有验证记录且结论为成功 | ✅（且**所有**候选渠道都必须是 verified） |
| `declared` | 渠道配置声明支持，未验证 | ❌ |
| `unsupported` | 配置显式关闭，或验证结论为失败 | ❌ |
| `unknown` | 未声明也未验证（默认） | ❌ |

- 验证记录表 `provider_capability_verifications`：渠道、Provider、能力、结论、证据、备注、操作人、时间；
  按时间追加，最新一条决定等级，历史保留可审计。
- 接口：`GET /api/admin/channels/:id/capabilities`（等级 + 最近验证 + 历史）、
  `POST /api/admin/channels/:id/capabilities/:capability/verify`（`verified|failed`，证据至少 10 字符）。
- **不做自动验证**：验证需要真实重放创建请求，可能产生真实收费任务；只能由管理员在确认后录入证据。
- 重放准入：`replayEligibility()` 要求所有可用视频渠道都是 `verified`，否则一次都不重放。

---

## 8. Review 运营统计与告警

### 8.1 统计接口 `GET /api/admin/usage-reviews/stats`

- 待处理总数、按状态汇总；
- 按 `review_reason` 分组、按 `channel_id` 分组（含窗口内新增，用于激增判断）；
- 年龄分桶（**累计口径**，默认超过 1 / 24 / 72 小时，可配置）；
- 最长等待秒数与最早待处理时间；
- 已处理：结算/退款条数与金额；窗口内新增/结算/退款。

`GET /api/admin/usage-reviews/daily` 提供 24 小时日报口径，供后台定时拉取。

### 8.2 告警接口 `GET /api/admin/review-alerts`

| 告警码 | 触发条件 | 阈值配置 |
| --- | --- | --- |
| `review_pending_high` | 待处理数 ≥ 阈值 | `REVIEW_ALERT_PENDING_THRESHOLD` |
| `review_wait_exceeded` | 最长等待 ≥ 阈值 | `REVIEW_ALERT_MAX_WAIT_HOURS` |
| `review_channel_spike` | 单渠道窗口内新增 ≥ 阈值 | `REVIEW_ALERT_CHANNEL_SPIKE_COUNT` / `..._WINDOW_HOURS` |

告警只读，不会为了"清空队列"自动退款或把未知费用改成零。

### 8.3 运营责任（建议值，未当作产品规则）

- **SLA 建议**：普通复核 24 小时内处理；涉及资金风险（`moneyRisk`）4 小时内；超过 72 小时升级到负责人。
  依据：视频按次单价低、单条影响有限，但积压会让预扣长期挂账、对账不平。
- **升级规则建议**：`review_wait_exceeded` 连续 3 个统计周期 → 升级；单渠道激增 → 先查渠道而不是逐条退款。
- **人工处理所需证据**：任务 ID / provider_task_id / 请求 ID、补偿记录里的 `providerResult`、上游后台截图或查询结果、审计日志。
- **无法确认费用时**：只在有明确证据时退款；没有证据时保持 `review`，不得"默认按 0 结算"。

---

## 9. 数据库 Migration

`src/dal/migrations/postgres/0005_request_idempotency_capabilities.sql`：

- 新建 `request_idempotency`：`UNIQUE(user_id, endpoint, idempotency_key)` + 2 个索引；
- 新建 `provider_capability_verifications`：1 个索引（渠道 + 能力 + 时间）；
- 不改 0001–0004；不删改历史数据；SQLite 侧在 `src/db.ts` 用 `CREATE TABLE IF NOT EXISTS` 同步建表。

影响：PG 业务表 34 → 36，显式索引 42 → 45；`schema-diff` 双库结构仍逐项一致。
保留策略：`expires_at` 仅作提示，系统不自动删除；`unknown` / `accepted` 记录必须保留到对应任务结案。

---

## 10. SQLite / PostgreSQL 测试结果

命令：`node --experimental-strip-types --experimental-sqlite scripts/phase-5-3-verify.mjs`
（聚合 5.1 / 5.2 / 5.3 / 5.3G / 5.3H / 5.3I 全部子测试，任一子测试断言失败或退出码非 0 即判失败）

| 子测试 | 驱动 | 断言 | 失败 | 退出码 |
| --- | --- | --- | --- | --- |
| TypeScript（`tsc --noEmit`） | — | 1 | 0 | 0 |
| 架构与并发边界扫描 | — | 33 | 0 | 0 |
| 并发一致性 | SQLite | 114 | 0 | 0 |
| 并发一致性 | PostgreSQL | 116 | 0 | 0 |
| 任务准入（5.3G） | SQLite | 37 | 0 | 0 |
| 任务准入（5.3G） | PostgreSQL | 37 | 0 | 0 |
| Review 管理端（5.3G） | SQLite | 45 | 0 | 0 |
| Review 管理端（5.3G） | PostgreSQL | 45 | 0 | 0 |
| 结果判定矩阵（5.3H/I） | — | 92 | 0 | 0 |
| 上游补偿（5.3H） | SQLite | 103 | 0 | 0 |
| 上游补偿（5.3H） | PostgreSQL | 103 | 0 | 0 |
| 客户端幂等与账务安全（5.3I） | SQLite | 88 | 0 | 0 |
| 客户端幂等与账务安全（5.3I） | PostgreSQL | 88 | 0 | 0 |
| Phase 5.1 + 5.2 回归（含 SQLite/PG E2E、迁移、schema-diff） | 双驱动 | 1127 | 0 | 0 |
| 仓库状态自检 | — | 4 | 0 | 0 |
| **合计** | | **2033** | **0** | **0** |

对比：5.3H 收尾为 1786 / 0；本阶段净增 247 条断言。

单独执行的补充验证（与聚合结果一致）：

- `upstream-outcome-test.mjs`：92 / 0（判定 + 费用 + 配置边界）
- `idempotency-billing-safety-test.mjs --driver sqlite|postgres`：88 / 0 · 88 / 0
- `upstream-compensation-test.mjs --driver sqlite|postgres`：103 / 0 · 103 / 0
- `task-admission-test.mjs --driver sqlite|postgres`：37 / 0 · 37 / 0
- `migration-postgres-test.mjs`：47 / 0；`schema-diff.mjs`：结构一致
- `phase-5-1-verify.mjs`：699 / 0

**一次真实失败与修正**（如实记录，不是放宽断言）：首轮全量验收时，
`幂等 · PostgreSQL` 有一条断言失败 —— 测试用「最后一条任务」判断恢复结果，
而 `created_at` 只精确到秒，两个驱动在并发写入下的排序不同，PostgreSQL 取到了此前那条
`failed` 的占位任务。修正方式是改成按 `status='running'` 查询，而不是放宽对结果的判断；
修正后双驱动均为 88 / 0。


---

## 11. 并发测试方法与结果

- **真实数据库、真实多连接**：PostgreSQL 用内置 PG 18 实例 + `pg.Pool`（并发请求各取连接），
  SQLite 用 WAL + 独立进程/连接；不使用进程内 Map 或互斥量做幂等。
- **同键并发**：8 个并发请求携带同一 `Idempotency-Key`，断言「只创建一个任务、只扣一次钱、
  所有成功响应指向同一 taskId、其余为 409 `request_in_progress`」。
- **跨实例**：唯一性由 `UNIQUE(user_id, endpoint, idempotency_key)` 保证；两个进程同时插入只有一个成功，
  另一个读回已有记录（`ON CONFLICT DO NOTHING` + 回查）。
- **崩溃恢复并发**：把记录改成过期 `creating`（有/无 task_id 两种），验证「有任务 → unknown 不重建」、
  「无任务 → 可重新占用」。
- **补偿并发**：5 路 `runCompensationPass` 同时跑，断言只认领一次、`attempts` 只 +1（5.3H 已有，本阶段回归通过）。

_具体数值见第 10 节。_

---

## 12. 未解决风险

1. **4xx 的拒绝语义依赖 Provider 契约**：目前以 OpenAI 兼容的 `error.type` 白名单为依据。
   若某上游用 `invalid_request_error` 表示"已受理但参数有问题"，会被误判为未受理 → 退款。
   缓解：只对 401/403/429 与白名单 type 放行，其余 4xx 一律 unknown。
2. **费用字段是自定义契约**：`charged` / `cost_cents` / `billing.status` 需要上游或中转层配合返回；
   真实 Provider 多数不返回，因此「取消成功」在生产上大概率落 `charge_unknown` → 人工复核。
   这是有意的保守：宁可人工，不可错退。
3. **幂等键仍依赖客户端复用**：换新键仍会创建新任务；服务端只提供查询接口与文档约束，不做跨键合并。
4. **幂等记录不自动清理**：长期运行会增长，需要运维按保留策略归档（必须排除 unknown/accepted）。
5. **能力验证是人工行为**：`verified` 的可信度取决于录入证据的质量；系统只能保证"没有证据就不重放"。
6. **Review 统计基于 `usage_records`**：历史人工处理记录若缺少 `reviewed_at`，金额汇总会偏低。
7. **SLA 是建议值**：需要运营确认后才能作为考核口径。
8. **前端未接入**：统计/告警/能力接口只有后端契约，页面按约定未改（前端有并行 WIP）。

---

## 13. Git 状态

| 项目 | 值 |
| --- | --- |
| 分支 | `feature/p1-unified-channels` |
| HEAD | `6514e1bc9785968fd4797c6815b05f9b44f4ff27`（未变） |
| 暂存区 | 空 |
| 工作区 | 110 条目（修改 52 / 删除 1 / 新增 57）；基线 106（52/1/53）→ 净增 4 |
| 本阶段新增文件 | 4 个：`src/modules/request-idempotency.ts`、`src/dal/migrations/postgres/0005_request_idempotency_capabilities.sql`、`scripts/idempotency-billing-safety-test.mjs`、本报告 |
| 本阶段修改文件 | 16 个：`src/core/upstream-outcome.ts`、`src/core/channel/capabilities.ts`、`src/core/channel/providers/mock.ts`、`src/modules/tasks.ts`、`src/modules/admin.ts`、`src/db.ts`、`src/env.ts`、`.env.example`、`scripts/upstream-outcome-test.mjs`、`scripts/upstream-compensation-test.mjs`、`scripts/task-admission-test.mjs`、`scripts/tasks-async-test.mjs`、`scripts/security-test.mjs`、`scripts/dal-async-test.mjs`、`scripts/migration-postgres-test.mjs`、`scripts/phase-5-3-verify.mjs`（这些文件此前已是 M 或未跟踪状态，因此条目总数只增加 4 个新增文件） |
| 提交 / 推送 / 部署 | 均未执行 |

前端工作区（`Desktop/lihuo`）本阶段**零改动**。

交付物（仓库外）：

```
Desktop/lihuo-backups/phase-5.3i-delivery/
├─ 01-phase-5-3i-report.md            本报告
├─ 02-phase-5-3i-full.diff            工作区相对 HEAD 的完整 Diff（含全部未跟踪文件）
├─ 02b-phase-5-3i-only.diff           仅本阶段增量 Diff（基线备份 ↔ 当前）
├─ 03-test-logs/                      验收与专项测试原始日志
├─ 04-changed-files.txt               git status 快照
└─ 05-migration-0005.sql              PG 迁移全文
```


---

## 14. 尚未进行的真实 Provider 联调与生产验证

- 未对任何真实 Provider 发起创建/取消请求（遵守"不发送未经授权的真实收费请求"）。
- `verified` 能力等级目前只在 mock 渠道上验证过流程；真实渠道需要人工按第 7 节的方法验证后录入。
- 未做生产库迁移演练：0005 只在内置 PostgreSQL 18 与临时 SQLite 上跑过，未在生产数据量级上评估锁时间。
- 未做压测：同键并发的结论来自功能级并发（8 路），未评估高 QPS 下唯一索引与补偿扫描的开销。
- 未做前端联调与浏览器验收。
- 客户端接入要求（需要在 API 文档/前端落地）：
  1. 一次逻辑操作生成一个 `Idempotency-Key`（UUID 即可），重试必须复用；
  2. 超时后先 `GET /api/idempotency/:key` 查状态，不要换新键；
  3. 收到 409 `request_in_progress` 时按 `retryAfterSeconds` 退避后重试同一个键。
