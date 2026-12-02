# Phase 5.3J 修正：零费用确认与自动退款安全

> 范围：只修 `parseChargeSignal()` 的零费用判定，以及取消补偿流程里对它的使用。
> 未改动 4xx 拒绝规则、未接入真实 Provider、未进入 Phase 5.4、未修改前端。

---

## 1. 操作前保护

| 项目 | 结果 |
| --- | --- |
| 分支 | `feature/p1-unified-channels` |
| HEAD | `6514e1bc9785968fd4797c6815b05f9b44f4ff27`（与 5.3J 报告一致，未变） |
| 暂存区 | 空 |
| 工作区（修正前） | 117 条目：修改 52 / 删除 1 / 新增 64，与 5.3J 报告完全一致 |
| 仓库外备份 | `C:\Users\qq308\Desktop\lihuo-backups\p5.3j-fix-zerocharge-20261125-2008`（robocopy `/MIR`，7159 文件 / 76.7 MB，含 `.git`、未跟踪文件与全部未提交修改） |
| 备份校验 | `src` / `scripts` / `docs` / `data` 与源逐目录文件数一致；仓库条目仍为 117（备份未污染仓库） |
| 补丁快照 | 同目录 `working-tree.patch` + `patch.sha256` + `status-before.txt` |
| 对象快照 | `git stash create` → `47cb96e3be86be57389a0f49534eadb5aa995097`（不改工作区） |
| 破坏性操作 | 未执行 `reset` / `clean` / `checkout` / 切分支 / commit / push |

---

## 2. 审计发现（三个具体缺陷）

### 2.1 缺失币种被默认成 CNY

修正前（`parseChargeSignal` 的 `amount === 0` 分支）：

```ts
if (amount === 0) {
  return {
    outcome: "no_charge_confirmed",
    costCents: 0,
    currency: currency ?? "CNY",   // ← 缺失币种直接当成人民币
    unit: "cent",
    isFinal: finalFlag !== false,  // ← 未声明 final 也算最终
    ...
  };
}
```

后果：上游返回 `{"cost": 0}`（甚至只是还没来得及算钱的占位响应），离火就认定「确认零费用」并自动全额退款。**这是本阶段要修的核心风险**：`0` 没有币种和单位，连「0 什么」都不知道。

### 2.2 `cost_cents: 0` 与 `charged: false` 跳过币种与最终性

- `cost_cents === 0` 分支直接写死 `currency: "CNY"`、`isFinal: true`；
- `charged === false` / `charge === "none"` 分支同样直接写死 `currency: "CNY"`、`isFinal: true`，**即使响应里同时写了 `final: false`** 也照旧返回零费用。

### 2.3 落库失败补偿只看取消结论，不看费用

`handlePersistFailure()` 修正前：

```ts
if (attempt.outcome === "cancelled") {
  // 上游已确认停止 → 允许自动退款
  ...
  await refund(input.recordId, "task_persist_failed");
  ...
}
```

取消成功只是「任务停了」，如果上游返回 200 但没有费用字段，这里仍然全额退款 —— 与 5.3J 主链路（`applyCancelOutcome`）的判定标准不一致。

---

## 3. 修复内容

### 3.1 零费用不再是「单个字段」的结论

`parseChargeSignal(body, ctx)` 新增 `ChargeContext`，并把所有「零费用」出口收敛到一个内部函数 `confirmZero()`。**五个条件必须同时成立**：

| # | 条件 | 不满足时的 `reason` |
| --- | --- | --- |
| 1 | 该渠道费用合同已验证（`video_fee_query` 或 `video_cancel_fee_query` 有 `verified` 记录） | `fee_contract_unverified` |
| 2 | 上游明确声明 `final: true`（`final: false` 与「缺省」都不算） | `amount_not_final` / `finality_unconfirmed` |
| 3 | 金额确实为 0，且不存在与之矛盾的正数金额字段 | `contradictory_charge_fields` |
| 4 | 币种显式给出且为 `CNY`（**缺失绝不默认 CNY**） | `currency_missing` / `currency_unsupported:*` |
| 5 | 单位明确：有金额字段时必须是 `cent` / `yuan`；`cost_cents` 只接受 `cent` | `unit_missing` / `unit_unsupported:*` |

`cost_cents: 0` 与 `cost: 0` 的区别被显式建模：

- `cost_cents` 的字段名自带单位（分），因此不强制要求 `unit` 字段，但**必须**给出币种；
- `cost` / `amount` 是裸数字，**必须**同时给出币种和单位，否则不知道是「0 元」还是「0 分」。

`ChargeSignal` 新增两个字段，供账务与审计使用：

```ts
contractVerified: boolean;              // 零费用是否建立在已验证合同上
source: "provider" | "internal_no_task"; // 结论来源
```

### 3.2 自动退款闸门

```ts
export function chargeAllowsFullRefund(signal: ChargeSignal): boolean {
  if (signal.outcome !== "no_charge_confirmed") return false;
  return signal.contractVerified === true || signal.source === "internal_no_task";
}
```

即自动全额退款只有两个合法来源：

1. **Provider 明确返回零费用 + 该渠道费用合同已验证**；
2. **内部不变式**：本地从未拿到 `providerTaskId`，说明创建请求没有产生上游任务，因此不存在上游费用（`noUpstreamTaskCharge()`，单独标记 `source`）。

第 2 条不是「解析上游响应得出的结论」，而是 `tasks` 表的不变式：`running` 必然已写入 `provider_task_id`，`queued` 从未调用上游。它在审计里与「合同确认免费」明确区分，避免被当成通用零费用依据。

### 3.3 渠道费用合同核验

新增 `feeContractStatus(channelId)`（`src/core/provider-contract.ts`），复用已有的 `provider_capability_verifications` 表：

- 只认 `video_fee_query` / `video_cancel_fee_query` 两项能力；
- **每个能力只看最新一条记录**：重新验证失败可以推翻此前的 `verified`；
- 没有记录、未验证、验证失败 → `verified: false`，零费用一律 `charge_unknown`；
- legacy 单网关（`channelId` 为空）没有渠道合同 → 同样不采信。

`cancelUpstream()` 与 `observeProviderTask()` 在解析费用前各查一次，把结果作为 `contractVerified` 传入；取消、轮询两条链路的判定标准因此完全一致。

### 3.4 落库失败补偿与主链路对齐

```ts
const canAutoRefund = attempt.outcome === "cancelled" && chargeAllowsFullRefund(attempt.charge);
```

- `true` → 失败 + 全额退款（保留原审计 `video.persist_failed`）；
- `false` → 失败 + **钱转 review**，错误码 `persist_charge_unverified:<reason>`，补偿记录与任务 `result` 里写明 `chargeOutcome` / `chargeReason` / `chargeEvidence` / `chargeContractVerified`。

### 3.5 审计留痕

取消与补偿的审计事件（`video.cancel_unconfirmed`、`video.persist_unconfirmed`）新增：

```
chargeOutcome, chargeReason, chargeEvidence, chargeCents,
chargeContractVerified, chargeSource
```

运营在 Review 详情里能直接看到「为什么这一笔没有自动退款」，不需要翻代码。

### 3.6 修改文件清单

| 文件 | 改动 |
| --- | --- |
| `src/core/upstream-outcome.ts` | 重写费用判定：`confirmZero()` 五条件闸门、`ChargeSignal` 增加 `contractVerified`/`source`、`noUpstreamTaskCharge()`、`chargeAllowsFullRefund()` 收紧 |
| `src/core/provider-contract.ts` | 新增 `feeContractStatus()`（复用能力验证表，每个能力取最新记录） |
| `src/modules/tasks.ts` | 取消/轮询传入合同状态；落库失败补偿改为按费用结论退款；补偿、任务结果、审计补费用证据；review 错误码区分 `cancel_charge_unverified` |
| `src/core/channel/providers/mock.ts` | `cancel_ok_no_charge` 补齐 `currency/unit/final`；新增 5 种「残缺零费用」故障注入（USD / 缺币种 / `final:false` / 缺 final / `cost_cents:0` 缺币种） |
| `scripts/lib/provider-rules.mjs` | 新增 `seedFeeContractVerified()`（登记费用合同验证记录） |
| `scripts/upstream-outcome-test.mjs` | 费用矩阵重写为 `[F1]` 有金额 / `[F2]` 零费用闸门，零费用部分共 26 条断言 |
| `scripts/upstream-compensation-test.mjs` | 新增 C11–C16（未验证渠道、USD、缺币种、`final:false`、缺 final、`cost_cents` 缺币种）与 P3（落库失败但费用未知）；C1/C10/P2 改为先登记合同 |
| `scripts/tasks-async-test.mjs` | 慢渠道登记费用合同（保持「取消退款只发生一次」的原意） |
| `docs/architecture/phase-5-3j-correction-zero-charge-safety.md` | 本报告 |

**没有数据库 Migration**：费用合同复用 `provider_capability_verifications`（5.3I 建表），未新增表/列，SQLite 与 PostgreSQL 结构不变。

---

## 4. 零费用判定矩阵（修正后）

`✓` = 满足，`-` = 未提供，`×` = 不满足。

| 信号 | 合同已验证 | 币种 | 单位 | final | 结论 |
| --- | --- | --- | --- | --- | --- |
| `charged:false` | × | 任意 | 任意 | 任意 | `charge_unknown(fee_contract_unverified)` |
| `charged:false` | ✓ | - | 任意 | true | `charge_unknown(currency_missing)` |
| `charged:false` | ✓ | USD | 任意 | true | `charge_unknown(currency_unsupported:USD)` |
| `charged:false` | ✓ | CNY | token | true | `charge_unknown(unit_unsupported:token)` |
| `charged:false` | ✓ | CNY | -/cent/yuan | - | `charge_unknown(finality_unconfirmed)` |
| `charged:false` | ✓ | CNY | -/cent/yuan | false | `charge_unknown(amount_not_final)` |
| `charged:false` + 正数金额 | 任意 | 任意 | 任意 | 任意 | `charge_unknown(contradictory_charge_fields)` |
| `charged:false` | ✓ | CNY | -/cent/yuan | true | **`no_charge_confirmed`** |
| `cost_cents:0` | ✓ | CNY | -/cent | true | **`no_charge_confirmed`** |
| `cost_cents:0` | ✓ | - | 任意 | 任意 | `charge_unknown(currency_missing)` |
| `cost:0` | ✓ | CNY | yuan | true | **`no_charge_confirmed`** |
| `cost:0` | ✓ | - | yuan | true | `charge_unknown(currency_missing)` |
| `cost:0` | ✓ | USD | yuan | true | `charge_unknown(currency_unsupported:USD)` |
| `cost:0` | ✓ | CNY | - | true | `charge_unknown(unit_missing)` |
| `cost:0` | ✓ | CNY | yuan | - | `charge_unknown(finality_unconfirmed)` |
| `cost:0` | ✓ | CNY | yuan | false | `charge_unknown(amount_not_final)` |
| `billing.status:none` | × | 任意 | 任意 | 任意 | `charge_unknown(fee_contract_unverified)` |
| 无任何费用字段 | 任意 | 任意 | 任意 | 任意 | `charge_unknown(no_fee_fields)` |

正数金额路径保持不变：`cost_cents`（整数分）或 `CNY + cent/yuan` 可结算；USD、未知单位、`final:false`、小数分一律 `charge_unknown`（本次未改动该部分语义）。

---

## 5. 自动退款条件（完整）

一次取消要自动全额退款，必须同时满足：

1. 取消结论是 `cancelled`（`already_finished` / `unsupported` / `failed` / `unknown` 一律不行）；
2. `chargeAllowsFullRefund(charge)` 为真，即：
   - `outcome = no_charge_confirmed` **且** `contractVerified = true`（Provider 明确零费用），**或**
   - `source = internal_no_task`（本地从未创建上游任务）；
3. 任务行从 `cancel_requested` 条件更新成功（并发取消只有一个能走到账务）；
4. `billing.refund()` 自身的条件迁移（`reserved → refunded`）成功。

落库失败补偿走同一套 1–4（第 3 条对应 `creating → failed`）。任何一条不满足都只会写 `review`，不会动余额。

---

## 6. 测试

### 6.1 新增/更新的断言

`scripts/upstream-outcome-test.mjs`（纯函数，无数据库）：

- 未验证渠道 + 完整零费用字段 → `charge_unknown(fee_contract_unverified)`，不允许退款；
- 已验证渠道 + 完整零费用字段 → `no_charge_confirmed`，允许退款；
- `charged:false` 缺 final / 缺币种 / USD / 单位非法；
- `cost_cents:0` 缺币种 / USD；
- `cost:0` 缺币种 / USD / `final:false` / 缺 final / 缺单位；
- `charged:false` 与正数金额并存 → `contradictory_charge_fields`；
- `billing.status:none` 未验证 → unknown；
- 内部不变式 `noUpstreamTaskCharge()` 允许退款但 `contractVerified=false`；
- 正数金额路径（USD、未知单位、小数分、`final:false`）语义未变。

`scripts/upstream-compensation-test.mjs`（HTTP + 真实数据库）：

| 用例 | 断言 |
| --- | --- |
| C11 未验证渠道宣称免费 | `charge_unknown` / `moneyStatus=review` / 余额不变 / 补偿记录 `fee_contract_unverified` |
| C12 已验证 + USD 零费用 | `charge_unknown` / review / 余额不变 |
| C13 已验证 + 缺币种 | `charge_unknown` / review / 补偿记录 `currency_missing` |
| C14 已验证 + `final:false` | `charge_unknown` / review |
| C15 已验证 + 缺 final | `charge_unknown` / review |
| C16 已验证 + `cost_cents:0` 缺币种 | `charge_unknown` / review |
| C1/C10 已验证 + 完整零费用 | **唯一**自动退款路径，余额全额退回 |
| P2 落库失败 + 取消确认 + 费用确认 | 全额退款 |
| P3 落库失败 + 取消确认 + 费用未知 | **不退款**，`persist_charge_unverified`，预扣转 review |

### 6.2 执行结果

全量命令：`node --experimental-strip-types --experimental-sqlite scripts/phase-5-3-verify.mjs`
（脚本在 `totalFail === 0` 时 `process.exit(0)`，任一子测试失败即退出码 1）

| 子测试 | 驱动 | 断言 | 失败 |
| --- | --- | --- | --- |
| TypeScript（`tsc --noEmit`） | — | 1 | 0 |
| 架构与并发边界扫描 | — | 33 | 0 |
| 并发一致性 | SQLite | 114 | 0 |
| 并发一致性 | PostgreSQL | 116 | 0 |
| 任务准入（5.3G） | SQLite / PostgreSQL | 38 · 38 | 0 |
| Review 管理端（5.3G） | SQLite / PostgreSQL | 45 · 45 | 0 |
| 受理/取消/费用判定矩阵 | — | **126** | 0 |
| 上游补偿（5.3H） | SQLite / PostgreSQL | **138 · 138** | 0 |
| 客户端幂等（5.3I） | SQLite / PostgreSQL | 89 · 89 | 0 |
| Provider 契约（5.3J） | SQLite / PostgreSQL | 72 · 72 | 0 |
| Phase 5.1 + 5.2 回归（含双驱动 E2E / 迁移 / schema-diff） | 双驱动 | 1129 | 0 |
| 仓库状态自检 | — | 4 | 0 |
| **合计** | | **2287** | **0** |

**退出码 0**（`totalFail === 0` 才会 exit 0）。

单独执行的专项（与聚合结果一致）：

| 命令 | 结果 |
| --- | --- |
| `upstream-outcome-test.mjs` | 126 / 0 |
| `upstream-compensation-test.mjs --driver sqlite` | 138 / 0 |
| `upstream-compensation-test.mjs --driver postgres` | 138 / 0 |
| `provider-contract-test.mjs --driver sqlite` | 72 / 0 |
| `provider-contract-test.mjs --driver postgres` | 72 / 0 |
| `tasks-async-test.mjs` | 25 / 0 |

对比：5.3J 收尾 2195 / 0 → 本次 2287 / 0，净增 92 条：判定矩阵 +23、补偿用例 +34×2、任务与 Worker +1。

**过程中一次真实失败（如实记录）**：第一轮补偿测试在 K4 出现 `401 unauthenticated`。
原因不是产品代码，而是新增 6 个用例各注册一个用户，把登录接口的限流（20 次/分钟）
推过阈值，`newUser` 拿到的是未登录的 client。修正方式是把 C11–C16 改为共用一个测试用户
并显式使用提交响应里的 `taskId`（不依赖「最后一条任务」的排序），不是放宽任何断言。
修正后双驱动均 138 / 0。

---

## 7. 未解决风险

1. **费用合同靠人工取证**：`provider_capability_verifications` 里没有 `video_fee_query` / `video_cancel_fee_query` 的 `verified` 记录时，**所有零费用都会进 Review**。这是有意的保守，但意味着上线初期运营队列会增加；必须先对主力渠道取证，再逐条登记。
2. **`final: true` 是上游的声明，不是证明**：如果某渠道把「暂估金额」标成 `final: true`，零费用仍可能被误信。只能靠渠道级证据与抽查缓解，代码无法自证。
3. **`charged: false` 的语义依赖契约**：本实现要求「合同已验证 + 币种 CNY + 单位明确 + final」。真实 Provider 往往只返回 `charged: false` 而没有币种/单位，会落到 `currency_missing` → Review；需要适配器在 `parseChargeSignal` 之前把厂商字段映射成这套契约（本阶段未做，属于真实联调范围）。
4. **正数金额的最终性未收紧**：`cost_cents: 30` 不带 `final` 仍会按 30 分结算。这不会多扣用户钱（结算金额小于预扣），但若上游后续调高金额，平台承担差额。本次按要求只修零费用，未扩大范围。
5. **`internal_no_task` 依赖任务表不变式**：`running` 必有 `providerTaskId`、`queued` 未调用上游。若未来新增「先调用上游再落 running」的路径，这条捷径需要重新评估。
6. **无真实 Provider 验证**：当前 `channels` 表为空，所有结论均来自 mock 与单元测试；`final`/`currency`/`unit` 字段名是离火自定义契约，尚未与任何真实厂商对齐。

---

## 8. Git 状态

| 项目 | 值 |
| --- | --- |
| 分支 | `feature/p1-unified-channels` |
| HEAD | `6514e1bc9785968fd4797c6815b05f9b44f4ff27`（未变） |
| 暂存区 | 空 |
| 工作区 | 118 条目（修改 52 / 删除 1 / 新增 65）；修正前 117，净增 1（本报告） |
| 前端工作区 | `Desktop/lihuo`：261 个未提交改动，**零修改** |
| 提交 / 推送 / 部署 | 均未执行 |

---

## 9. 本阶段明确未做

- 未修改 `provider_error_rules` 与 4xx 判定；
- 未新增/修改数据库 Migration（复用 5.3I 的能力验证表）；
- 未接入任何真实 Provider、未发送真实上游请求；
- 未修改前端（当前 261 个未提交改动原样保留）；
- 未进入 Phase 5.4，未部署、未 commit、未 push、未切分支。
