# P1-4 专项验收报告：BYOK 自定义模型

分支：`feature/p1-unified-channels`
验收基线：`8d42eb8`（三个 P1-4 提交：`c41b822`、`262970d`、`8d42eb8`）
验收日期：2026-11-19
验收方式：只读代码审查 + 定向 HTTP 用例 + 全量回归 + 前端类型检查/构建
状态：**未修改任何源码；后端工作区干净；前端 122 个既有 WIP 未触碰。**

---

## 0. 验收结论

| # | 检查项 | 结论 |
|---|---|---|
| 1 | 平台模型下架后，已有 BYOK 绑定仍可用 | **PASS** |
| 2 | 自定义模型 Provider 强制与 BYOK 渠道一致 | **PASS** |
| 3 | 删除仍有绑定的自定义模型会阻断并提示先解绑 | **PASS**（附一处残留说明） |
| 4 | 用户模型使用 `um_` 前缀且服务端隔离命名空间 | **PASS** |
| 5 | text/image/audio 按 Provider Adapter 真实支持开放 | **PARTIAL** |
| 6 | 视频 BYOK 仍然明确禁止 | **PASS** |
| 7 | 自定义模型完整经过 Gateway 与 Adapter | **PASS**（mock E2E；真实厂商 **NOT RUN**） |
| 8 | 越权、ID 伪造、密钥泄露、错误计费 | **PASS** |
| 9 | 兼容平台渠道、本地渠道、原 BYOK 配置 | **PASS**（本地真实直连 **NOT RUN**） |

总体：**9 项中 8 PASS、1 PARTIAL、0 FAIL；另有 2 个外部环境项未执行**。

---

## 1. Git 与工作区

- 当前分支：`feature/p1-unified-channels`
- 后端 HEAD：`8d42eb8 test(p1-4): custom model E2E, migration coverage and docs`
- 后端 `git status`：干净（无未提交文件）
- 前端：122 个既有未提交/WIP 文件，本轮未修改、未覆盖；仅做类型检查与构建
- 本轮未新增/删除源码，仅新增本验收报告

---

## 2. 逐项验收

### 2.1 平台模型下架后，已有 BYOK 绑定仍可用 — PASS

定向用例（真实 HTTP + SQLite）：

1. 管理员创建平台文本模型 `p1-acc-life-*`，设置价格并上架。
2. 用户创建 mock BYOK 渠道，绑定该平台模型。
3. 下架前：BYOK 对话 `200`、`cost=0`；平台对话 `200`、正常扣费。
4. 管理员 `PATCH /api/admin/models/:id { enabled:false }` 下架。
5. 下架后：BYOK 对话仍 `200`、`cost=0`；平台对话 `400 model_disabled`。
6. 删除该模型返回 `409 model_in_use`（仍有 BYOK 绑定）。

代码依据：

- `src/core/byok/model-map.ts` 的 `catalog` 分支只从 `models` 取能力，不检查 `enabled`。
- `src/modules/chat.ts` / `generate.ts` 仅平台分支调用 `requireUsableModel` 与价格校验。

### 2.2 自定义模型 Provider 强制与渠道一致 — PASS

- `src/modules/byok.ts` 的 `parseModels` 对 `modelSource=custom` 校验
  `userModel.provider_type === channel.provider_type`，不一致返回 `400 provider_mismatch`。
- 用例：`openai` 自定义模型绑定到 `mock` 渠道 → `400 provider_mismatch`。
- 渠道 Provider 在 `PATCH /api/me/channels/:id` 中不可修改，不存在“绑定后改 Provider”绕过。

局限：Provider 与协议目前是 1:1（`provider_type` 同时决定鉴权头和报文格式），因此未单独存 `protocol` 字段；这是审计确认的设计，不算失败。

### 2.3 删除仍有绑定的自定义模型会阻断 — PASS（附残留说明）

- `src/core/byok/models.ts` 的 `deleteUserModel` 统计 `user_key_models` 绑定；
  有绑定返回 `409 user_model_in_use`，提示“请先解除绑定”。
- 用例：绑定中的自定义模型删除 → `409`；解绑后删除 → `200`；删除后调用 → `byok_model_not_configured`。
- 渠道视图在删除后不再包含该模型。

残留说明：统计只覆盖 `deleted_at IS NULL` 的 BYOK 渠道。若渠道已被软删除，其历史映射仍留在 `user_key_models`，但该渠道已不可调用，因此不阻断删除；这不影响“活跃绑定”的保护语义。

### 2.4 `um_` 前缀与服务端命名空间隔离 — PASS

- `createUserModel` 服务端生成 `um_<12 hex>`，客户端不能指定 ID。
- 定向用例：请求体携带 `id:"um_forged_id"`，返回的 ID 仍为服务端生成的 `um_f3b945c89f40`。
- `getUserModel` / `listUserModels` / `resolveByokTarget` / `parseModels` 全部带 `user_id` 条件。
- 定向用例：用户 B 读取/修改/删除/绑定用户 A 的 `um_` 模型，全部 `404`；
  用户 B 的 `/api/me/models` 与 `/api/me/channels/catalog` 均看不到 A 的模型（0 条）。
- 管理员创建 `um_` 前缀模型被 `400 reserved_model_id` 拒绝。

### 2.5 text/image/audio 按 Adapter 真实支持开放 — PARTIAL

**现状：**

- `createUserModel` 只校验能力枚举 `text|image|audio`，不校验 Provider Adapter 是否支持该操作。
- `parseModels` 只校验 Provider 一致，不校验 Adapter 能力。
- 运行时 `byokBuffered.prepare` 才调用 `adapter.supports(op)`，不支持时返回 `400 byok_provider_unsupported`。

**定向用例：**

| 组合 | 创建 | 绑定 | 调用 |
|---|---|---|---|
| Anthropic + image | `201` | `201` | `400 byok_provider_unsupported`（Anthropic 只支持 chat/stream/health） |
| Gemini + audio | `201` | `201` | `400 byok_provider_unsupported`（Gemini 不支持 audio_speech） |

**影响：**

- 不会产生错误计费或越权；失败发生在发上游请求之前，Key 不会泄露。
- 但用户可以在 UI/API 里保存一个“注定无法调用”的模型组合，直到调用时才看到错误；
  不符合“按 Adapter 真实支持情况开放”的目标。

**建议（本轮不修改）：**

- 创建自定义模型或绑定时，用 `providerSupports(provider, opForCapability)` 预校验；
- 前端能力选项按 Provider 过滤（Anthropic 仅 text；Gemini text/image；OpenAI/NewApi 全量；custom 不含 audio）。

### 2.6 视频 BYOK 明确禁止 — PASS

- 自定义模型只允许 `text/image/audio`，`capability=video` 创建 → `400 capability_not_supported`。
- 平台视频模型绑定到 BYOK 渠道 → `400 byok_video_unsupported`。
- `/api/generate/video-generations` 在模型/价格校验前判断 `keySource=byok`，返回 `400 byok_video_unsupported`。
- 回归用例 `byok-test.mjs` 的视频 BYOK 检查通过。

### 2.7 自定义模型完整经过 Gateway 与 Adapter — PASS（mock E2E）

定向用例（mock Provider，真实 HTTP）：

| 场景 | 结果 |
|---|---|
| 文本对话 `/api/chat` | `200`，`keySource=byok`，`cost=0` |
| 流式 `/api/chat/stream` | `200`，`text/event-stream`，收到 `done` 且 `keySource=byok` |
| 生图 `/api/generate/image-generations` | `200`，`X-Lihuo-Cost-Cents: 0` |
| 语音 `/api/generate/audio-speech` | `200`，`content-type: audio/mpeg`，`cost=0` |

链路：`/api/*` → `byokBuffered`/`byokStream` → `adapterFor(provider_type)` → `fetchUpstream` → 归一化 → `recordByokUsage`。自定义模型的能力/展示名来自 `user_models`，上游名来自 `user_key_models.provider_model`。

**NOT RUN：** 真实 OpenAI / Anthropic / Gemini 网络调用（无真实 Key/网络授权），因此真实厂商的协议兼容性未在本轮验证。

### 2.8 越权、ID 伪造、密钥泄露、错误计费 — PASS

| 检查 | 结果 |
|---|---|
| 用户 B 读/改/删用户 A 的 `um_` | 全部 `404` |
| 用户 B 绑定用户 A 的 `um_` | `404 user_model_not_found` |
| 用户 B 目录/列表看到 A 的模型 | 0 条 |
| 请求体伪造 `id` | 服务端忽略，返回新 `um_` |
| 响应/日志/DB 明文 Key | 无；响应仅末 4 位；`user_api_keys.api_key_cipher` 为 `v1.*` 密文 |
| 错误信息泄露 Key | 上游错误经 `sanitizeUpstreamMessage`，未含 Key |
| BYOK 计费 | `cost=0`、`upstream_cost_micros=0`、不写平台渠道成本表 |
| 平台计费 | 正常扣费，回归 72/72 + 73/73 |
| 并发计费 | 12 个并发 BYOK 请求全部 `200`、`cost=0`、余额不变、DB 汇总为 0 |

安全测试脚本 `security-test.mjs` **49/49** 通过；自定义模型测试 **53/53** 通过。

### 2.9 兼容平台渠道、本地渠道、原 BYOK 配置 — PASS（本地真实直连 NOT RUN）

| 范围 | 结果 |
|---|---|
| 平台渠道 / 路由 / 计费 | 回归 73/73 |
| 原 BYOK Key / 旧 `/api/me/keys` / `apiKeyId` | 回归 72/72、整合 46/46 |
| 旧库 `user_key_models` 无 `model_source` | 迁移 5/5，存量行默认 `catalog`，数据保留 |
| 旧 Key 自动补齐 | 只补一次，清空后不补回（46/46 覆盖） |
| 本地渠道编辑器 / 直连调用 | 本轮未修改；`ChannelModel` 仅新增可选 `label`，本地无 label 时行为不变 |
| 前端构建 | `tsc` 通过、`vite build` 通过 |

**NOT RUN：** 浏览器内本地渠道真实直连上游调用；本轮无浏览器自动化与本地上游环境。

---

## 3. 测试执行结果

后端验收实例：`127.0.0.1:3228`（独立数据目录 `/tmp/lihuo-accept-p14`）

| 测试 | 结果 |
|---|---|
| 自定义模型端到端 `byok-custom-model-test.mjs` | **53 / 53** |
| BYOK 旧库迁移 `byok-schema-migration-test.mjs` | **5 / 5** |
| P0 冒烟 `smoke.mjs` | **46 / 46** |
| 安全 `security-test.mjs` | **49 / 49** |
| 渠道中心 `channel-test.mjs` | **73 / 73** |
| BYOK `byok-test.mjs` | **72 / 72** |
| 渠道整合 `channel-unify-test.mjs` | **46 / 46** |
| 渠道单元 `channel-unit-test.mjs` | **43 / 43** |
| BYOK 单元 `byok-unit-test.mjs` | **20 / 20** |
| SSRF 重定向 `redirect-test.mjs` | **14 / 14** |
| 旧库迁移 `migration-test.mjs` | **4 / 4** |
| 请求 ID `provider-request-id-test.mjs` | **6 / 6** |

合计 **431 项断言通过**。前端 `tsc` 与 `vite build` 通过。

定向用例（未计入上述脚本）：平台模型下架前后 BYOK/Platform 对照、Provider 不一致、伪造 ID、跨用户目录隔离、Anthropic+image / Gemini+audio 能力边界、mock 语音与流式链路。

---

## 4. 需要后续处理的事项

1. **P1-4 唯一 PARTIAL：能力开放未按 Adapter 过滤。**
   建议在 `createUserModel` 或 `parseModels` 增加 `providerSupports(provider, opForCapability)`；
   前端自定义模型弹窗按 Provider 过滤 capability。当前运行时已安全拒绝，不产生费用。

2. **真实厂商联调未做。** 需要真实 OpenAI/Anthropic/Gemini Key 才能验证协议翻译与错误映射；
   本轮只用 mock Adapter 验证了 Gateway 链路。

3. **本地渠道真实直连未做。** 需要浏览器 + 本地上游；代码未改动，构建通过。

4. **已软删除渠道的残留映射不阻断自定义模型删除。** 不影响活跃调用；如需严格“任意绑定即阻断”，可在删除查询中移除 `k.deleted_at IS NULL`，但会把历史残留也视为占用。

5. **平台下架模型仍出现在 BYOK 目录**，当前无“已下架”标签；属于体验项，不是功能缺陷。

---

## 5. 结论

P1-4 的核心目标已经达成：

- BYOK 不再强制依赖平台已注册/已上架模型；
- 用户自定义模型有独立命名空间、显式能力声明、Provider 一致性校验；
- 平台额度与 BYOK 计费严格隔离；
- 视频 BYOK 明确禁止；
- 旧平台渠道、旧 BYOK 配置与本地渠道配置保持兼容。

唯一需要后续修正的是 **能力开放的前置校验（PARTIAL）**；不构成安全或计费风险，但应在下一轮补齐。本轮验收结束，未修改任何代码。
