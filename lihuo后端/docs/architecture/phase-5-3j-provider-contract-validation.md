# Phase 5.3J：真实 Provider 契约适配与资金安全验收

> 本阶段不新增业务能力，只做两件事：**把「4xx 可退款」从默认规则降级为个案规则**，
> 以及**把「有金额」与「能入账」分开**。不进入 5.4。

- 分支：`feature/p1-unified-channels`
- HEAD：`6514e1bc9785968fd4797c6815b05f9b44f4ff27`（本阶段未产生任何提交）
- 工作区：全部改动未暂存、未提交、未推送、未部署

---

## 0. 执行前保护

| 项目 | 结果 |
| --- | --- |
| 分支 / HEAD | 与 5.3I 交付一致（`6514e1b`） |
| 暂存区 | 空 |
| 开工工作区 | 110 条目（改 52 / 删 1 / 新增 57），与 5.3I 报告一致 |
| 5.3I 交付核对 | 报告、迁移 `0005`、代码逐项抽查一致（幂等表、费用信号、能力验证、Review 统计均在位） |
| 仓库外备份 | `C:\Users\qq308\Desktop\lihuo-backups\p5.3j-baseline-20261125-1840`（7123 文件 / 76.5 MB，含 `.git`、未跟踪、未提交修改） |
| 备份校验 | `src` 79/79、`scripts` 47/47、`docs` 27/27、`data` 33/33；`working-tree.patch` + `status-before.txt` + sha256 留存 |
| 附加快照 | `git stash create` → `0c036c04922fe2dbcc2374f444c24d5d36c013a2` |
| 仓库污染 | 备份后复查 `git status` 仍为 110 条 |
| 前端工作区 | `Desktop/lihuo`：`main` 分支、261 个未提交改动（并行 WIP）。**只读检查，未改任何文件** |
| 破坏性操作 | 未执行 reset / clean / 强制切分支 / commit / push / 部署 |

---

## 1. 当前 Provider / 渠道清单

**适配器层面（代码里有实现）**

| Provider | 类型标识 | 视频创建 | 任务查询 | 取消 | 费用字段 | 幂等 |
| --- | --- | --- | --- | --- | --- | --- |
| OpenAI 官方 | `openai` | ✅ 实现 | ✅ 实现 | ✅ 实现 | 未文档化 | 未验证 |
| New-API 中转 | `newapi` | ✅ 实现（同 OpenAI 协议） | ✅ | ✅ | 未文档化 | 未验证 |
| 自定义兼容中转 | `custom` | ❌ 默认不开放 | ❌ | ❌ | 未文档化 | 未验证 |
| Anthropic | `anthropic` | ❌ | ❌ | ❌ | ❌ | ❌ |
| Gemini | `gemini` | ❌ | ❌ | ❌ | ❌ | ❌ |
| 测试适配器 | `mock` | ✅ 注入 | ✅ 注入 | ✅ 注入 | 注入 | 仅测试环境验证 |

> 「实现」指适配器能发出请求并解析响应，**不等于上游真的支持**。

**配置层面（真实渠道）**

- 本地开发库 `data/lihuo.db` 的 `channels` 表为空；
- 仓库内没有任何真实渠道的 `base_url` / 密钥；
- 因此本阶段**没有可测试的真实渠道**，全部真实 Provider 标记 `not_tested`。

---

## 2. 各 Provider 的 4xx 错误契约

### 2.1 现状：没有任何一条规则被验证

`provider_error_rules` 表在本阶段上线时为空。这意味着：

> **当前所有 Provider、所有 4xx 响应，一律按 `unknown` 处理 → 不自动退款 → 进 Review。**

这是刻意的保守默认值。5.3I 的「401/403/429 直接未受理」与「OpenAI `error.type` 白名单」
已被移除，原因见下一节。

### 2.2 为什么不能沿用 5.3I 的全局规则

| 5.3I 规则 | 风险 |
| --- | --- |
| 401/403/429 → 未受理 | 中转商可能用自己的 401/403 表示「上游通道异常」，此时上游可能已建任务 |
| `invalid_request_error` → 未受理 | 该类型只描述「参数有问题」，不保证「没有创建资源」；部分厂商在创建后才校验参数 |
| 任意 JSON error → 未受理 | 中转层包装错误的典型形态，与上游原始错误无法区分 |

### 2.3 规则模型（`provider_error_rules`）

| 字段 | 说明 |
| --- | --- |
| `scope` | `provider`（该 Provider 所有渠道）/ `channel`（单渠道覆盖） |
| `provider_type` / `channel_id` | 规则归属，**不跨 Provider 复制** |
| `status_min` / `status_max` | HTTP 状态区间（400–599） |
| `error_type` | 匹配 `error.type` / `error.code`（小写）；为空表示该区间内任意类型 |
| `semantics` | `not_accepted`（有证据证明未受理）/ `unknown`（显式按未知处理） |
| `status` | `unverified`（默认，不生效）/ `verified` / `disabled` |
| `evidence` / `note` | 验证证据与备注 |
| `version` | 每次验证/停用 +1 |
| `verified_at` / `verified_by` | 谁在什么时候验证的 |

**匹配优先级**：渠道 > Provider；指定类型 > 任意类型；状态区间更窄 > 更宽。
匹配到 `unverified` 规则时，结论仍是 `unknown`（只是审计里能看到"有人提过这条规则"）。

### 2.4 额外护栏

即使命中已验证规则，以下情况仍然 `unknown`：

- 响应体不是结构化 JSON（HTML 错误页、空响应体 —— 多半来自中间层）；
- 错误类型命中中转层名单（`new_api_error` / `system_error` / `upstream_error` / `channel_error` …）；
- 状态码是 5xx / 3xx / 408 / 409 / 425。

### 2.5 候选规则（**仅用于建规则，不代表已验证**）

以下是各 Provider 可能需要取证的候选条件。它们**没有**被写进默认逻辑，
必须由管理员按第 3 节的方法取证后再 `verify`：

| Provider | 候选状态段 | 候选 error_type | 待确认的语义 |
| --- | --- | --- | --- |
| `openai` | 400 | `invalid_request_error` | 参数校验失败是否发生在创建前 |
| `openai` | 401 | `invalid_api_key` / `authentication_error` | 鉴权失败是否一定不建任务 |
| `openai` | 403 | `permission_error` | 同上 |
| `openai` | 404 | `not_found_error` | 模型不存在 vs 任务不存在 |
| `openai` | 429 | `rate_limit_error` / `insufficient_quota` | 限流是否在建任务前 |
| `newapi` | 同上 | 同上 | **必须单独取证**：中转层的 4xx 可能是它自己的 |
| `custom` | — | — | 不开放视频，无需规则 |
| `anthropic` / `gemini` | — | — | 无视频能力，无需规则 |
| `mock` | 400 | `invalid_request_error` | 测试适配器契约（仅测试环境，不可外推） |

---

## 3. 已验证与未验证的拒绝规则

| Provider | 已验证（可用于自动退款） | 未验证 | 停用 |
| --- | --- | --- | --- |
| 全部真实 Provider | **0 条** | 0 条 | 0 条 |
| `mock`（仅测试环境） | 测试用例内临时创建，用后即停用 | — | — |

验证流程（`POST /api/admin/provider-error-rules/:id/verify`，必须带证据）：

1. 建规则（自动 `unverified`）→ 2. 取证（官方文档链接 / 渠道方契约 / 隔离环境实测响应）→
3. `verified` + 证据 ≥ 10 字符 → 4. 生效，之后该 Provider 的对应 4xx 才会触发自动退款。

**不允许**：用 mock 的测试结果去验证真实渠道；用 A 渠道的规则推断 B 渠道。

---

## 4. 各 Provider 取消能力

| Provider | 适配器是否实现取消 | 实际验证 | 取消确认后的费用 |
| --- | --- | --- | --- |
| `openai` | ✅ `DELETE /videos/{id}` | ❌ not_tested | 未文档化 → `charge_unknown` → Review |
| `newapi` | ✅（透传） | ❌ not_tested | 同上 |
| `custom` / `anthropic` / `gemini` | ❌ | — | 走 `unsupported` → Review |
| `mock` | ✅ 注入 5 种取消行为 | ✅ 仅测试环境 | 注入 4 种费用形态 |

取消结论与费用结论是**两个独立维度**：`cancelled` 只说明任务停了，不说明免费。
矩阵见 5.3I 报告第 6 节，本阶段唯一变化是费用增加了币种/单位/最终性校验。

---

## 5. 各 Provider 费用字段与单位

| Provider | 是否返回费用 | 字段 | 币种 | 单位 | 是否最终 | 结论 |
| --- | --- | --- | --- | --- | --- | --- |
| `openai` | 未文档化 | — | — | — | — | `charge_unknown` |
| `newapi` | 未文档化（取决于中转商） | — | — | — | — | `charge_unknown` |
| `custom` | 未知 | — | — | — | — | `charge_unknown` |
| `mock` | 注入 | `cost_cents` / `cost+currency+unit` | CNY/USD | cent/yuan | 可注入 `final:false` | 测试用 |

费用解析规则（`parseChargeSignal`）：

| 输入 | 结论 |
| --- | --- |
| `charged:false` / `charge:"none"` | 明确无费用 → 可退款 |
| `cost_cents` 整数 | 人民币分，可结算 |
| `cost` + `currency:CNY` + `unit:cent` | 人民币分，可结算 |
| `cost` + `currency:CNY` + `unit:yuan` | ×100 换算成分，可结算 |
| `currency` 非 CNY / 缺失 | `charge_unknown`（**不做汇率换算**） |
| `unit` 非 cent/yuan / 缺失 | `charge_unknown` |
| `final:false` | `charge_unknown`（金额还会变） |
| `cost_cents` 出现小数 | `charge_unknown`（单位不可信） |
| `charged:true` 无金额 | `charge_unknown`（不拿预扣金额顶替） |

---

## 6. 各 Provider 幂等能力

| Provider | 声明 | 验证 | 允许自动重放 |
| --- | --- | --- | --- |
| `openai` / `newapi` | 取决于渠道 `providerOptions.videoIdempotentCreate` | ❌ not_tested | ❌ |
| `custom` 等 | 不支持 | — | ❌ |
| `mock` | 可注入 | ✅ 仅测试环境 | 仅测试环境 |

结论：**真实渠道目前一律不重放**。上游结果未知时：保留预扣 → 进 Review → 人工核对。
这与 5.3I 的能力分级一致（`declared` 不等于 `verified`），本阶段没有放宽。

---

## 7. 真实 Sandbox 测试结果

**未执行。** 原因：

1. 仓库内没有真实渠道配置（`channels` 表为空），没有可用凭证；
2. 没有获得任何 Provider Sandbox 的授权与密钥；
3. 任务要求「不得发送未经授权的真实收费请求」。

因此所有真实 Provider 的状态是 `not_tested`，报告中不包含任何"已实测"的结论。
本阶段只完成了以下替代验证：

- 适配器层面的**文档契约审计**（第 1–6 节的表，均标注"实现/未文档化/未验证"）；
- 用 mock 注入 10 种响应形态（400/401/403/429/中转层 400/5xx/超时/2xx 无 ID/取消 5 态/费用 5 态）验证**判定逻辑**，不宣称验证上游行为。

取得 Sandbox 后的验证顺序建议：

1. 创建一次任务（记录响应体、请求 ID、返回字段）→ 2. 查一次任务 → 3. 取消一次 → 4. 用同一 `Idempotency-Key` 重放创建 → 5. 查一次费用字段。每步都把原始响应存进规则的 `evidence`。

---

## 8. Review 运营能力与验收结果

接口：列表（新增原因/渠道筛选）、详情、结算、退款、统计、日报、告警。
运营手册：`docs/operations/usage-review-runbook.md`。

自动化验收（`provider-contract-test.mjs` 的 `[S]` 组，双驱动）：

| 验收点 | 结论 |
| --- | --- |
| 统计与数据库一致 | ✅ `pending` / `byReason` / 1 小时分桶 / 最长等待均与 SQL 直接查询一致 |
| 年龄分桶口径 | ✅ 累计口径（超过 N 小时含更久） |
| 金额汇总 | ✅ 结算/退款金额取自 `reviewed_at IS NOT NULL` 的记录 |
| 历史缺 `reviewed_at` | ✅ 新增 `handled.unattributed` 单独计数，不混入金额 |
| 权限隔离 | ✅ 普通用户访问统计/告警/规则均 403 |
| 重复处理 | ✅ 并发人工结算只有一次生效 |
| 告警只读 | ✅ 调用前后 `review` 数量不变 |

---

## 9. 前端浏览器验收结果

**未执行浏览器验收**，因此不宣称任何"页面可用"的结论。原因：前端工作区有 261 个未提交改动（并行 WIP），
本阶段未获授权修改，也没有在不打扰现有工作的前提下进行验收的窗口。

只读检查结果与接入契约见 `docs/architecture/phase-5-3j-frontend-review-contract.md`，要点：

- 页面 `web/src/pages/admin/usage-reviews.tsx` 已存在，列表/详情/结算/退款可用；
- **路由与菜单未接入**（`router.tsx` 无 import）；
- 统计、告警、能力矩阵、渠道/原因筛选尚未实现；
- 结算弹窗已满足"不预填预扣金额"，元→分换算正确；
- 文档内含 15 条浏览器验收清单，需在前端接入后逐条执行。

---

## 10. 修改文件清单

| 文件 | 类型 | 说明 |
| --- | --- | --- |
| `src/core/provider-contract.ts` | 新增 | 规则匹配/创建/验证、能力矩阵、规则概览 |
| `src/dal/migrations/postgres/0006_provider_error_rules.sql` | 新增 | 规则表 + 2 个索引 |
| `src/core/upstream-outcome.ts` | 修改 | 4xx 改为「无已验证规则即 unknown」；费用增加币种/单位/最终性 |
| `src/modules/tasks.ts` | 修改 | 创建失败时匹配规则；命中规则写审计 |
| `src/modules/admin.ts` | 修改 | 规则 CRUD/验证、契约矩阵接口；`unattributed` 统计 |
| `src/db.ts` | 修改 | SQLite 建 `provider_error_rules` |
| `src/core/channel/providers/mock.ts` | 修改 | 新增 403/429、美元/人民币元/非最终费用注入 |
| `scripts/provider-contract-test.mjs` | 新增 | 5.3J 专项（规则/费用/矩阵/统计） |
| `scripts/lib/provider-rules.mjs` | 新增 | 测试用「建规则 + 验证」辅助 |
| `scripts/upstream-outcome-test.mjs` | 修改 | 4xx 期望改为 unknown；费用币种/最终性 |
| `scripts/task-admission-test.mjs` / `upstream-compensation-test.mjs` / `idempotency-billing-safety-test.mjs` | 修改 | 退款用例先播种已验证规则 |
| `scripts/dal-async-test.mjs` / `migration-postgres-test.mjs` | 修改 | 37 表 / 47 索引 / 0006 |
| `scripts/phase-5-3-verify.mjs` | 修改 | 接入契约测试双驱动 |
| `docs/operations/usage-review-runbook.md` | 新增 | 运营手册 |
| `docs/architecture/phase-5-3j-frontend-review-contract.md` | 新增 | 前端契约与验收清单 |

---

## 11. 测试结果与实际退出码

命令：`node --experimental-strip-types --experimental-sqlite scripts/phase-5-3-verify.mjs`
（聚合 5.1 / 5.2 / 5.3 / 5.3G / 5.3H / 5.3I / 5.3J，任一子测试断言失败**或退出码非 0** 即判失败）

| 子测试 | 驱动 | 断言 | 失败 | 退出码 |
| --- | --- | --- | --- | --- |
| TypeScript（`tsc --noEmit`） | — | 1 | 0 | 0 |
| 架构与并发边界扫描 | — | 33 | 0 | 0 |
| 并发一致性 | SQLite | 114 | 0 | 0 |
| 并发一致性 | PostgreSQL | 116 | 0 | 0 |
| 任务准入（5.3G） | SQLite | 38 | 0 | 0 |
| 任务准入（5.3G） | PostgreSQL | 38 | 0 | 0 |
| Review 管理端（5.3G） | SQLite | 45 | 0 | 0 |
| Review 管理端（5.3G） | PostgreSQL | 45 | 0 | 0 |
| 受理/取消/费用判定矩阵 | — | 103 | 0 | 0 |
| 上游补偿（5.3H） | SQLite | 104 | 0 | 0 |
| 上游补偿（5.3H） | PostgreSQL | 104 | 0 | 0 |
| 客户端幂等（5.3I） | SQLite | 89 | 0 | 0 |
| 客户端幂等（5.3I） | PostgreSQL | 89 | 0 | 0 |
| **Provider 契约（5.3J）** | **SQLite** | **72** | **0** | **0** |
| **Provider 契约（5.3J）** | **PostgreSQL** | **72** | **0** | **0** |
| Phase 5.1 + 5.2 回归（含双驱动 E2E、迁移、schema-diff） | 双驱动 | 1128 | 0 | 0 |
| 仓库状态自检 | — | 4 | 0 | 0 |
| **合计** | | **2195** | **0** | **0** |

对比：5.3I 收尾 2033 / 0；本阶段净增 162 条断言。

单独执行的补充验证：

- `provider-contract-test.mjs --driver sqlite|postgres`：72 / 0 · 72 / 0
- `upstream-outcome-test.mjs`：103 / 0
- `migration-postgres-test.mjs`：47 / 0；`schema-diff.mjs`：结构一致（37 表 / 47 索引 / 0006）
- `tasks-async-test.mjs`：24 / 0

**两次真实失败与修正**（如实记录）：

1. 首轮全量验收 `任务与 Worker` 2 条失败：`tasks-async-test` 仍在期待「400 直接退款」。
   这是 5.3J 的**预期变更**（无规则不退款），修正方式是在该测试里先播种一条已验证规则，
   而不是放宽断言。修正后 24 / 0。
2. 第二轮全量验收仍有 1 条间歇失败（`任务最终完成 — running`）。定位为**测试等待窗口过紧**：
   崩溃恢复用例只等 12 秒，而并行跑验收时单轮 tick 会被 800ms 的 mock 延迟拖长。
   把窗口放宽到 20 秒后，连续 6 次单独运行 + 最终全量验收均通过。产品代码未改动。


---

## 12. 未解决风险

1. **没有任何真实 Provider 规则被验证**：生产上所有 4xx 都会进 Review → 退款全部转人工。这是本阶段要的默认值，但运营成本会立刻上升，需要先完成 2–3 个主力渠道的取证。
2. **费用字段普遍缺失**：真实 Provider 若不在响应里给金额，`cancelled` 也会落 `charge_unknown`。要么推动渠道方回传，要么接受人工核算。
3. **规则一旦错验，影响面是整条 Provider**：`provider` 作用域会覆盖该 Provider 的所有渠道。建议优先用 `channel` 作用域，确认稳定后再提升。
4. **币种只支持 CNY**：USD 等其他币种一律 Review，没有汇率换算（有意为之）。
5. **`unattributed` 只是计数**：历史缺 `reviewed_at` 的记录无法反推金额，只能人工对账。
6. **前端未接入路由**：页面存在但用户点不到，属于"代码在、功能不可达"的状态。
7. **契约矩阵的 `not_tested` 会被误读**：它只表示"没验证"，不代表"不可用"；需要在界面上明确文案。

---

## 13. Git 状态

| 项目 | 值 |
| --- | --- |
| 分支 | `feature/p1-unified-channels` |
| HEAD | `6514e1bc9785968fd4797c6815b05f9b44f4ff27`（未变） |
| 暂存区 | 空 |
| 工作区 | 117 条目（修改 52 / 删除 1 / 新增 64）；基线 110（52/1/57）→ 净增 7 |
| 本阶段新增文件 | 7 个：`src/core/provider-contract.ts`、`src/dal/migrations/postgres/0006_provider_error_rules.sql`、`scripts/provider-contract-test.mjs`、`scripts/lib/provider-rules.mjs`、`docs/architecture/phase-5-3j-provider-contract-validation.md`、`docs/architecture/phase-5-3j-frontend-review-contract.md`、`docs/operations/usage-review-runbook.md` |
| 本阶段修改文件 | 13 个：`src/core/upstream-outcome.ts`、`src/core/channel/providers/mock.ts`、`src/modules/tasks.ts`、`src/modules/admin.ts`、`src/db.ts`、`scripts/upstream-outcome-test.mjs`、`scripts/task-admission-test.mjs`、`scripts/tasks-async-test.mjs`、`scripts/upstream-compensation-test.mjs`、`scripts/idempotency-billing-safety-test.mjs`、`scripts/dal-async-test.mjs`、`scripts/migration-postgres-test.mjs`、`scripts/phase-5-3-verify.mjs` |
| 前端工作区 | `Desktop/lihuo`：261 个未提交改动，**零修改** |
| 提交 / 推送 / 部署 | 均未执行 |

交付物（仓库外）：

```
Desktop/lihuo-backups/phase-5.3j-delivery/
├─ 01-phase-5-3j-report.md              本报告
├─ 01b-usage-review-runbook.md          运营手册
├─ 01c-frontend-review-contract.md      前端接入契约与验收清单
├─ 02-phase-5-3j-full.diff              工作区相对 HEAD 的完整 Diff
├─ 02b-phase-5-3j-only.diff             仅本阶段增量 Diff
├─ 03-test-logs/                        验收与专项测试原始日志
├─ 04-changed-files.txt                 git status 快照
└─ 05-migration-0006.sql                迁移全文
```


---

## 14. 尚未完成的真实 Provider 联调

- 未申请 / 未使用任何 Provider Sandbox 凭证；
- 未对 `openai` / `newapi` 发起真实创建、查询、取消请求；
- 未取证任何 4xx 拒绝语义，因此 `provider_error_rules` 为空，全部按 `unknown` 处理；
- 未验证任何真实渠道的费用字段、币种、单位、最终性；
- 未验证任何真实渠道的幂等行为（同一 `Idempotency-Key` 重放）；
- 未做生产库迁移演练与压测；
- 未做前端联调与浏览器验收。
