# 离火现有 OpenAI 接入能力全面审查（只读）

- 审查时间：2026-11-25 21:52（GMT+8）
- 审查对象：前端 `Desktop/lihuo`（`main` @ `27b67bd`）+ 后端 `Desktop/lihuo后端`（`feature/p1-unified-channels` @ `6514e1b`）
- 审查性质：**只读**。未修改任何代码，未发送真实 Provider 请求，未执行迁移，未提交/推送。
- 结论前置：**不需要重新接入 OpenAI**。代码层面的 OpenAI 兼容接入已经存在且有两条完整路径（云端 / 本地直连）；真正缺的是**渠道数据与配置**、**云端视频能力对齐**、**真实上游验证**，以及若干已实现但未接界面的能力。

---

## 0. 结论摘要

| 问题 | 回答 |
| --- | --- |
| 是否需要重新接入 OpenAI？ | **不需要**。协议层、适配器、渠道管理、模型绑定、密钥加密、计费与任务链路都已存在。 |
| 现有 OpenAI 接口能否直接复用？ | **能**。后端 `openai` / `newapi` 适配器可直连 OpenAI 官方或兼容中转；前端本地模式也能直接调用 OpenAI 兼容接口。 |
| 是否只需要补充视频能力？ | **不只是视频**。还包括：云端文本不支持图片输入、云端视频参数/参考图缺失、画布未使用幂等键、画布无取消入口、渠道/模型/价格数据为空、Review 与能力验证页面未接路由。 |
| New-API 是否可以复用现有 Provider？ | **可以**。`providerType=newapi` 与 `openai` 共用同一个适配器；但必须确认中转真的代理 `/v1/videos`、使用 Bearer 鉴权、并返回可用的请求 ID/账单。 |
| 用户真正还需要提供什么？ | **本次审查不需要任何新 Key**。将来真正启用云端生成时，才需要 1 个可用的 OpenAI 兼容 Base URL/Key、模型名、价格与账单查看权限；详见第 11.5 节。 |
| 哪些事情可以由 Codex 直接完成？ | 云端参数对齐、画布幂等键、取消入口、Review/能力页面路由、费用映射骨架、测试与文档；不需要用户提供秘密。详见第 11.6 节。 |

---

## 1. 保护与只读边界

| 项目 | 后端 | 前端 |
| --- | --- | --- |
| 分支 / HEAD | `feature/p1-unified-channels` / `6514e1b` | `main` / `27b67bd` |
| 工作区 | 122 条目（改 53 / 删 1 / 新增 68；其中 1 个是本报告） | 304 条状态条目（改 98 / 未跟踪条目 206；实际未跟踪文件 317） |
| 暂存区 | 空 | 空（0 个已暂存文件） |
| 本次改动 | **仅新增本报告**，无业务代码改动 | **无** |
| 秘密 | 未读取/输出任何 Key、密码、密文 | 同左 |
| 真实请求 | **0 次** | **0 次** |

> 前端 304 个未提交改动（比此前记录的 261 更多）全部原样保留，未做 reset/clean/stash/切分支/覆盖。

---

## 2. 现有 OpenAI 接入架构图

```mermaid
flowchart TB
  subgraph FE["前端 web（React / Canvas）"]
    C1["画布节点 / 配置节点"]
    C2["buildGenerationConfig<br/>选择模型 + 能力参数"]
    C3["services/api/image.ts<br/>text / image"]
    C4["services/api/audio.ts"]
    C5["services/api/video.ts"]
    C6["cloud-generation.ts<br/>channelMode=cloud"]
    C7["lihuo-server.ts<br/>Cookie + CSRF"]
    C1 --> C2 --> C3 & C4 & C5
    C3 & C4 & C5 -->|"channelMode=cloud"| C6 --> C7
    C3 & C4 & C5 -->|"local 直连"| U0["OpenAI 兼容上游<br/>浏览器持有 Key"]
  end

  subgraph BE["后端 lihuo后端（Fastify）"]
    B1["/api/chat · /api/chat/stream"]
    B2["/api/generate/image-generations<br/>/image-edits /audio-speech /embeddings"]
    B3["/api/generate/video-generations<br/>/api/tasks/:id · /cancel"]
    B4["executor.ts<br/>选路 / 重试 / 记账"]
    B5["router.ts<br/>渠道优先级 / 权重 / 健康 / 能力"]
    B6["Provider Adapter<br/>openai / newapi / custom / ..."]
    B7["channel-fetch.ts<br/>SSRF / 超时 / 响应上限"]
    B8["billing / tasks / compensation / review"]
    B1 & B2 & B3 --> B4 --> B5 --> B6 --> B7 --> U1["OpenAI 官方 / New-API / 兼容中转"]
    B4 --> B8
  end
  C7 --> B1 & B2 & B3
```

### 2.1 仓库内另有一个 `server/`，但不在当前调用链

- `docker-compose.stack.yml` 的 `api` 构建上下文是 `${LIHUO_API_DIR:-../lihuo后端}`（第 34–39 行），不是 `server/`。
- `web/src` 中没有任何对 `server/` 的 import。
- `server/src/modules` 只有 chat/generate 等，没有视频任务；它是历史后端副本，本次审查不作为现行实现。

---

## 3. 前端画布到后端的完整调用链

### 3.1 模式与配置

- `AiConfig.channelMode` 有三值：`cloud | remote | local`（`web/src/stores/use-config-store.ts:32`）。
- 默认值是 **`cloud`**（同文件 `:108`），即默认走后端；`remote` 没有独立分支，实际与 `local` 一样走直连（仅持久化时保留）。
- 云端模式的模型编码为 `lihuo-cloud::<modelId>` 或 `byok:<channelId>::<modelId>`（`web/src/lib/cloud-channel.ts:9-40`）。
- 本地模式的模型编码为 `<channelId>::<modelName>`，渠道来自 `config.channels`，默认渠道 Base URL 是 `https://api.openai.com`（`use-config-store.ts:102,112-126`）。

### 3.2 文本

**云端**：画布 `project.tsx:2757` → `requestImageQuestion()`（`services/api/image.ts:892`）→ `isCloudMode` 为真 → `cloudAsk()`（`cloud-generation.ts:216`）→ `chatStream()`（`lihuo-server.ts:373`）→ `POST /api/chat/stream` → `chat.ts` → `executor.chat`（`/v1/chat/completions`）。

**本地**：同一入口 → `resolveModelRequestConfig` 取渠道 Base URL/Key → `requestStreamingResponse()` → `POST {baseUrl}/v1/responses`（`image.ts:495`）。

### 3.3 图片

**云端**：`requestGeneration()`（`image.ts:716`）→ `cloudGenerateImages()`（`cloud-generation.ts:91`）→ `generate("image-generations")` 或 `generateForm("image-edits")` → `/api/generate/*` → `generate.ts` → `executor.generateImage` → adapter `/v1/images/generations` 或 `/v1/images/edits`。

**本地**：`requestGeneration` / `requestEdit` → `resolveModelRequestConfig` → axios `POST {baseUrl}/v1/images/generations` 或 `/images/edits`（`image.ts:716-880`）。

### 3.4 音频

**云端**：`requestAudioGeneration()`（`audio.ts:24`）→ `cloudGenerateAudio()`（`cloud-generation.ts:139`）→ `generateBlob("audio-speech")` → `/api/generate/audio-speech` → `synthesizeSpeech` → adapter `/v1/audio/speech`。

**本地**：同一入口 → axios `POST {baseUrl}/v1/audio/speech`（`audio.ts:53`）。

### 3.5 视频

**云端**：`completeVideoNodeTask()`（`project.tsx:340`）→ `createVideoGenerationTask()`（`video.ts:96`）→ `cloudCreateVideoTask()`（`cloud-generation.ts:164`）→ `createVideoTask()`（`lihuo-server.ts:1107`）→ `POST /api/generate/video-generations`（`tasks.ts:1398`）→ `createVideoTask`（`executor.ts:827`）→ adapter `buildVideoCreate`（`openai.ts:137`）。轮询：`waitForVideoGenerationTask()` → `cloudPollVideoTask()` → `GET /api/tasks/:id` → `tasks.ts` worker → `pollVideoTask` → adapter `buildVideoPoll`。结果：`GET /api/media/:key/url` 下载。

**本地**：`video.ts:245-304` → axios `POST {baseUrl}/v1/videos`（multipart）→ `GET /videos/{id}` → `GET /videos/{id}/content`。任务 ID 存在画布节点 `metadata.videoTaskId`，刷新后可续查（`project.tsx:399`）。

### 3.6 关键差异

| 项 | 云端 | 本地直连 |
| --- | --- | --- |
| 文本 API | `/v1/chat/completions`（后端） | `/v1/responses`（浏览器） |
| 视频创建 | JSON，只传模型参数 | **multipart**，传 prompt/seconds/size/ratio/resolution/audio/watermark/mode/参考图/视频/音频 |
| 视频参数 | 画布只传 `duration` | 画布参数基本全传 |
| 视频参考图 | **前端直接报错**（`cloud-generation.ts:170-171`） | 支持 |
| 视频取消 | 后端有 `/api/tasks/:id/cancel`，**画布没有调用它的入口**（停止只 abort 本地请求） | **未实现上游取消**（只 abort 本地轮询） |
| BYOK | 文本/图片/音频支持；**视频明确 400**（`tasks.ts:1405-1408`） | 浏览器自己的 Key |
| 幂等键 | 后端支持，**画布从不传** | 不支持 |

---

## 4. 已有功能清单

| 能力 | 云端 | 本地直连 | 结论 |
| --- | --- | --- | --- |
| 文本对话（流式） | ✅ 已实现（chat completions，纯文本） | ✅ 已实现（Responses API，支持 tools/图片输入） | 云端部分实现，能力不对等 |
| 图片生成 | ✅ 已实现 | ✅ 已实现 | 完整 |
| 图片编辑（参考图/蒙版） | ✅ 已实现（multipart） | ✅ 已实现 | 完整 |
| 语音合成 | ✅ 已实现 | ✅ 已实现 | 完整 |
| 向量 embeddings | ✅ 已实现（后端） | ❌ 未接画布 | 存在但未使用 |
| 视频创建 | ✅ 已实现 | ✅ 已实现 | 云端参数/参考图受限 |
| 视频查询/续查 | ✅ 已实现（服务端 worker + 任务 API） | ✅ 已实现（浏览器轮询） | 完整度较高 |
| 视频取回产物 | ✅ 已实现（媒体存储 + 签名 URL） | ✅ 已实现（content 端点/URL） | 完整 |
| 视频取消 | ✅ 后端 API 已实现 | ❌ 未实现 | 画布未调用取消 API，见 5.1 |
| 渠道管理 | ✅ 后端 API + 管理页 | ✅ 本地配置渠道 | 完整 |
| 模型管理 | ✅ 后端 API + 管理页 | ✅ 本地模型列表 | 完整 |
| 渠道-模型绑定 | ✅ `channel_models` + 管理页 | ✅ 渠道内模型列表 | 完整 |
| 密钥加密 | ✅ AES-256-GCM + 版本 + hint | ⚠️ 仅内存，不落盘 | 云端完整 |
| 多 OpenAI 兼容渠道 | ✅ 渠道表 + 优先级/权重/健康/故障切换 | ✅ 多本地渠道 | 完整 |
| 请求级幂等 | ✅ 后端支持（chat/generate/video） | ❌ 不支持 | 前端未使用 |
| 任务补偿 / Review | ✅ 后端完整 | — | 运营 UI 未接 |
| 能力验证 / 错误规则 | ✅ 后端 API | — | 前端未接 |

---

## 5. 视频能力逐项审查

> 说明：`openai` 与 `newapi` 共用 `OpenAiAdapter`（`providers/index.ts:7-14`），因此**源码能力相同**；差异只在中转层是否真的代理视频、以及错误/账单语义。下表状态均为「源码层面」，真实上游一律 `未验证`。

| # | 能力 | OpenAI 官方 | New-API 中转 | 源码证据 / 说明 |
| --- | --- | --- | --- | --- |
| 1 | 视频创建 | **已实现 / 未验证** | **已实现 / 未验证** | 后端 `openai.ts:137-151`：`POST {root}/videos`，JSON；本地 `video.ts:251-281`：multipart。请求体格式不一致，需真实取证 |
| 2 | 任务查询 | **已实现 / 未验证** | **已实现 / 未验证** | `openai.ts:153-159`：`GET /videos/{id}`；状态词表 `upstream-outcome.ts:531-541` |
| 3 | 取消 | **已实现 / 未验证** | **已实现 / 未验证** | `openai.ts:169-175`：`DELETE /videos/{id}`；真正语义（405/404/409）由 `classifyCancelHttp` 全局推断，无 Provider 规则 |
| 4 | 结果获取 | **已实现 / 未验证** | **已实现 / 未验证** | `openai.ts:161-167`：`GET /videos/{id}/content`；worker `tasks.ts:1041` 落媒体存储 |
| 5 | 上游任务 ID 保存 | **已实现** | **已实现** | `tasks.provider_task_id`，`confirmTaskCreated`（`tasks.ts:219-242`） |
| 6 | 请求 ID 保存 | **已实现** | **已实现** | `channel-fetch.ts:113-120` 捕获 `x-request-id` / `x-oneapi-request-id`；写入 `tasks.provider_request_id` |
| 7 | 费用字段解析 | **部分实现 / 未验证** | **部分实现 / 未验证** | `parseChargeSignal` 只认离火内部字段（`cost_cents`/`currency`/`unit`/`final`），**适配器没有厂商字段映射钩子**；上游若返回 `usage.cost` 等字段会落 `charge_unknown` |
| 8 | 币种、单位、最终费用 | **部分实现 / 未验证** | **部分实现 / 未验证** | 5.3J 修正后零费用必须有「已验证费用合同 + CNY + 明确单位 + `final:true`」；当前无任何渠道合同记录，真实场景必然 `charge_unknown` |
| 9 | 失败 / 取消 / 部分收费 / 未知收费 | **部分实现 / 未验证** | **部分实现 / 未验证** | 任务失败/取消有状态机；取消五态 + 费用四态已实现（`upstream-outcome.ts`）；「部分收费」要求上游显式 `partial:true` + 金额，真实 Provider 基本不会返回 |
| 10 | 幂等与重复请求保护 | **部分实现 / 未验证** | **部分实现 / 未验证** | 后端有 `request_idempotency`（5.3I），视频创建支持 `Idempotency-Key`；但**画布不传**；Provider 侧 `Idempotency-Key` 只在 `videoIdempotentCreate=true` 时发送，未验证 |
| 11 | 账单对账 | **未实现** | **未实现** | 没有 Provider 账单/用量 API 客户端；只有 Review 统计与人工结算，无法按 `providerTaskId` 自动对账 |

### 5.1 关键代码事实

- 云端视频**只支持平台额度**：`tasks.ts:1405-1408` 对 `keySource=byok` 直接 400；前端也把 BYOK 视频模型过滤掉（`use-config-store.ts:374-375`）。
- 云端视频**不支持参考图**：`cloud-generation.ts:170-171` 明确抛错「云端视频暂不支持参考图」；后端 `createVideoTask` 也只传 JSON 参数（`executor.ts:827-848`），没有文件上传通道。
- 云端视频**参数被截断**：画布传 `videoSeconds` 等，但 `cloudCreateVideoTask` 只发 `duration`（`cloud-generation.ts:175-185`）；`createVideoTask` 用 `pickParams(model, modelInput, ["prompt"])`（`tasks.ts:1417`），最多再加模型声明的 `duration/resolution/aspect_ratio/seed/fps`，画布的 `size`、`vquality`、`generateAudio`、`watermark`、`videoMode` 全部丢失。
- 云端视频**取消无 UI**：后端 `POST /api/tasks/:id/cancel` 存在（`tasks.ts:1616`），前端 `cancelTask` 已封装（`lihuo-server.ts:1122`），但画布没有任何调用；本地直连也没有 DELETE 上游。
- 云端视频**幂等键未使用**：`createVideoGenerationTask` 的 options 没有 `idempotencyKey`（`project.tsx:341`），`cloudCreateVideoTask` 的 `idempotencyKey` 永远为空；图片/音频同理。后端 5.3I 的幂等能力目前只有 API 层，画布没有接入。
- 云端文本**不支持图片输入**：`cloudAsk` 检测到 `image_url` 直接抛错（`cloud-generation.ts:224-226`）；后端 `chat.ts:57-63` 只接受字符串 content。画布 `buildNodeResponseMessages` 会把参考图拼成 `image_url`（`canvas-node-generation.ts:159-169`），所以「带图片引用的文本节点」在云端必然失败。
- 本地文本用 **Responses API**（`image.ts:495`），云端文本用 **Chat Completions**（`openai.ts:79`）。两者不是同一套 API 形状；中转站可能只支持其中一个。

---

## 6. 配置与数据库实际状态

> 必须区分四层，不能混为一谈。

| 项目 | ① 源码已支持 | ② 当前数据库已配置 | ③ 环境变量已配置 | ④ 真实上游已验证 |
| --- | --- | --- | --- | --- |
| OpenAI 官方渠道 | ✅ `providerType=openai` | ❌ `channels=0` | ❌ 无 `.env` | ❌ 0 次请求 |
| New-API 渠道 | ✅ `providerType=newapi` | ❌ `channels=0` | ❌ | ❌ |
| 渠道密钥加密 | ✅ `LIHUO_CHANNEL_KEY_SECRET` + AES-GCM | — | ❌ 未设置 | — |
| 逻辑模型 | ✅ `models` 表 + 管理 API | ❌ `models=0` | — | ❌ |
| 渠道-模型绑定 | ✅ `channel_models` | ❌ 0 | — | ❌ |
| 模型价格 | ✅ `generation_prices` | ❌ `prices=0` | — | ❌ |
| 能力验证 | ✅ `provider_capability_verifications` | ❌ 0 | — | ❌ |
| 错误规则 | ✅ `provider_error_rules` | ❌ 0 | — | ❌ |
| legacy 单网关 | ✅ `NEW_API_BASE_URL/KEY` | — | ❌ 未设置 | ❌ |
| 前端本地渠道 | ✅ 默认 `api.openai.com` | ⚠️ 浏览器内存，默认空 Key | — | ❌ |
| Redis / 多实例 | ✅ 部分（BYOK 配额） | ❌ 未配置 | ❌ | ❌ |
| 备份 / PITR | ❌ 无脚本 | ❌ | ❌ | ❌ |

补充：

- 当前后端实测：`channels=0`、`models=0`、`generation_prices=0`、`provider_capability_verifications=0`、`provider_error_rules=0`、`usage_records(status=review)=0`。
- 因此**云端画布的模型选择器现在必然是空的**（`/api/models` 返回空数组），即使后端代码完整，也没有可售模型。
- 本地模式默认渠道 Base URL 是 `https://api.openai.com`，但 API Key 为空；本地模式要可用，需要用户自己在「配置 → 渠道」填 Key（本次不要求）。
- 后端最近一次全量回归为 **2287 通过 / 0 失败**（来自 5.3J 修正报告，本次未重跑）；这些测试全部是 Mock/双驱动数据库测试，**不构成任何真实 OpenAI 验证**。

---

## 7. 可以直接复用的代码和模块

### 7.1 后端

| 模块 | 复用点 |
| --- | --- |
| `src/core/channel/providers/openai.ts` | OpenAI / New-API 的 chat、image、audio、video 请求构造；`apiRoot`、`Idempotency-Key` 逻辑 |
| `src/core/channel/executor.ts` | 统一选路、重试、超时、记账、video 四个 op |
| `src/core/channel/router.ts` | 多渠道路由、优先级/权重、健康过滤、能力匹配 |
| `src/modules/channels.ts` | 渠道 CRUD、密钥轮换、绑定、健康检查、测试 |
| `src/modules/models.ts` + `core/registry.ts` | 模型注册、价格、可用性、参数白名单 |
| `src/modules/generate.ts` | 图片/音频/embedding 同步代理、平台/BYOK 分支、计费 |
| `src/modules/chat.ts` | 文本对话、流式、平台/BYOK |
| `src/modules/tasks.ts` | 视频任务创建、幂等、租约、轮询、取消、补偿 |
| `src/core/upstream-outcome.ts` | 创建/取消/费用判定矩阵（5.3J 修正后） |
| `src/modules/billing.ts` + `task-compensation.ts` | 预扣/结算/退款/Review/补偿 |
| `src/core/worker-lease.ts` | 多实例 Worker 租约（DB 级） |

### 7.2 前端

| 模块 | 复用点 |
| --- | --- |
| `web/src/services/api/lihuo-server.ts` | 云端 API 客户端、Cookie/CSRF、生成计费头解析 |
| `web/src/services/api/cloud-generation.ts` | 云端文本/图片/音频/视频分支 |
| `web/src/services/api/video.ts` | 本地直连视频创建/轮询/取消（取消仅本地） |
| `web/src/services/api/image.ts` | 本地文本（Responses）、图片生成/编辑 |
| `web/src/services/api/audio.ts` | 本地语音 |
| `web/src/stores/use-config-store.ts` | 渠道/模型/模式、云端模型编码、就绪判定 |
| `web/src/lib/cloud-channel.ts` | `lihuo-cloud::` / `byok:` 编码与计费来源 |
| `web/src/lib/canvas/canvas-generation-helpers.ts` | 按能力解析模型与参数 |
| `web/src/pages/canvas/project.tsx` | 画布生成编排、视频任务续查、节点结果回写 |
| `web/src/pages/admin/channels.tsx` | 渠道管理 UI（已接路由） |

---

## 8. 真正缺少的功能与资源

### 8.1 代码缺口（可在无新 Key 的情况下先做）

| # | 缺口 | 影响 | 建议 |
| --- | --- | --- | --- |
| C1 | 画布不传 `Idempotency-Key` | 重复点击/超时重试可能重复扣费、重复创建 | 每次节点生成生成稳定 key，重试复用；图片/音频/视频统一 |
| C2 | 云端视频参数被截断 | 画布设置的分辨率/比例/音频/水印/模式不生效 | 扩展 `cloudCreateVideoTask` 与后端 `pickParams` 映射 |
| C3 | 云端视频不支持参考图 | 图生视频/首尾帧在云端不可用 | 后端增加参考图上传/媒体 key 入参，适配器改 multipart 或 URL |
| C4 | 画布没有调用取消 API 的入口（停止只 abort 本地请求） | 用户无法停止云端视频任务 | 画布调用 `cancelTask`，并处理 canceled 状态 |
| C5 | 本地直连视频不取消上游 | 停止轮询后上游仍可能继续计费 | 在 `video.ts` 增加 DELETE，或在 UI 明示「仅停止本地轮询」 |
| C6 | 费用字段无厂商映射 | 真实上游即使返回费用也落 `charge_unknown` | 增加 `normalizeVideoPoll/Cancel` 或渠道级字段映射 |
| C7 | 取消语义无 Provider 规则 | 404/405/409 可能误判 | 复用/扩展 `provider_error_rules` 到取消路径 |
| C8 | 云端文本不支持图片输入 | 带图文本节点在云端失败 | `chat.ts` 支持 content 数组 + 适配器多模态 |
| C9 | Review 页面未接路由/菜单 | 运营只能走 API | 在 `router.tsx` / `admin-layout.tsx` 接入 |
| C10 | 能力验证/错误规则/补偿 API 无 UI | 5.3K 取证结果无法在后台查看 | 增加管理页或渠道详情 Tab |
| C11 | 前端不使用 `/api/idempotency/:key` | 超时后无法查询原请求 | 生成失败提示中提供查询入口 |

### 8.2 数据/配置缺口（必须由用户或运维提供）

- 真实渠道（OpenAI 官方 / New-API）的 Base URL、API Key、模型名；
- 逻辑模型注册 + 按次价格；
- 渠道绑定（`supportsVideo=true`）；
- `LIHUO_CHANNEL_KEY_SECRET`（生产/隔离环境）；
- 账单/用量查看权限；
- 最小付费测试授权。

### 8.3 验证缺口（5.3K 的范围）

- OpenAI 官方视频端点、请求体、取消、费用、幂等全部未实测；
- New-API 是否代理视频、错误体、请求 ID、账单全部未实测；
- 所有「支持」结论都只是源码推断。

---

## 9. 与 Phase 5.3K 前置审计的差异

| 项目 | `phase-5-3k-prerequisite-audit.md` | 本次审查 |
| --- | --- | --- |
| 关注点 | 渠道资源、凭证、费用合同、Review/基础设施准备 | 前端画布 → 后端 Provider 的真实调用链与能力边界 |
| 渠道/模型数据 | `channels=0`、`models=0`、`prices=0` | 一致，确认无变化 |
| 5.3K 状态 | BLOCKED（无渠道/凭证/授权） | 一致；本次不改变该结论 |
| OpenAI 接入是否存在 | 主要从后端渠道角度描述 | **补充**：前端本地直连也有一套完整 OpenAI 兼容接入；云端/本地双路径 |
| 视频能力 | 指出无费用映射、取消语义硬编码 | **补充**：云端参数截断、参考图不支持、画布无取消入口、幂等键未使用、BYOK 视频明确不支持 |
| 文本能力 | 未展开 | **补充**：云端 chat completions 纯文本；本地 Responses API 支持图片/工具；两者不对等 |
| Review | 指出详情缺 compensations、runbook 过期 | **补充**：Review 页面未接路由/菜单；能力验证与错误规则 API 也无前端 |
| 旧 `server/` | 未提及 | **补充**：仓库内旧后端不在当前调用链，`docker-compose.stack.yml` 使用 `../lihuo后端` |
| 真实验证 | 0 次请求 | 一致；本次仍未发送任何真实请求 |

---

## 10. 下一阶段最小改造方案

> 原则：先做不依赖新 Key 的代码修复；真实渠道验证仍归 5.3K，且 5.3K 当前仍 BLOCKED。

### P0（不需要新 Key，先做）

1. **画布幂等**：为每次节点生成生成稳定 `Idempotency-Key`（节点 ID + 生成批次），在重试/续查时复用；覆盖图片、音频、视频、文本。
   - 文件：`web/src/pages/canvas/project.tsx`、`web/src/services/api/cloud-generation.ts`、`lihuo-server.ts`。
2. **云端视频参数对齐**：把 `size / aspect_ratio / resolution / duration / generate_audio / watermark / mode` 映射到后端允许的字段；后端 `pickParams` 已支持模型声明参数，只需前端传全 + 适配器映射。
   - 文件：`cloud-generation.ts`、`tasks.ts`、`openai.ts`。
3. **画布取消入口**：云端视频节点提供「取消」按钮，调用 `cancelTask`；处理 `canceled` 状态。
   - 文件：`project.tsx`、`canvas-node-*`、`lihuo-server.ts`。
4. **Review / 能力验证 / 补偿 UI 接线**：路由 + 菜单 + 渠道详情 Tab；至少让 5.3K 的证据可录入、可查看。
   - 文件：`router.tsx`、`admin-layout.tsx`、`pages/admin/usage-reviews.tsx`、`pages/admin/channels.tsx`。

### P1（需要 5.3K 取证结果）

5. **费用字段映射**：为 `openai` / `newapi` 增加视频响应归一化钩子，把厂商字段映射到 `cost_cents` / `currency` / `unit` / `final`；补映射测试。
6. **取消语义规则**：把 `provider_error_rules` 扩展到取消路径，或新增 `cancel_semantics` 配置；按渠道登记 404/405/409 的真实含义。
7. **参考图视频**：后端支持参考图上传/媒体 key，适配器改 multipart 或 URL 入参；这是较大改动，建议在参数对齐后单独做。

### P2（可选）

8. **云端文本多模态**：`chat.ts` 支持 content 数组，适配器支持 image_url；影响 agent/画布带图文本。
9. **账单对账**：接入 OpenAI 组织用量/费用或 New-API 日志导出，按 `providerTaskId` 对账；需要用户提供账单权限。

---

## 11. 最终回答

### 11.1 是否需要重新接入 OpenAI？

**不需要。** 现有代码已经包含：

- OpenAI 兼容协议适配器（chat / image / audio / video）；
- 渠道管理、模型管理、绑定、密钥加密、优先级/权重/故障切换；
- 云端计费、任务、幂等、补偿、Review；
- 前端本地直连与云端两套调用路径。

这是一套「已接入但未配置、视频部分未对齐」的状态，不是「没有接入」。

### 11.2 现有 OpenAI 接口能否直接复用？

**能，但要区分场景：**

- 后端 `openai` / `newapi` 渠道：文本、图片、音频可直接复用；视频适配器已存在，但云端参数/参考图/取消入口/费用映射需要补齐或验证。
- 前端本地直连：文本（Responses API）、图片、音频、视频（multipart）都可直接复用；但 Key 在浏览器内存，且视频不取消上游。
- 当前数据库没有任何渠道/模型/价格，所以**云端运行时还不可用**；这是配置问题，不是代码重写问题。

### 11.3 是否只需要补充视频能力？

**不是。** 视频是最大缺口，但还包括：

1. 云端文本不支持图片输入（画布带图文本会失败）；
2. 云端视频参数被截断、参考图不支持、画布无取消入口；
3. 画布完全不使用幂等键（重复点击风险）；
4. 渠道/模型/价格数据为空，云端没有可售模型；
5. Review、能力验证、错误规则、补偿记录没有前端入口；
6. 费用字段没有厂商映射，真实费用大概率落 Review；
7. 真实 OpenAI/New-API 语义未验证。

如果只做视频，云端仍然会卡在「没有渠道数据」和「文本带图失败」上。

### 11.4 New-API 是否可以复用现有 Provider？

**可以。** `providerType=newapi` 与 `openai` 共用 `OpenAiAdapter`，只需 Base URL + Key + 模型绑定。但必须确认：

- 中转是否真的代理 `/v1/videos`（创建/查询/取消/内容）；
- 是否使用标准 `Authorization: Bearer`（当前 `newapi` 不支持自定义鉴权头，`custom` 又不开放视频）；
- 是否返回 `x-oneapi-request-id`；
- 是否提供账单/日志导出；
- 错误体是否会被中转层包装（影响「未受理」判定）。

### 11.5 用户真正还需要提供什么？

**本次审查不需要任何新 Key、购买或配置。** 将来真正启用云端生成时，才需要：

1. 1 个可用的 OpenAI 兼容 Base URL（OpenAI 官方或 New-API）；
2. 专用 API Key（限额、非生产主 Key）；
3. 真实模型名；
4. 逻辑模型 + 单次价格；
5. 账单/用量查看权限（对账用）；
6. 最小付费测试授权（如果要验证视频费用语义）。

如果只用本地直连，用户现有的 OpenAI Key 即可，不需要后端渠道配置；但本地模式仅适合开发/个人使用，且 Key 在浏览器内存。

### 11.6 哪些事情可以由 Codex 直接完成？

**不需要用户提供秘密即可做：**

- 画布幂等键（C1）；
- 云端视频参数对齐（C2）；
- 画布取消入口（C4）；
- Review / 能力验证 / 补偿 UI 接线（C9/C10）；
- 前端 idempotency 查询入口（C11）；
- 费用映射骨架 + 单测（C6，先用 mock/固定样本）；
- 文档、验收脚本、类型检查。

**需要用户提供数据/授权才能做：**

- 真实渠道接入与模型/价格配置；
- 真实 OpenAI/New-API 请求验证（5.3K）；
- 费用字段/账单口径确认；
- 生产环境密钥与部署。

---

## 12. 未确认项与风险

| # | 未确认项 | 说明 |
| --- | --- | --- |
| 1 | OpenAI 官方视频端点/请求体/取消/费用/幂等 | 本次未联网取证（官方文档被 Cloudflare 拦截）；适配器只是假设 `/v1/videos` + JSON + DELETE |
| 2 | New-API 是否代理视频 | 取决于中转站；源码无法判断 |
| 3 | 云端 `duration` 字段是否被 OpenAI 接受 | 直连用 `seconds`，云端用 `duration`，两者不一致，需实测 |
| 4 | 云端视频参考图实现方式 | 当前完全未实现；需要后端上传/媒体 key 设计 |
| 5 | 费用字段 | 真实 Provider 很可能不返回 `cost_cents/currency/unit/final`，会全部落 Review |
| 6 | 本地直连取消 | 未调用上游 DELETE，停止轮询不等于停止计费 |
| 7 | 默认模型名 | `gpt-image-2` / `grok-imagine-video` / `gpt-5.5` / `gpt-4o-mini-tts` 只是示例默认值，未验证 |
| 8 | 旧 `server/` | 不在当前调用链，但仍在仓库内，可能造成误读 |

---

## 13. 证据索引

| 主题 | 文件 / 行 |
| --- | --- |
| 前端模式与默认配置 | `web/src/stores/use-config-store.ts:32,102,107-154` |
| 凭据不落盘 | `web/src/stores/use-config-store.ts:164-210,536,546` |
| 云端模型编码 | `web/src/lib/cloud-channel.ts:9-64` |
| 云端生成分支 | `web/src/services/api/cloud-generation.ts:19-20,91-257` |
| 云端视频限制 | `cloud-generation.ts:164-190`（参考图报错、只传 duration） |
| 云端文本限制 | `cloud-generation.ts:216-257`（图片输入报错） |
| 本地视频 | `web/src/services/api/video.ts:96-163,245-304` |
| 本地文本 Responses | `web/src/services/api/image.ts:495` |
| 画布视频编排 | `web/src/pages/canvas/project.tsx:340-410` |
| 画布文本消息 | `web/src/components/canvas/canvas-node-generation.ts:159-169` |
| 画布配置解析 | `web/src/lib/canvas/canvas-generation-helpers.ts:107-133` |
| 云端任务 API | `web/src/services/api/lihuo-server.ts:1107-1124` |
| 管理端渠道 UI | `web/src/pages/admin/channels.tsx`、`web/src/router.tsx:66` |
| Review 页面未接路由 | `web/src/pages/admin/usage-reviews.tsx` 存在；`router.tsx` 无该路由；`admin-layout.tsx:31-40` 无菜单 |
| 后端同步端点 | `src/modules/generate.ts:34-39,93-326` |
| 后端文本 | `src/modules/chat.ts:30,57-63,345` |
| 后端视频路由 | `src/modules/tasks.ts:1398-1420`（BYOK 拒绝）、`1616`（取消） |
| 视频执行器 | `src/core/channel/executor.ts:827-910` |
| OpenAI 适配器 | `src/core/channel/providers/openai.ts:64-175` |
| 渠道路由 | `src/core/channel/router.ts:86-89` |
| 模型可用性 | `src/modules/models.ts:33-39` |
| 渠道密钥 | `src/core/channel/secret-box.ts:18-66` |
| 任务 ID 保存 | `src/modules/tasks.ts:219-242` |
| 费用判定 | `src/core/upstream-outcome.ts:340-620` |
| 多实例编排 | `docker-compose.stack.yml:16-39` |

---

## 14. Git 状态

| 项目 | 值 |
| --- | --- |
| 后端分支 / HEAD | `feature/p1-unified-channels` / `6514e1bc9785968fd4797c6815b05f9b44f4ff27` |
| 后端工作区 | 122 条目（修改 53 / 删除 1 / 新增 68）；本次仅新增本报告 |
| 前端分支 / HEAD | `main` / `27b67bd09a8aead582868e139c585b7ba4b03b0e` |
| 前端工作区 | 304 条状态条目（修改 98 / 未跟踪条目 206；实际未跟踪文件 317），**零修改** |
| 提交 / 推送 / 部署 / 迁移 | 均未执行 |

> 本报告只做审查，不构成 5.3K 完成，也不改变 5.3K / 5.4 的 BLOCKED 状态。
