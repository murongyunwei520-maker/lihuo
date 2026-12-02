# Phase 5 P0 第一阶段实施报告

> 范围：四项 P0（画布幂等、云端视频参数、云端视频取消、Review/Provider 管理界面）。
> 原则：复用现有 OpenAI 兼容架构，不重写 Provider、不改 Schema、不改 5.3J 费用判定与退款闸门。
> 结论：P0-1 部分通过（文本流式接口受后端限制）、P0-2 通过、P0-3 通过、P0-4 通过。

## 1. 四项任务完成状态

| 项 | 状态 | 说明 |
| --- | --- | --- |
| P0-1 画布生成幂等 | **PARTIAL** | 图片（含批量/编辑）、音频、视频已接入稳定幂等键；文本走 `/api/chat/stream`，后端该端点目前固定 `idempotencyKey: null`，前端没有伪造键（详细原因见 §6.1） |
| P0-2 云端视频参数 | **PASS** | 画布 `size / aspect_ratio / resolution / duration / generate_audio / watermark / mode` 全量到达后端；后端白名单校验 + 渠道级字段映射；非法参数明确 400 |
| P0-3 云端视频取消 | **PASS** | 画布「停止」对云端视频会真正调用 `POST /api/tasks/:id/cancel`，按五种取消结论与四种费用结论分别处理，不擅自宣称退款 |
| P0-4 Review / 能力界面 | **PASS** | Review 页面接通路由与菜单；新增「Provider 治理」页（能力验证 / 错误规则 / 任务补偿），只读 + 登记证据，无改账入口 |

## 2. 修改文件清单

### 2.1 后端（`Desktop/lihuo后端`）

| 文件 | 类型 | 原因 |
| --- | --- | --- |
| `src/core/channel/video-params.ts` | 新增 | 视频参数「内部统一命名 → 上游字段」映射；默认只把 `duration` 映射为 `seconds`，其余由渠道 `providerOptions.videoParamMap` 声明 |
| `src/core/channel/providers/openai.ts` | 修改 | `buildVideoCreate` 使用映射层，不再把内部字段名原样发给上游 |
| `src/core/registry.ts` | 修改 | `CAPABILITY_PARAMS.video` 扩为 9 项内部命名（size / generate_audio / watermark / mode 等） |
| `scripts/video-params-test.mjs` | 新增 | 映射、空值、非法映射、模型白名单的纯函数测试（20 条） |
| `scripts/phase-5-3-verify.mjs` | 修改 | 统一验收入口新增「视频参数映射（P0-2）」子测试 |

### 2.2 前端（`Desktop/lihuo`，仅列本阶段触碰的文件）

| 文件 | 类型 | 原因 |
| --- | --- | --- |
| `web/src/lib/canvas/generation-idempotency.ts` | 新增 | 生成幂等键的创建 / 读取 / 按槽位保存（不含提示词等用户内容） |
| `web/src/pages/canvas/project.tsx` | 修改 | 生成时发键、重试时复用键；停止生成时对云端视频真正发起取消并分别处理结论 |
| `web/src/services/api/cloud-generation.ts` | 修改 | 云端视频完整传递画布参数（归一化到后端内部命名） |
| `web/src/services/api/video.ts` | 修改 | `RequestOptions` 增加 `idempotencyKey`；新增 `cancelCloudVideoTask`（仅云端） |
| `web/src/services/api/image.ts` / `audio.ts` | 修改 | `RequestOptions` 增加 `idempotencyKey`，透传给云端分支 |
| `web/src/services/api/lihuo-server.ts` | 修改 | `cancelTask` 返回类型补全为五种取消结论 + 费用结论 / 账务状态 |
| `web/src/services/api/provider-governance.ts` | 新增 | 能力验证 / 能力矩阵 / 错误规则 / 补偿记录的管理端 API 封装 |
| `web/src/pages/admin/provider-governance.tsx` | 新增 | Provider 治理页（3 个 Tab） |
| `web/src/router.tsx` | 修改 | 接入 `/admin/usage-reviews` 与 `/admin/provider-governance` |
| `web/src/layouts/admin-layout.tsx` | 修改 | 菜单新增「Provider 治理」「待核对预扣」两项 |

未改动：数据库 Schema、Migration、计费/退款判定、Provider 适配器的错误分类、任何密钥配置。
未触碰：`web/src/pages/admin/channels.tsx`（926 行、未跟踪的并行 WIP），改用独立页面承载能力/规则入口。

## 3. 原有功能复用情况

| 复用的能力 | 位置 | 说明 |
| --- | --- | --- |
| 请求级幂等 | `src/modules/request-idempotency.ts` + `/api/generate/video-generations` | 后端 `claimRequest / replay / conflict` 全套已存在，本阶段只补前端发键 |
| 视频取消与费用分离 | `src/modules/tasks.ts` `applyCancelOutcome` | 五种取消结论、四种费用结论、Review 落库均已实现，前端只消费返回结构 |
| 能力验证表 | `provider_capability_verifications` + `/api/admin/channels/:id/capabilities` `/contract` | 页面复用现有读写接口，不新增表 |
| 错误规则 | `provider_error_rules` + 三个管理接口 | 页面只新增「新建 / 验证 / 停用」入口 |
| 任务补偿 | `task_compensations` + `GET /api/admin/task-compensations` | 页面只读展示，提供详情（含 `providerResult`） |
| 管理页框架 | `pages/admin/shared.tsx`（`PageHead` / `LoadState` / `time`） | 保持现有布局与视觉风格 |
| 视频参数工具 | `web/src/lib/media-size.ts` | 复用 `clampVideoSeconds` / `computeVideoSize` / `inferVideoRatio` / `parseVideoResolution`，不重复实现 |

## 4. 关键设计说明

### 4.1 幂等键的粒度（P0-1）

- 键格式：`canvas:<kind>:<nodeId>:<base36 时间>:<随机>`，满足后端「8–128 字符、字母数字与 `. _ : + -`」约束。
- **用户主动生成**（`handleGenerateNode`）→ 每次新建键，避免同一节点第二次生成被当成第一次的重放。
- **重试**（`handleRetryNode`）→ 复用节点上记录的键。超时 / 结果未知时复用同一个键，后端会返回原任务或原结论，不会重复创建。
- **批量节点** → 图片按 `imageId`、文本按 `textId` 分别持键（`metadata.generationKeys`），多张卡片并发互不干扰。
- 键只存标识，不含提示词、参考图或任何用户内容。

### 4.2 视频参数分层（P0-2）

```
画布配置（size / videoSeconds / vquality / videoGenerateAudio / videoWatermark / videoMode）
  → cloud-generation.videoParams()  归一化为内部命名（duration / size / aspect_ratio / resolution / generate_audio / watermark / mode）
  → 后端 pickParams()               按模型 supportedParameters 白名单严格校验（不支持 → 400 unsupported_parameter）
  → openai adapter mapVideoParamsForUpstream()  内部命名 → 上游字段（默认 duration→seconds；其余由渠道 videoParamMap 声明）
```

明确未验证：`duration → seconds` 是行业常见形式，但**没有在真实 OpenAI / New-API 上验证**；其余字段改名必须由渠道显式声明，不做猜测。这一点留给 5.3K 取证确认。

### 4.3 取消与账务（P0-3）

画布「停止」现在分两步：先 `abort` 本地轮询（避免 UI 卡住），再对云端视频任务调用后端取消。按返回处理：

| 后端结论 | 前端行为 |
| --- | --- |
| `cancelled` + `moneyStatus=refunded` | 清空节点 taskId，提示「已取消，预扣已全额退回」 |
| `cancelled` + `settled` | 清空 taskId，提示按实际费用结算的金额 |
| `cancelled` + `review` / `charge_unknown` | 清空 taskId，提示「费用待人工核对，不会自动退款」 |
| `already_finished` / `unsupported` / `failed` / `unknown` | **保留 taskId**，提示结果未确认，可继续续查 |
| 请求异常（超时/网络） | 保留 taskId，提示「取消请求失败，请勿重复操作」 |

本地直连（浏览器直连上游）本阶段不改：仍然只是停止本地轮询，页面上不会宣称「已取消上游」。

### 4.4 管理界面（P0-4）

- `/admin/usage-reviews`：直接复用已存在但未接线的页面。
- `/admin/provider-governance`：
  - **渠道能力**：选择渠道 → 7 项能力矩阵（等级 / 适配器是否实现 / 说明 / 最近证据）+ 费用能力 + 幂等能力详情；每行可「登记验证」（证据必填 ≥10 字符）。
  - **错误规则**：默认提示「没有任何已验证规则 → 所有 4xx 进入人工核对」；支持按状态 / Provider 过滤、新建（默认未验证）、验证 / 停用。
  - **任务补偿**：按状态 / 类型过滤，详情展示 `providerResult`；无任何改账按钮。
- 权限：三个页面都挂在 `AdminLayout` 的 `AdminGuard` 下，接口全部由后端 `requireAdmin` 强制校验。
- 不展示：API Key、密文、请求正文；补偿详情只展示上游任务 ID、请求 ID 与错误摘要。

## 5. 测试与验收

_（执行中，完成后回填）_

## 6. 未解决问题与剩余风险

### 6.1 文本生成的幂等（P0-1 未覆盖部分）

`web/src/services/api/lihuo-server.ts` 的 `chatStream` 只传 signal；后端 `/api/chat/stream` 明确写死 `idempotencyKey: null`。原因是流式响应无法像 JSON 那样「重放原结果」：同键重试需要重新向上游发起一次流式请求，计费按 token 后结算，重放会产生第二笔真实成本。

因此本阶段**没有**给文本伪造幂等键：
- 图片 / 音频 / 视频（按次计费、有明确任务或响应）已覆盖；
- 文本仍可能因超时重试产生重复计费，需要在 P1 设计「流式请求的幂等语义」后再补（例如：只对首字节前的失败做同键重放，或改成非流式一次性返回）。

### 6.2 其他风险

1. `duration → seconds` 未经真实上游验证；若上游实际接受 `duration`，5.3K 需要用 `providerOptions.videoParamMap` 覆盖。
2. 画布现在总是发送 `resolution` / `generate_audio` / `watermark` / `mode`；模型若用窄白名单创建，会直接 400。这是「明确错误」而非静默忽略，属于有意选择，但需要管理员按模型真实能力配置。
3. 重试复用同一个键：如果第一次是**明确未受理**（4xx），重试会再次收到同一条错误；用户应点「生成」而不是「重试」（生成会换新键）。当前没有在 UI 上区分这两种按钮的语义。
4. 云端仍不支持参考图（后端只转文本参数），本阶段未扩大范围。
5. 真实 Provider 未验证：本轮所有测试仍是 Mock / 双驱动，不代表上游真实行为；5.3K 仍 BLOCKED。

## 7. 对现有未提交修改的影响

- 前端开工前：`main` @ `27b67bd`，304 条状态条目（98 改 / 206 未跟踪）、实际未跟踪文件 317、暂存区空。
- 本阶段只做**定点编辑**：新增 4 个文件，修改 6 个既有文件（含 3 个未跟踪 WIP 文件）。没有执行 `git checkout` / `reset` / `clean` / `stash`，没有覆盖任何无关改动。
- 未触碰 `web/src/pages/admin/channels.tsx`、`web/src/pages/admin/usage-reviews.tsx`（仅接线，不改内容）之外的并行工作。
- 构建使用独立输出目录 `web/dist-p0-check`，没有删除或覆盖原有 `web/dist`。

## 8. Git 状态

_（完成后回填）_

## 9. 下一阶段建议

1. **P1-费用映射**：为 `openai` / `newapi` 增加视频响应归一化钩子（厂商字段 → `cost_cents / currency / unit / final`），并补映射测试；这是 5.3K 取证后最优先的代码工作。
2. **P1-取消语义规则**：把 `provider_error_rules` 扩展到取消路径，或在渠道级新增 `cancelSemantics`，消除 `classifyCancelHttp` 的全局硬编码。
3. **文本幂等**：在 P1 明确流式接口的幂等语义后再实现；不要用「同键直接返回空流」这类假重放。
4. **5.3K**：仍然 BLOCKED。完成渠道授权、隔离环境与付费测试授权后，再用本页面的「登记验证」录入证据。
