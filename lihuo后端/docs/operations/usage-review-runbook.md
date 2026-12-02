# 人工复核（Review）运营手册

> 适用对象：离火后台运营 / 值班同学
> 对应接口：`/api/admin/usage-reviews*`、`/api/admin/review-alerts`
> 最后更新：Phase 5.3J

---

## 1. 这个队列是什么

用户发起生成时，离火会先「预扣」一笔额度。正常情况下：

- 任务成功 → 按实际价格**结算**；
- 任务失败（且确认上游没执行）→ **全额退款**；
- 剩下第三种情况：**离火无法确认上游到底做没做、收没收费** —— 这笔预扣会进入 `review`。

进入 `review` 的记录，钱既没结算也没退回，**余额保持扣减状态**，等人工判断。
这不是故障，是刻意设计：宁可让人看一眼，也不能自动退错钱或扣错钱。

### 常见进入原因（`review_reason`）

| 前缀 | 含义 | 典型场景 |
| --- | --- | --- |
| `create_unconfirmed:*` | 创建结果未知 | 上游超时、连接中断、2xx 但没返回任务 ID |
| `persist_unconfirmed:*` | 上游已创建但本地落库失败，且取消未确认 | 数据库抖动、进程崩溃 |
| `cancel_unconfirmed:*` | 用户取消，但取消结果/费用没确认 | 上游不支持取消、取消超时、费用未知 |
| `orphan_review:task_succeeded_unsettled` | 任务成功但预扣未结算 | 结算链路异常 |
| `cancel_unconfirmed:charge_unknown` | 取消成功但上游没给费用 | 绝大多数真实 Provider |

---

## 2. 日常处理流程

1. **看总量**：`GET /api/admin/usage-reviews/stats` → `pending`、`maxWaitSeconds`、`ageBuckets`。
2. **看告警**：`GET /api/admin/review-alerts` → `healthy=false` 时按告警码处理（见第 6 节）。
3. **筛队列**：`GET /api/admin/usage-reviews?status=review&reason=&channelId=&from=&to=`。
   建议顺序：等待最久 → 金额最大 → 同渠道批量。
4. **看详情**：`GET /api/admin/usage-reviews/:id`
   - `record`：预扣、实际扣费、`reviewReason`、`error`
   - `task`：任务状态、`providerTaskId`、渠道、尝试次数
   - `compensations`：上游核对证据（`providerResult` 里的 `state` / `chargeOutcome` / `chargeCents`）
   - `audits`：这条记录的全部操作历史
5. **做结论**（二选一，必须填原因 ≥ 2 字）：
   - `POST /api/admin/usage-reviews/:id/settle` `{ costCents, note }` —— 确认产生了费用，按实际金额结算；
   - `POST /api/admin/usage-reviews/:id/refund` `{ note }` —— 确认不应收费，全额退回预扣。
6. **记账**：操作会自动写 `audit_logs`（`billing.review.settle` / `billing.review.refund`），无需手工登记。

> 结算/退款都是**条件迁移**：同一条记录被两个人同时点，只有一次生效，第二次会报「已被处理」。

---

## 3. 处理优先级

| 优先级 | 条件 | 处理时限（建议） |
| --- | --- | --- |
| P0 | 补偿记录标记 `moneyRisk=true`（本地已退款、上游可能已完成） | 4 小时内 |
| P1 | `amount ≥ 100 元` 或同一渠道 24h 内新增 ≥ 20 条 | 8 小时内 |
| P2 | 普通未知费用 / 取消未确认 | 24 小时内 |
| P3 | 历史遗留、金额 < 1 元 | 72 小时内 |

**这些是建议值，不是已确认的产品规则。** 需要运营负责人确认后才能作为考核口径。

---

## 4. 处理所需证据

至少满足一条，且能写进 `note`（后续对账要能复现）：

1. **上游后台截图/查询结果**：能看到该 `providerTaskId` 的状态（成功/失败/不存在）与计费金额；
2. **补偿记录**：`providerResult.state` 为 `succeeded` / `failed` / `missing`，且 `chargeOutcome` 有明确结论；
3. **渠道方书面确认**：渠道运营给出的该批次计费说明；
4. **请求日志**：`provider_request_id` + 上游返回码，能证明请求未被受理。

不满足以上任一条时，**继续留在队列**，不要凭"看起来像失败"退款。

---

## 5. 无法确认费用时

| 情况 | 处理 |
| --- | --- |
| 上游明确返回免费（`charged:false` / `cost_cents:0`） | 退款（系统通常已自动处理） |
| 上游给出人民币分值（`cost_cents`） | 按该金额结算 |
| 上游给出人民币元（`cost=0.12, unit=yuan`） | 系统换算为 12 分后结算 |
| 上游给的是美元/其他币种 | **不得换算**，留在 review；如渠道方能给出人民币账单，按账单金额结算 |
| 上游说「有费用」但没金额 | 留在 review，向渠道方索取金额 |
| 上游说金额「还会更新」(`final:false`) | 等最终账单，不要先结算 |
| 完全查不到 | 按「未产生费用」退款需要证据；没有证据就**继续挂起**，并在备注写明已尝试的核查手段 |

> 严禁：把预扣金额当成实际费用直接结算；把未知费用默认按 0 处理。

---

## 6. 超时升级规则（建议）

| 信号 | 动作 |
| --- | --- |
| `review_pending_high`（待处理 ≥ 阈值） | 值班同学当天清一批；连续 3 天超阈值 → 升级到负责人 |
| `review_wait_exceeded`（最长等待 ≥ 阈值） | 先处理最老的一条，查明卡在哪一步 |
| `review_channel_spike`（单渠道激增） | **先查渠道**（是否故障/被限流/规则变更），不要逐条退款 |
| 同一 `review_reason` 占比 > 50% | 说明某条链路系统性异常，按第 7 节处理 |

阈值配置：`REVIEW_ALERT_PENDING_THRESHOLD`、`REVIEW_ALERT_MAX_WAIT_HOURS`、
`REVIEW_ALERT_CHANNEL_SPIKE_COUNT`、`REVIEW_ALERT_CHANNEL_WINDOW_HOURS`。

---

## 7. 渠道异常时的处理流程

1. 在 `/api/admin/channels/:id/contract` 看该渠道能力矩阵：创建/查询/取消/费用/幂等分别是什么等级；
2. 若 `video_cancel` 为 `not_tested`，取消相关的 review 会持续产生 —— 先补验证，再谈自动化；
3. 若某渠道短时间内大量 `create_unconfirmed`：
   - 暂停该渠道（`PATCH /api/admin/channels/:id {status:"disabled"}`）；
   - 保留现场（不要清 review）；
   - 联系渠道方确认是否有批量任务被创建；
4. 渠道恢复后，用小流量验证一次完整链路（创建→查询→取消→费用），再放开。

---

## 8. 每日对账

每天至少一次：

1. `GET /api/admin/usage-reviews/daily` 记录：待处理数、24h 新增/结算/退款、最长等待；
2. 对账三项：
   - `stats.handled.settledAmountCents` 与财务侧当日入账是否一致；
   - `stats.handled.refundedAmountCents` 与退款流水是否一致；
   - `stats.handled.unattributed`（历史缺 `reviewed_at` 的记录）是否为 0，不为 0 要单独说明；
3. 抽查 3 条当天处理的记录，确认 `note` 里有可复现的证据；
4. 记录渠道维度的 review 数量，异常增长当天反馈。

---

## 9. 不要做的事

- 不要为了"清空队列"批量退款 —— 队列长度不是 KPI，账务正确才是。
- 不要修改 `usage_records` / `audit_logs` 的任何字段（包括直接改库）。
- 不要把 `review` 记录手工改成 `refunded` 而不写原因。
- 不要在未验证渠道能力前，把该渠道的错误规则标记为 `verified`（见 `docs/architecture/phase-5-3j-provider-contract-validation.md` 第 3 节）。
