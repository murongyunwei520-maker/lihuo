# P1-1 统一模型渠道管理中心 · 设计与迁移方案

状态：实施中（分支 `feature/p1-channel-management`，基线 `feature/p1-channel-management` ← `security/p0-hardening@f14de16`）
范围：只在 P0 加固成果之上增量改造，不重写 Gateway、不改前端模型调用协议、不删除 New-API。

---

## 1. 现状审计

### 1.1 调用链

```
前端 /api/chat, /api/chat/stream, /api/generate/:endpoint, /api/tasks
   → modules/chat.ts | generate.ts | tasks.ts
   → core/gateway.ts（唯一出口）
   → NEW_API_BASE_URL + Authorization: Bearer NEW_API_KEY
```

- `core/gateway.ts` 只有一个上游：`env.gateway.baseUrl` / `env.gateway.apiKey` / `env.gateway.timeoutMs`。
  所有路径硬编码为 OpenAI 形状（`/v1/chat/completions`、`/v1/images/generations`、`/v1/videos`、`/v1/audio/speech`、`/v1/embeddings`）。
- 鉴权只有 `Bearer`；请求 ID 只认 `x-oneapi-request-id` / `x-request-id`。
- `LIHUO_MOCK_GATEWAY=1` 时整条链路走进程内假数据，没有任何渠道概念。

### 1.2 数据模型（P0 结束时）

| 表 | 作用 | 与渠道相关的缺口 |
| --- | --- | --- |
| `models` | 逻辑模型注册表：`model_id`、`display_name`、`provider`、`capability`、`supported_parameters`、`default_parameters`、`streaming`、`enabled` | 没有上游真实模型名、没有上下文/工具/视觉等能力位、没有渠道关联 |
| `model_prices` | 文本模型售价（分/1K tokens） | 只有售价，没有上游成本 |
| `generation_prices` | 按次售价（分/次） | 同上 |
| `usage_records` | 消费流水（预扣/结算/退款） | 无 `channel_id`、无上游成本、无路由原因 |
| `tasks` | 视频异步任务 | 只存 `provider_task_id`，不存渠道，轮询只能回到全局网关 |
| `audit_logs` | 审计 | 渠道操作尚不存在 |

### 1.3 管理面

- `modules/models.ts` 提供模型 CRUD 与定价；`/api/admin/models` 里 `available` 只是「mock 或已配平台 Key」，**不是真实探测**。
- 没有渠道、没有健康检查、没有成本、没有路由可观测性。
- `admin.ts` 内的 `audit()` 是私有函数，渠道模块无法复用（本次抽成公共能力）。

### 1.4 前端契约（必须保持不变）

- `GET /api/models` → `RegistryModel[]`：前端 `lihuo-server.ts` 已声明 `contextLength`、`maxOutputTokens`、`streaming`、`toolCalling`、`vision`，但后端从未返回，属于**已存在的契约缺口**（本次顺手补齐，只增字段不改语义）。
- 调用协议：`POST /api/chat`、`POST /api/chat/stream`（SSE 帧 `{delta}` / `{done}` / `[DONE]`）、`POST /api/generate/:endpoint`、`POST /api/generate/video-generations` + `GET /api/tasks/:id`。
- 前端模型选择器读取 `/api/models` 的 `capability` / `enabled` / 价格；不改字段名、不改路径。

### 1.5 迁移风险

1. 现有模型没有渠道绑定，若新路由器强制要求渠道，会造成线上调用中断 → **必须保留 legacy 直连回退**。
2. 视频任务创建后由 worker 轮询，若轮询换了渠道会 404 → **任务必须持久化 channel_id + provider_model**。
3. `LIHUO_MOCK_GATEWAY=1` 的本地验收链路必须继续可用 → 提供 `mock` Provider（仅非生产）。
4. 旧 `NEW_API_KEY` 不能删、不能明文入日志 → 启动时加密迁移为默认渠道，环境变量保留。

---

## 2. 目标架构

```
                    ┌──────────────────────────────────────────┐
 业务模块            │ core/channel/executor.ts                 │
 chat / generate /  │  选路 → 适配器构造请求 → 安全建连 → 归一化 │
 tasks              │  → 失败分类 → 故障切换（按操作策略）      │
                    └───────┬───────────────────────┬──────────┘
                            │                       │
                 core/channel/router.ts      core/channel/providers/*
                 优先级/权重/健康/并发/能力      openai | anthropic | gemini
                            │                  newapi | mock
                    ┌───────┴────────┐
                    │ channels       │  ← AES-256-GCM 加密密钥
                    │ channel_models │  ← 逻辑模型 ↔ 上游模型名 + 成本
                    └────────────────┘
                            │
              route_decisions / channel_model_usage_daily / channel_health_checks
```

关键原则：

- **渠道 ≠ 模型**：`channels` 是上游连接；`models` 是卖什么；`channel_models` 是「哪个渠道能提供哪个模型、上游叫什么、成本多少」。
- **能力以绑定为准**：对外暴露的 `streaming/vision/toolCalling/video` 由「启用且健康的绑定」取并集；没有绑定的老模型才回退到 `models` 上的声明值。
- **故障切换按操作分级**：见 §6。
- **Gateway 不动**：`core/gateway.ts` 原样保留，作为「无渠道绑定时」的 legacy 通道。

---

## 3. 数据库设计

新增表（`src/db.ts` 内建，幂等；同时提供 `scripts/migrations/001_p1_channels.sql` 便于外部审阅/迁移）：

### 3.1 `channels`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | TEXT PK | `ch_` + 12 字节随机 |
| `name` | TEXT | 展示名 |
| `provider_type` | TEXT | `openai` / `anthropic` / `gemini` / `newapi` / `custom` / `mock` |
| `base_url` | TEXT | 不带结尾斜杠；写入前做 SSRF 校验 |
| `api_key_cipher` | TEXT NULL | `v1.<iv>.<tag>.<ciphertext>`，AAD 绑定渠道 ID 与密钥版本 |
| `api_key_hint` | TEXT | 末 4 位，仅用于展示 |
| `api_key_version` | INTEGER | 每次换钥 +1，旧密文立即失效 |
| `api_key_updated_at` | INTEGER | |
| `status` | TEXT | `enabled` / `disabled` |
| `priority` | INTEGER | 越大越优先，默认 100 |
| `weight` | INTEGER | 同优先级内加权，0 表示「仅兜底」 |
| `max_concurrency` | INTEGER | 单渠道并发上限 |
| `timeout_ms` | INTEGER | 请求总超时 |
| `connect_timeout_ms` | INTEGER | 建连超时 |
| `extra_headers` | TEXT JSON | 自定义头（禁止覆盖 Authorization/Host） |
| `provider_options` | TEXT JSON | 适配器私有参数（如 mock 行为、API 版本） |
| `health_status` | TEXT | `unknown` / `healthy` / `degraded` / `unhealthy` |
| `consecutive_failures` | INTEGER | 连续失败计数，成功后清零 |
| `last_health_check_at` | INTEGER | |
| `last_error` | TEXT | 脱敏后的最近错误 |
| `source` | TEXT | `manual` / `migrated` |
| `created_at` / `updated_at` | INTEGER | |

### 3.2 `channel_models`

| 字段 | 说明 |
| --- | --- |
| `id` | 自增 PK |
| `channel_id` | → channels |
| `model_id` | → models（逻辑模型） |
| `provider_model` | 上游真实模型名 |
| `enabled` | 绑定开关 |
| `context_length` / `max_output_tokens` | 以该渠道实际能力为准 |
| `supports_streaming` / `supports_vision` / `supports_tools` / `supports_video` | 能力位 |
| `upstream_in_micros_per_1k` / `upstream_out_micros_per_1k` | 上游成本（**微分**/1K tokens） |
| `upstream_call_micros` | 上游按次成本（微分/次） |
| `params_override` | JSON，渠道级参数覆盖 |
| `created_at` / `updated_at` | |
| UNIQUE | `(channel_id, provider_model)` |

> 成本单位用「微分」（1 分 = 1,000,000 微分），避免 0.3 分/千 token 这类价格取整后失真。
> 售价继续用 `model_prices` / `generation_prices`（整数分），**两者物理分离**。

### 3.3 `route_decisions`

`id, request_id, user_id, endpoint, model_id, channel_id, provider_model, attempt, reason, candidates(JSON), status, error_code, latency_ms, created_at`

- `reason`：`pinned` / `priority` / `weighted` / `failover` / `legacy_fallback`
- `candidates`：候选渠道与淘汰原因（`disabled` / `unhealthy` / `concurrency_full` / `capability_mismatch` / `priority_lower`），用于解释「为什么选它」。

### 3.4 `channel_model_usage_daily`

`channel_id, day, model_id, requests, success, failed, prompt_tokens, completion_tokens, upstream_cost_micros, sales_cents, latency_sum_ms, latency_samples`

- 渠道用量 = 按 `channel_id` 聚合；模型用量 = 按 `model_id` 聚合；毛利 = `sales_cents*1e6 - upstream_cost_micros`。

### 3.5 `channel_health_checks`

`id, channel_id, ok, status_code, latency_ms, error, checked_at`（保留最近 N 条，定期裁剪）

### 3.6 既有表增量列

- `models`：`context_length`、`max_output_tokens`、`supports_vision`、`supports_tools`、`supports_video`。
- `usage_records`：`channel_id`、`provider_model`、`upstream_cost_micros`、`route_reason`。
- `tasks`：`channel_id`、`provider_model`。

全部走 `PRAGMA table_info` + `ALTER TABLE ADD COLUMN`，与 P0 的轻量迁移方式一致。

---

## 4. Provider Adapter

```ts
interface ProviderAdapter {
  type: ProviderType;
  supports(op: Operation): boolean;
  buildChat(ctx, req, stream): UpstreamRequest;
  buildImage / buildAudio / buildEmbedding / buildVideo*;
  normalizeChat(res): NormalizedResponse;      // 统一成 OpenAI 形状
  normalizeStream(res): Response;              // 统一成 OpenAI SSE 帧
  buildHealthProbe(ctx): UpstreamRequest;      // 只做不计费的探活
  classify(status, body): { kind, retryable };
}
```

| Provider | 鉴权 | 请求 | 响应归一化 | 说明 |
| --- | --- | --- | --- | --- |
| `openai` | `Authorization: Bearer` | 原样 OpenAI | 原样 | 图片/语音/向量也走这里 |
| `newapi` | `Authorization: Bearer` | OpenAI 兼容 | 原样 | 识别 `x-oneapi-request-id`；保留 `NEW_API_*` 兼容 |
| `anthropic` | `x-api-key` + `anthropic-version` | `messages`，system 抽取，`max_tokens` 必填 | `content[].text` → `choices[0].message.content` | 流式把 `content_block_delta` 映射为 `choices[0].delta.content` |
| `gemini` | `x-goog-api-key` | `:generateContent` / `:streamGenerateContent?alt=sse` | `candidates[0].content.parts[].text` | 图片走 `inlineData` → `b64_json` |
| `custom` | 可配置头/前缀 | OpenAI 兼容 | 原样 | 给自建/中转留口子 |
| `mock` | 无 | 进程内 | 复用 P0 mock 数据 | **仅非生产**，用于路由/健康检查测试 |

不做的事：不把 Anthropic/Gemini 的专有参数强行塞进 OpenAI 字段。调用方只传逻辑参数（`temperature`/`maxTokens`/`stop`/`tools`…），
适配器负责翻译；`params_override` 与 `provider_options` 用于放厂商私有参数，路由层不解释它们。

---

## 5. 选路

输入：`modelId`、`capability`、`requiredFeatures`（streaming / vision / tools）、`operation`、可选 `pinnedChannelId`、`exclude`。

1. 取该模型所有 `channel_models`（`enabled=1`）并 join `channels`（`status='enabled'`）。
2. 能力过滤：绑定声明的 `supports_*` 必须覆盖本次所需；`capability` 必须匹配。
3. 健康过滤：`unhealthy` 直接淘汰；`degraded` 保留但排在健康渠道之后。
4. 并发过滤：渠道在途数 ≥ `max_concurrency` 时淘汰（记录 `concurrency_full`）。
5. 排序：`priority` 降序分组；同组内按 `weight` 加权随机（`weight=0` 仅当该组无其他候选时可用）。
6. 结果写入 `route_decisions`，包含每个候选被淘汰的原因。

**legacy 回退**：该模型没有任何绑定（或所有绑定都被禁用）时，走原 `gateway.ts`，`reason=legacy_fallback`。
这保证迁移期间既有模型调用不中断。

---

## 6. 故障切换策略（按操作分级）

| 操作 | 策略 | 可重试条件 |
| --- | --- | --- |
| `chat` / `embedding` | `safe` | 建连失败、超时、429、5xx；401/403 直接换渠道并标记鉴权异常 |
| `chat_stream` | `safe_before_first_byte` | 首个字节前可换渠道；一旦开始下发 SSE 不再重试 |
| `image` / `audio` | `connect_only` | 仅建连阶段失败（请求确定未送达）；超时/5xx 不重试 |
| `video_create` | `connect_only` | 同上；**上游可能已受理时绝不重投** |
| `video_poll` / `video_content` / `video_cancel` | `safe`（固定渠道） | GET/DELETE 幂等，但不换渠道（任务归属渠道） |

重试上限 `LIHUO_ROUTE_MAX_ATTEMPTS`（默认 2），且必须换渠道（同一渠道不重试）。
401/403/404（模型不存在）视为渠道级问题：记失败、更新健康状态，不再对该请求重试同渠道。

---

## 7. 健康检查

- 独立 worker（默认 15 分钟一轮，最小间隔 5 分钟/渠道），启动后延迟 30s 首轮，避免和冷启动争资源。
- 探活只用**不计费**接口：`GET {base}/models`（OpenAI/New-API/custom）、`GET /v1/models`（Anthropic）、`GET /v1beta/models`（Gemini）。
- 周期性探活负责「连通性 + 鉴权 + 响应时间 + 最近错误 + 连续失败」；**单个模型是否真的可用**由管理员点击「测试」并指定模型时用一次最小真实调用确认（响应里标注 `billable`），避免定时任务消耗额度。
- 单次超时 8s，结果写 `channel_health_checks` + 更新 `channels.health_status`：
  - 成功 → `healthy`，`consecutive_failures=0`
  - 鉴权失败（401/403）→ `unhealthy`，立即停止调度
  - 网络/5xx → `degraded`；连续 ≥ 阈值（默认 5）→ `unhealthy`
- 手动触发：`POST /api/admin/channels/:id/health-check`（同样受最小间隔限制，可用 `force` 覆盖）。
- 渠道「测试」与健康检查分开：测试可以用指定模型发一次最小请求，管理员显式点击才执行。

---

## 8. 密钥安全

- 算法：AES-256-GCM；主密钥 = `scrypt(LIHUO_CHANNEL_KEY_SECRET, "lihuo-channel-key-v1", 32)`。
- 密文格式：`v1.<base64url(iv)>.<base64url(tag)>.<base64url(ciphertext)>`。
- AAD：`channel:<id>:v<key_version>` —— 密文被复制到别的渠道/别的版本会解密失败。
- 返回：列表与详情只给 `apiKeyHint`（`••••ab12`）与 `hasApiKey`，**没有**任何读明文接口。
- 换钥：`PUT /api/admin/channels/:id/key` → `api_key_version+1` 并重新加密；旧密文被覆盖，旧密钥立即不可用。
- 日志：请求头在 `channel-fetch` 层统一脱敏；错误信息经 `sanitizeUpstreamMessage` 过滤 URL/Bearer/sk-/AK。
- 生产：`LIHUO_CHANNEL_KEY_SECRET` 必须 ≥32 位且非默认值，否则 `assertConfig` 拒绝启动。

---

## 9. SSRF 防护

- 写入时校验：协议必须 https（非生产可显式放行 http）、禁止 URL 内嵌凭据、解析 DNS 后拒绝私网/回环/链路本地/云元数据/ULA/NAT64；
  解析失败不阻塞保存（允许先配置后生效），真正的防线在运行时的每次请求。
- 生产默认拒绝私网目标；自建网关确需内网时显式 `LIHUO_CHANNEL_ALLOW_PRIVATE_HOSTS=true`（会写审计）。
- 运行时不使用全局 `fetch`：`channel-fetch` 先解析、逐 IP 校验、**用解析结果直接建连**（`hostname=IP` + `servername`），杜绝 DNS rebinding。
- 不跟随 3xx（避免把 Authorization 带到别的主机）；3xx 直接按上游错误处理。
- 响应体上限沿用 `MAX_UPSTREAM_BYTES`，超限断开。

---

## 10. 管理接口清单

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/channels` | 列表（脱敏、健康、今日用量） |
| POST | `/api/admin/channels` | 新建 |
| GET | `/api/admin/channels/:id` | 详情（含绑定模型） |
| PATCH | `/api/admin/channels/:id` | 改名称/URL/优先级/权重/并发/超时/状态/自定义头 |
| PUT | `/api/admin/channels/:id/key` | 换钥（只写不读） |
| DELETE | `/api/admin/channels/:id` | 删除（有绑定则拒绝，提示先解绑或禁用） |
| POST | `/api/admin/channels/:id/test` | 连通性 + 鉴权 + 指定模型最小请求 |
| POST | `/api/admin/channels/:id/health-check` | 立即探活 |
| GET | `/api/admin/channels/:id/usage?days=7` | 渠道用量与成本 |
| GET | `/api/admin/channels/:id/models` | 绑定列表 |
| POST | `/api/admin/channels/:id/models` | 新增绑定 |
| PATCH | `/api/admin/channel-models/:bindingId` | 改上游名/能力位/成本/开关 |
| DELETE | `/api/admin/channel-models/:bindingId` | 解绑 |
| GET | `/api/admin/channels/usage/overview?days=7` | 全渠道成本/毛利总览 |
| GET | `/api/admin/route-decisions?limit=` | 路由决策审计 |

全部 `requireAdmin`；写操作全部写 `audit_logs`（不含密钥）。

---

## 11. 前端

- 新增 `/admin/channels`（侧栏「渠道管理」，在「模型中心」之前）。
- 列表：名称、Provider、Base URL、状态、优先级/权重、并发、健康、最后检查、脱敏 Key、今日请求/成本。
- 操作：新建、编辑、启用/禁用、换钥、测试、探活、模型映射抽屉、用量抽屉、删除。
- 模型中心：展示每个模型的渠道数、有效能力位（只读计算值），并提示「由渠道决定」。
- 用户侧 `/api/models` 增加 `contextLength/maxOutputTokens/toolCalling/vision/supportsVideo/channels`，**只增不改**。

---

## 12. 测试计划

新增 `scripts/channel-test.mjs`（真实 HTTP，不 mock 后端）：

1. 渠道 CRUD / 普通用户越权 403 / 未登录 401
2. Key 加密：库里无明文、接口无明文、日志无明文；换钥后旧密文不可解密
3. 健康检查：mock 渠道 ok / auth_error / error500 的状态迁移
4. 多渠道路由：优先级、权重（固定 RNG 的纯函数单测 + 集成抽样）、健康过滤
5. 故障切换：A 失败 → B 成功，决策记录含 failover；视频创建不切换
6. 能力匹配：无 vision 绑定 → 400 `no_capable_channel`
7. 并发限制：maxConcurrency=1 + 延迟 mock，第二个请求落到备渠道
8. New-API 兼容：迁移出的默认渠道可用，`/api/chat` 协议不变
9. 计费：usage_records 的 `cost_cents` 与 `upstream_cost_micros` 分离且数值正确
10. 模型列表契约：`toolCalling/vision/contextLength` 有值，旧字段不变

回归：P0 的 smoke / security / redirect / s3 / provider-id / migration / csp 全部重跑。

---

## 13. 交付边界

本阶段**不做**：BYOK、Agent、渠道自动发现、跨进程分布式并发计数、成本对账报表导出。
`mock` 渠道仅非生产可用；生产创建会被拒绝。
