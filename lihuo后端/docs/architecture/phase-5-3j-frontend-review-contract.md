# Review 管理端前端接入契约（Phase 5.3J）

> 背景：前端工作区（`Desktop/lihuo`）有 261 个未提交改动，属并行 WIP。
> 本阶段**未修改任何前端文件**，也未做浏览器验收 —— 只提供接口契约与验收清单，
> 供前端同学在合适窗口接入。

## 1. 现状盘点（只读检查，2026-11-25）

| 项目 | 状态 | 位置 |
| --- | --- | --- |
| Review 页面 | ✅ 已存在 | `web/src/pages/admin/usage-reviews.tsx` |
| API 封装 | ✅ 已存在（列表 / 详情 / 结算 / 退款） | `web/src/services/api/usage-reviews.ts` |
| 路由注册 | ❌ 未接入（`router.tsx` 没有 import） | `web/src/router.tsx` |
| 管理后台菜单 | ❌ 未接入 | `web/src/layouts/*` |
| 统计 / 告警展示 | ❌ 未实现 | — |
| 渠道能力矩阵展示 | ❌ 未实现 | — |
| 渠道 / 原因筛选 | ❌ 未实现（只有 status 切换） | 页面第 248 行附近 |
| 结算弹窗不预填金额 | ✅ 已满足（文案明确「不自动等于预扣」） | 页面第 370 行 |
| 元 → 分换算 | ✅ 已满足（`Math.round(元 * 100)`） | 页面第 118 行 |

**结论**：页面主体可用，缺「路由 + 菜单 + 统计/告警 + 筛选」，其余新增接口需要新的展示块。

---

## 2. 接口契约

### 2.1 已有（页面已在用）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/usage-reviews?status=review\|settled\|refunded\|all&userId=&taskId=&from=&to=&reason=&channelId=&limit=&offset=` | 列表；`reason` / `channelId` 为 5.3I 新增，支持模糊匹配原因、精确匹配渠道 |
| GET | `/api/admin/usage-reviews/:id` | 详情：`record` / `task` / `compensations` / `audits` |
| POST | `/api/admin/usage-reviews/:id/settle` | body `{ costCents, note }`，`costCents` 必须是**整数分** |
| POST | `/api/admin/usage-reviews/:id/refund` | body `{ note }` |

列表项新增字段（5.3I）：`channelId`。详情里 `compensations` 携带 `providerResult`（上游核对证据）。

### 2.2 新增（本阶段）

| 方法 | 路径 | 返回要点 |
| --- | --- | --- |
| GET | `/api/admin/usage-reviews/stats?windowHours=24` | `pending`、`byStatus`、`byReason[{reason,count}]`、`byChannel[{channelId,count}]`、`ageBuckets[{overHours,count}]`（**累计口径**）、`maxWaitSeconds`、`handled{settled,refunded,settledAmountCents,refundedAmountCents,unattributed}`、`window{created,settled,refunded}` |
| GET | `/api/admin/usage-reviews/daily` | 24 小时日报口径，适合顶部卡片 |
| GET | `/api/admin/review-alerts` | `alerts[{code,level,value,threshold,channelId?,message}]`、`thresholds`、`healthy`；**只读** |
| GET | `/api/admin/channels/:id/contract` | `capabilities[7]`：`{capability,label,adapterSupported,level:'verified'\|'not_tested'\|'unsupported',verification,note}`；`fee{queryable,currency,unit,note}` |
| GET | `/api/admin/provider-error-rules?providerType=&channelId=&status=` | 错误规则列表 + `summary` + `hasVerifiedRejectionRules` |
| POST | `/api/admin/provider-error-rules` | 新建规则（**永远 unverified**） |
| POST | `/api/admin/provider-error-rules/:id/verify` | `{status:'verified'\|'disabled', evidence}`，`verified` 必须带证据 |

### 2.3 展示建议

- **顶部统计卡**：待处理数（`pending`）、最长等待（`maxWaitSeconds`）、24h 新增/已处理、已结算/已退款金额。
- **告警条**：`healthy=false` 时显示 `alerts[].message`，红色；“渠道激增”要能跳到该渠道筛选。
- **筛选区**：状态（现有）+ 原因（下拉，取 `stats.byReason[].reason`）+ 渠道（下拉，取 `stats.byChannel[].channelId`）+ 时间范围。
- **详情抽屉**：在现有基础上加“上游核对证据”折叠块（`compensations[].providerResult`），字段 `state` / `chargeOutcome` / `chargeCents` / `moneyRisk`。
- **渠道能力矩阵**：放在渠道详情页，7 行表格；`not_tested` 用灰色 Tag，`unsupported` 用默认色，`verified` 用绿色。

---

## 3. 验收清单（15 项）

> 每条都要在浏览器里点过；**TypeScript 通过不算验收**。

| # | 验收点 | 通过标准 |
| --- | --- | --- |
| 1 | 管理员登录进入页面 | 路由可访问，不 404/不白屏 |
| 2 | 普通用户不能访问 | 直接访问 URL 时被拦截或跳登录，接口返回 403 |
| 3 | 待处理列表 | 默认 `status=review`，显示预扣金额、原因、时间、任务状态 |
| 4 | 已处理记录 | 切到 settled / refunded 能看到历史，含处理人、处理时间、原因 |
| 5 | 筛选 | 用户 / 任务 / 渠道 / 原因 / 时间组合筛选结果正确，清空可恢复 |
| 6 | 分页 | 翻页不重复、不遗漏；总数与列表一致 |
| 7 | 详情抽屉 | 打开显示 record + task + compensations + audits |
| 8 | 任务与 Provider 信息 | 显示 `providerTaskId`、`channelId`、`providerModel`、尝试次数 |
| 9 | 账务流水与审计 | 能追溯到 `usage:${id}` 的审计记录 |
| 10 | 人工结算 | 必须手填金额与原因；提交后余额变化与提示一致 |
| 11 | 人工退款 | 必须填原因；提交后状态变 refunded |
| 12 | 重复提交 | 二次提交提示「已被处理」，余额不再变化 |
| 13 | Review 统计 | 卡片数字与列表总数一致；年龄分桶单调（1h ≥ 24h ≥ 72h） |
| 14 | 告警展示 | 超阈值时显示告警条；点击可跳到对应筛选 |
| 15 | 异常/空/加载态 | 无数据有空状态；请求失败有错误提示；加载有骨架或 loading |

---

## 4. 注意事项

1. **金额单位**：后端只认**整数分**；页面输入是元，提交前 `Math.round(元 * 100)`（现有实现已如此）。
2. **结算不预填**：结算弹窗不能把预扣金额填进输入框，也不能把预扣金额作为默认提交值。
3. **409 处理**：结算/退款并发时后端返回 409 `already_processed`，前端应提示并刷新列表，而不是重试。
4. **403**：普通用户访问任何 `/api/admin/*` 都会 403；前端 Guard 只是体验层。
5. **`unattributed`**：统计里这个数字非 0 时，说明有历史记录缺 `reviewed_at`，金额汇总不完整，界面上应加说明 tooltip。
6. **能力矩阵不是 SLA**：`not_tested` 只表示“没验证过”，不代表不可用；不要用它判定渠道故障。

---

## 5. 本阶段未做的部分

- 未修改任何前端文件（含路由、菜单、页面）。
- 未做浏览器验收，因此**没有任何“浏览器验收通过”的结论**。
- 建议的前端排期：先接路由 + 菜单（1 处改动即可让页面可达），再补统计/告警卡片，最后接能力矩阵。
