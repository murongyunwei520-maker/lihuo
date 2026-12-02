# P1-4 专项审计：BYOK 自定义模型与逻辑模型目录解耦

分支：`feature/p1-unified-channels`（基线 `ceb0302`）
状态：**只读审计完成，未修改任何源码、未迁移数据库、未部署**。等待确认后再实施。

---

## 0. 结论摘要

BYOK 依赖平台模型目录，不是某一处校验造成的，而是 `models` 表同时承担了四个角色：

1. **逻辑模型目录**：模型选择器展示什么；
2. **平台上架状态**：`enabled` 决定能不能卖；
3. **计费键**：`model_prices` / `generation_prices` 以 `model_id` 为主键；
4. **BYOK 能力来源**：能力、展示名、流式/视觉/工具位都从 `models` 读取。

于是形成四个硬依赖点，缺一不可：

| # | 位置 | 代码 | 作用 |
|---|---|---|---|
| ① | 前端目录 | `modules/byok.ts:170`、`modules/models.ts:49` | BYOK 编辑器只能从平台模型列表里选 |
| ② | 写入校验 | `modules/byok.ts:105-123` | `parseModels` 对每个 `modelId` 调 `getModel`，未注册直接 400 |
| ③ | 请求前置校验 | `modules/chat.ts:295/389`、`modules/generate.ts:114`、`modules/tasks.ts:278` | 先 `requireUsableModel`，再分流到 BYOK；未注册/未上架/能力不符全部拒绝 |
| ④ | 运行时解析 | `core/byok/model-map.ts:22-51` | `byokBindingFor` 再查 `models`，缺失返回 `null`，并借用其能力位；展示名在 `modelView` 同源读取 |

所以即使放开其中一处，另外三处仍会把自定义模型挡住。自定义模型目前只能走**本地渠道**：本地渠道的模型是浏览器里的自由数组 `{ name, capability, script }`，调用直接由浏览器带 Key 访问上游，不经过服务端目录。

目标不是“给 BYOK 开一个例外”，而是把**逻辑模型目录**从 `models` 里拆出用户作用域，让平台目录和用户目录并列；渠道只负责“怎么连”，绑定只负责“上游叫什么”，计费只由 `keySource` 决定。

---

## 1. 审计范围与基线

只读检查了以下链路：

- 数据表：`models`、`channel_models`、`channels`、`user_api_keys`、`user_key_models`、`model_prices`、`generation_prices`、`usage_records`、`route_decisions`。
- 后端：`core/registry.ts`、`core/channel/{types,router,executor,providers}`、`core/byok/{keys,model-map,executor,usage,providers}`、`modules/{models,channels,byok,chat,generate,tasks,billing}.ts`。
- 前端：`stores/use-config-store.ts`、`stores/use-auth-store.ts`、`services/api/{cloud-generation,byok,image}.ts`、`lib/cloud-channel.ts`、`components/layout/{byok-channels,channel-editor-drawer,app-config-modal}.tsx`。
- 未执行任何写操作、数据库迁移、测试数据写入。

---

## 2. 当前架构

### 2.1 表关系

```
models (平台逻辑模型)
  model_id PK
  display_name / capability / supported_parameters / enabled
  │
  ├── channel_models (平台渠道绑定)
  │     channel_id → channels.id
  │     model_id   → models.model_id   (应用层校验，无 FK)
  │     provider_model / supports_* / upstream cost
  │
  ├── model_prices / generation_prices
  │     model → models.model_id       (计费键)
  │
  └── user_key_models (BYOK 绑定)
        key_id → user_api_keys.id
        model_id → models.model_id     (应用层校验，无 FK)
        provider_model

channels (平台连接)
  provider_type / base_url / api_key_cipher / priority / weight / ...

user_api_keys (用户连接)
  user_id / provider_type / base_url / api_key_cipher / ...

user_key_models 不存 capability、provider、protocol、flags。
```

关键事实：

- `channel_models.model_id` 与 `user_key_models.model_id` 都没有数据库外键，只有应用层校验。
- `channel_models` 有 `supports_streaming/vision/tools/video`，但**没有 capability**；能力仍在 `models.capability`。
- `user_key_models` 只有 `model_id + provider_model + enabled`，没有能力、Provider、协议、参数白名单。
- `models.provider` 字段存在，但业务代码没有用它选路或选适配器；实际 Provider 来自 `channels.provider_type` / `user_api_keys.provider_type`。
- 平台售价（分）与渠道上游成本（微分）分开；BYOK 不写 `channel_model_usage_daily`。

### 2.2 当前调用链（文字版）

```
前端配置 → 模型选择器
  model 编码：lihuo-cloud::<id> / byok:<channelId>::<id>
  keySource 由编码推导
        │
        ▼
POST /api/chat | /api/chat/stream | /api/generate/:endpoint | /api/generate/video-generations
        │
        ├─ 解析 model / keySource / byokChannelId
        ├─ requireUsableModel(model, endpoint capability)   ← ③ models 必须存在且 enabled
        │
        ├─ PLATFORM
        │    ├─ 价格校验（token / 按次）
        │    ├─ reserve → selectChannel(model_id) → channel_models → channels
        │    ├─ executor → adapter(provider_type) → fetchUpstream
        │    └─ settle → usage_records + channel_model_usage_daily
        │
        └─ BYOK
             ├─ resolveUserKey(userId, byokChannelId)        ← 用户隔离
             ├─ decryptUserKey
             ├─ byokBindingFor(key, model)                    ← ④ 再查 models
             ├─ assertCapability(flags)
             ├─ adapter(key.provider_type) → fetchUpstream
             └─ recordByokUsage（cost=0）+ recordKeyCall + route_decisions
```

前端细节：

1. 登录后 `use-auth-store.syncCloudModels()` 并行拉 `/api/models` 与 `/api/me/channels`。
2. `use-config-store.syncCloudModels()` 生成 `cloudChannels`：平台渠道 + 每个 BYOK 渠道。
3. BYOK 渠道的模型来自 `channel.models`，能力取自平台目录；只保留 `enabled` 的 `text/image/audio`，视频与 embedding 被过滤（`use-config-store.ts:349-353`）。
4. 模型编码 `byok:<channelId>::<modelId>`；`resolveCloudTarget` 拆出 `model + keySource + byokChannelId`。
5. 请求只传渠道 ID，不传密钥。

### 2.3 计费隔离现状

| | PLATFORM | BYOK |
|---|---|---|
| 预扣/结算 | `reserve` → `settle` / `refund` | 不调用 |
| 平台额度 | 扣减 | **不扣** |
| `usage_records.cost_cents` | 实际售价 | `0` |
| `upstream_cost_micros` | 按渠道成本计算 | `0` |
| `channel_model_usage_daily` | 写入 | **不写** |
| 价格校验 | 必须已配价 | 不校验价格 |
| 渠道成本归属 | 平台渠道 | 用户自己的账单，不伪装成平台成本 |

这部分设计是正确的，本次审计不建议改动计费口径，只建议把“来源判定”从“模型是否存在”改成“请求声明的 keySource + 解析结果”。

---

## 3. 四个依赖点逐段拆解

### 3.1 目录依赖：BYOK 编辑器只能看到平台模型

`GET /api/me/channels/catalog` 返回：

```ts
providers: providerCatalog(),
models: listModels(false).map(...)   // 只有 models 表
```

前端 `byok-channels.tsx:418` 的模型下拉直接消费 `catalog.models`，没有任何“自定义模型”入口。因此用户在 BYOK 渠道里能选的模型集合 = 平台已上架模型集合。

### 3.2 写入依赖：`parseModels` 直接拒绝未注册模型

`modules/byok.ts:105-123`：

```ts
const modelId = asString(item.modelId, ...);
if (!getModel(modelId)) {
  throw new ApiError(400, "model_not_registered", `模型未注册：${modelId}`);
}
```

这意味着用户在 UI 里填任何未注册的名字，保存渠道时就会 400。即使绕过前端直接调 API，也一样。

### 3.3 请求前置校验：BYOK 也走 `requireUsableModel`

`/api/chat`：

```ts
const parsed = parseChat(req.body);
requireUsableModel(parsed.model, "text");   // ← 先校验，再判断 keySource
if (parsed.keySource === "byok") return byokChat(...);
```

`requireUsableModel` 做三件事（`core/registry.ts:138-147`）：

1. `models` 里必须有这一行；
2. `enabled` 必须为 1；
3. `models.capability` 必须等于端点要求的能力。

`/api/generate/:endpoint`（`generate.ts:114`）与 `/api/generate/video-generations`（`tasks.ts:278`）同样先调用它。

这条链路带来两个业务问题：

- 平台把某个模型下架（`enabled=0`），所有 BYOK 用户也不能再用自己的 Key 调用它；
- 自定义模型没有 `models` 行，连能力校验都无法通过。

### 3.4 运行时解析：BYOK 的能力位来自 `models`

`core/byok/model-map.ts:22-51`：

```ts
const mapping = resolveKeyModel(key.id, modelId);
if (!mapping) return null;
const model = getOne<ModelRow>(`SELECT ... FROM models WHERE model_id = ?`, modelId);
if (!model) return null;
return {
  ...mapping,
  context_length: model.context_length,
  supports_streaming: model.streaming,
  supports_vision: model.supports_vision,
  supports_tools: model.supports_tools,
  supports_video: model.supports_video,
};
```

也就是说，BYOK 的“这个模型能不能流式/看图/调工具”不是用户声明的，也不是渠道声明的，而是平台 `models` 声明的。用户自己的上游即使支持视觉，只要平台模型没标 `supports_vision`，BYOK 也会拒绝；反过来，平台标了视觉但用户的上游不支持，BYOK 会放行到上游再报错。

### 3.5 前端与旧 Key 补齐

- 前端 `byok-channels.tsx:80,418` 的能力标签来自 `catalog.models`；`modelView` 在模型缺失时返回 `capability: "unknown"`。
- 旧 Key 首次读取时，`migrateLegacyKeyModels` 会从**平台同 Provider 的 `channel_models`** 复制一份映射（`core/byok/keys.ts:325-361`）。这把 BYOK 的初始模型列表也绑到了平台渠道配置上：平台没配这个 Provider，旧 Key 就是空列表。

---

## 4. 为什么自定义模型只能走本地渠道

本地渠道的模型不是服务端实体，而是浏览器配置里的自由数组：

```ts
type ChannelModel = { name: string; capability: ModelCapability; script?: string };
```

- 名称任意，能力由用户在编辑器里用 Segmented 显式选择（`channel-editor-drawer.tsx:105`）；
- 模型列表可以通过上游 `/models` 拉取，也可以手动输入（`model-select-modal.tsx`）；
- 调用时 `resolveModelRequestConfig` 用渠道的 `baseUrl/apiKey/apiFormat` 直接请求上游（`use-config-store.ts:710-719`）；
- 服务端完全不参与，所以没有 `models` 校验、没有价格、没有渠道绑定。

服务端 BYOK 只有 `user_key_models(model_id, provider_model)` 两个业务字段，没有地方存“这个模型叫什么、是什么能力、走什么协议”。因此服务端无法表达一个平台未注册的模型，只能拒绝。

这也解释了为什么“把本地渠道的模型复制到 BYOK”不能简单做：本地模型可能平台未注册，复制过去必然在 `parseModels` 被拒；本地 Key 又从未落盘（`withoutCredentials`），复制只能得到空 Key。

---

## 5. 耦合分析

| 概念 | 当前存放 | 是否耦合 | 结论 |
|---|---|---|---|
| 逻辑模型标识 | `models.model_id` | 与价格键、渠道绑定键、BYOK 映射键、用量记录键共用 | **强耦合**；用户模型需要独立命名空间 |
| 展示名 | `models.display_name` | 与逻辑标识分离 | 可用；用户模型应允许独立展示名 |
| Provider | `channels.provider_type` / `user_api_keys.provider_type` | 不在模型上 | 设计正确；`models.provider` 是死字段 |
| 协议类型 | 由 `provider_type` 隐式决定 | 没有独立字段 | 当前 1:1；`custom` 仅 OpenAI 兼容；需在 UI 显式展示 |
| 上游模型 ID | `channel_models.provider_model` / `user_key_models.provider_model` | 与逻辑模型分离 | 设计正确，应保留 |
| 能力（text/image/...） | `models.capability` | 全局单值，BYOK 无声明 | **强耦合**；自定义模型必须能声明 |
| 能力位（streaming/vision/tools/video） | `models.supports_*` + `channel_models.supports_*` | 两处重复，BYOK 借 `models` | **重复且不可覆盖** |
| 上架状态 | `models.enabled` | 平台售卖概念，被 BYOK 复用 | **语义错误**；BYOK 不应继承 |
| 价格 | `model_prices` / `generation_prices` 以 `model_id` 为键 | 与逻辑模型 1:1 | 平台专用；用户模型不得进入 |
| 用户作用域 | 无 | 所有模型全局 | **缺失**；自定义模型会泄漏或冲突 |

### 5.1 名称与能力

服务端没有“按名称推断能力”，但本地渠道有：

```ts
const VIDEO_KEYWORDS = [...];
const AUDIO_KEYWORDS = [...];
const IMAGE_KEYWORDS = [...];
export function guessCapability(name: string): ModelCapability { ... }
```

`normalizeChannelModels` 在模型对象缺少 capability 时会回退到 `guessCapability(name)`（`use-config-store.ts:577`）。这违反“不得仅凭模型名称推断能力”的目标；本地渠道可以保留功能，但应把推断降级为“默认值 + 必须让用户确认”，服务端新增模型则**禁止**任何名称推断。

### 5.2 Provider 与协议

当前 `ProviderType` 同时承担两件事：

- 鉴权方式（Bearer / x-api-key / x-goog-api-key）；
- 报文格式（OpenAI / Anthropic / Gemini）。

因此“Provider”和“协议”目前是 1:1，不存在同 Provider 多协议的情况。`custom` 固定为 OpenAI 兼容；要用 Anthropic 协议就选 `anthropic` Provider 并填自定义 Base URL。

本次审计建议**不新增可漂移的 protocol 字段**，否则会出现“Provider=openai、protocol=anthropic”但鉴权头不匹配的组合。接口可以显式返回 `protocol`（由 `provider_type` 派生），自定义模型表单也展示“协议”，但存储仍以 `provider_type` 为唯一事实源。未来若真的出现同 Provider 多协议，再给连接加 `api_format`，而不是给模型加。

### 5.3 上架状态与计费

`models.enabled` 是“平台是否售卖”的状态，不是“这个逻辑模型是否存在”。BYOK 复用它是语义错误：

- 平台下架模型 → BYOK 用户也不能用自己的 Key；
- 平台模型未配价 → 不影响 BYOK，但仍要求 `enabled`，行为不一致；
- 平台删除模型 → `user_key_models` 变成孤儿，前端显示 `unknown`。

目标应明确：**BYOK 只要求逻辑模型存在且能力匹配，不要求平台已上架、已配价；平台路径继续要求 `enabled + price`。**

---

## 6. 问题清单

### P0（阻断目标架构）

| ID | 问题 | 证据 | 影响 |
|---|---|---|---|
| P0-1 | BYOK 在四个环节硬依赖 `models` | `byok.ts:117`、`model-map.ts:25`、`chat.ts:295`、`generate.ts:114` | 自定义模型无法进入 BYOK |
| P0-2 | BYOK 继承平台上架状态 | `requireUsableModel` 的 `enabled` 检查；目录 `listModels(false)` 也只返回已上架模型 | 平台下架/停售会误伤 BYOK，模型从编辑器中消失 |
| P0-3 | 没有用户作用域的逻辑模型实体 | `models` 全局唯一主键；`user_key_models` 只有两个业务字段 | 无法表达“用户自己的模型”，也无法声明能力/Provider |
| P0-4 | 能力校验实际依赖前置 `requireUsableModel` | `ChannelModelRecord` 没有 `capability` 字段；`byokBuffered` 只校验 flags | 移除前置校验后，BYOK 无法判断模型能力是否匹配端点 |

### P1（功能与一致性）

| ID | 问题 | 证据 | 影响 |
|---|---|---|---|
| P1-5 | `models.capability` 单值，无法表达多模态 | `models` 表 | 同一上游模型不能同时用于 text 与 image；用户模型无法声明 |
| P1-6 | BYOK 能力位来自 `models`，不能按用户/渠道覆盖 | `model-map.ts:39-44` | 用户上游支持视觉却被平台标记限制；反之放行后上游报错 |
| P1-7 | 旧 Key 自动从平台 `channel_models` 补齐 | `keys.ts:325-361` | BYOK 初始目录依赖平台渠道配置；可能导入用户 Key 并不支持的模型 |
| P1-8 | 前端 BYOK 模型选择器只消费平台目录 | `byok-channels.tsx:418` | 没有自定义入口，删除平台模型后显示 unknown |
| P1-9 | 参数白名单不一致 | 平台 `pickParams`；BYOK 图片/语音直接透传 `modelFields` | 自定义模型无法声明参数；平台与 BYOK 行为不一致 |
| P1-10 | 平台模型硬删除会留下孤儿绑定 | `deleteModel` 直接 `DELETE`；`channel_models/user_key_models` 无 FK | 路由/用量/前端出现 unknown；无法追溯 |
| P1-11 | `models.provider` 是死字段 | 仅 seed/管理端写入，业务不读 | 误导运营，以为 Provider 在模型上 |
| P1-12 | `model_id` 同时是价格键与公开标识 | 价格表主键 | 用户自定义模型若复用平台 ID 会污染定价；需要命名空间 |

### P2（体验与运维）

| ID | 问题 | 证据 | 影响 |
|---|---|---|---|
| P2-13 | 没有 BYOK 专属限流/配额 | 只有全局 `RATE_LIMIT_PER_MINUTE` 与生成并发 | 用户 Key 被盗用时缺少按用户/渠道的止损 |
| P2-14 | 平台与 BYOK 两套执行器重复 | `core/channel/executor.ts` vs `core/byok/executor.ts` | 归一化、用量、错误映射容易漂移 |
| P2-15 | 本地渠道按名称猜能力 | `guessCapability` | 与目标规则冲突；仅影响本地配置 |
| P2-16 | 自定义模型缺少审计事件 | 目前只有 Key 的 create/update/delete/rotate 审计 | 出问题无法追溯谁改了能力/上游名 |
| P2-17 | 视频/embedding 的 BYOK 边界未产品化 | `tasks.ts:288` 显式拒绝视频；前端过滤 embedding | 本次明确不做视频；embedding 是否开放需确认 |

---

## 7. 目标架构

### 7.1 原则

1. **逻辑模型与连接解耦**：模型描述“叫什么、能做什么”，连接描述“连哪里、用什么协议和凭据”，绑定描述“这个连接把这个逻辑模型映射成哪个上游 ID”。
2. **目录分层**：平台目录（`models`）与用户目录（`user_models`）并列；平台渠道只绑平台模型，BYOK 可以绑平台模型或用户模型。
3. **计费按来源**：`keySource` 决定计费策略，不靠“模型是否在平台目录”判断。
4. **能力必须声明**：服务端拒绝任何名称推断；自定义模型创建时必须显式选择 capability，BYOK 绑定时可覆盖/收窄能力位。
5. **同一条 Gateway**：权限、限流、审计、并发配额在入口统一执行；平台与 BYOK 只在“解析结果”和“计费策略”上分叉。
6. **不破坏现有**：`models`、`channel_models`、`channels`、`user_api_keys`、`user_key_models` 现有数据全部保留；本地渠道不动。

### 7.2 目标数据关系

```
平台逻辑模型 models ── channel_models ── channels ─┐
        │                                         ├─ Gateway resolve → 平台额度（预扣/结算）
        │                                         │
用户逻辑模型 user_models ── user_key_models ── user_api_keys ─┘
        ▲                                         └─ Gateway resolve → BYOK（cost=0）
        └────────────── 可被 BYOK 绑定 ────────────┘
```

### 7.3 统一解析契约（建议）

不要求立刻重写两个执行器，但应把“解析”抽成一个函数，顺序固定：

```ts
type Invocation =
  | {
      mode: "platform";
      logicalModel: PlatformModel;       // models
      binding: ChannelModelRecord;       // channel_models
      connection: ChannelRecord;         // channels
      price: TokenPrice | CallPrice;
    }
  | {
      mode: "byok";
      logicalModel: PlatformModel | UserModel;
      binding: UserKeyModelRecord;       // user_key_models
      connection: UserKeyRecord;         // user_api_keys
      credential: string;                // 解密后的 Key，只在内存
    };

resolveInvocation({ userId, modelId, keySource, byokChannelId, capability, requiredFeatures }):
  1. 校验 keySource 与 byokChannelId 的组合；
  2. platform:
       requireUsableModel(modelId, capability);   // enabled + capability
       requirePrice(modelId);
       selectChannel(...);
  3. byok:
       key = resolveUserKey(userId, byokChannelId);       // 所有权
       binding = resolveKeyModel(key.id, modelId);        // 启用
       logical = resolveLogicalModel(userId, modelId);    // models 或 user_models
       assertCapability(logical, capability);             // 显式能力
       assertFeatures(binding/logical, requiredFeatures);
  4. 返回 Invocation；执行器只负责发请求与记账。
```

关键变化：`requireUsableModel` 只属于 platform 分支；BYOK 分支用 `resolveLogicalModel`，**不检查 `enabled` 与价格**。

### 7.4 能力声明规则

- `user_models.capability` 必填，枚举 `text | image | audio`；本阶段不开放 `video` 与 `embedding`（与当前 BYOK 前端过滤一致）。
- `supports_streaming/vision/tools` 必填（布尔），默认 `false`；禁止从名称推断。
- `supported_parameters` 默认按 capability 取 `CAPABILITY_PARAMS`，允许用户勾选；调用时按该列表校验，不再无条件透传。
- 平台模型继续用 `models.capability`；`channel_models` 的 flags 只做“这个渠道是否支持”的收窄，不反向决定 capability。
- BYOK 绑定的 flags 解析顺序：用户模型声明（custom）→ 平台模型声明（catalog）→ 渠道能力；不允许用模型名推断。

### 7.5 计费与资源

- PLATFORM：完全沿用现有 `reserve → settle/refund`、价格表、渠道成本表。
- BYOK：不预扣、不结算、不写渠道成本；`usage_records.cost_cents=0`、`upstream_cost_micros=0`。
- 两种模式都经过：会话鉴权、全局/路由限流、用户并发配额（生成）、审计日志、`route_decisions`。
- 建议增加 BYOK 维度限流（按用户或按 Key），只做防滥用，不计费；默认值需先确认，不静默加入。
- 不在本阶段设计“平台服务费”；如果未来收，单独建表/单独流水，不能混入模型额度。

---

## 8. 目标数据结构（建议，不执行）

### 8.1 方案 A（推荐）：新增 `user_models`，`user_key_models` 加来源

不改 `models` 的语义，平台目录保持全局；用户自定义模型单独一张表，按 `user_id` 隔离。现有 BYOK 绑定全部标记为 `catalog`，不需要回填。

```sql
-- 用户逻辑模型（自定义）
CREATE TABLE IF NOT EXISTS user_models (
  id                   TEXT PRIMARY KEY,              -- um_<12 hex>，内部稳定 ID
  user_id              INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                 TEXT NOT NULL,                 -- 用户可见名，可中文
  provider_type        TEXT NOT NULL,                 -- openai|anthropic|gemini|newapi|custom
  capability           TEXT NOT NULL,                 -- text|image|audio（本期不含 video/embedding）
  supports_streaming   INTEGER NOT NULL DEFAULT 0,
  supports_vision      INTEGER NOT NULL DEFAULT 0,
  supports_tools       INTEGER NOT NULL DEFAULT 0,
  context_length       INTEGER,
  max_output_tokens    INTEGER,
  supported_parameters TEXT NOT NULL DEFAULT '[]',    -- JSON array
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  deleted_at           INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_models_name
  ON user_models(user_id, name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_user_models_user
  ON user_models(user_id, deleted_at, created_at DESC);

-- BYOK 绑定增加来源；存量行默认 catalog
ALTER TABLE user_key_models ADD COLUMN model_source TEXT NOT NULL DEFAULT 'catalog';
-- catalog = model_id 指向 models.model_id
-- custom  = model_id 指向 user_models.id
```

可选（分析用，不影响主流程）：

```sql
ALTER TABLE usage_records   ADD COLUMN model_source TEXT;  -- platform|user
ALTER TABLE route_decisions ADD COLUMN model_source TEXT;
```

### 8.2 方案 B（不推荐）：给 `models` 加 `scope/owner_user_id`

优点：只一张表，`getModel` 可直接复用。
缺点：

- `models` 是平台目录、价格键、渠道绑定键，任何“用户模型”混入都可能被 `/api/models`、后台模型中心、价格表误读；
- `models.model_id` 是主键，用户自定义名与平台 ID 冲突时需要改名/加前缀；
- 所有查询都要加 `scope` 过滤，漏一处就是跨用户泄漏；
- 回滚和权限审计复杂。

结论：**采用方案 A**。如果未来要统一目录，再做视图/聚合层，不要直接往 `models` 里塞用户数据。

### 8.3 不变量

1. `user_models.user_id` 是唯一所有者；所有读写都带 `user_id`，跨用户按 404 处理。
2. `user_key_models` 的 `key_id` 必须属于同一 `user_id`；绑定不能跨用户。
3. `model_source='custom'` → `model_id` 必须存在于 `user_models`，且 `user_id` 匹配、`deleted_at IS NULL`。
4. `model_source='catalog'` → `model_id` 必须存在于 `models`；**不要求 `enabled=1`**。
5. 自定义模型的 `provider_type` 必须与所绑定 BYOK 渠道的 `provider_type` 一致；不一致返回 400 `provider_mismatch`。
6. 自定义模型的 `capability` 必须与调用端点能力一致；不一致返回 400 `capability_mismatch`。
7. 平台路径不能解析 `um_` 前缀；BYOK 路径可以解析平台模型 ID 或用户模型 ID。
8. BYOK 分支不得调用 `reserve/settle`、不得写 `channel_model_usage_daily`。
9. 服务端不得根据模型名称推断能力；`user_models.capability` 必填。
10. 上游模型 ID 只在绑定层；逻辑模型不存上游 ID。

### 8.4 ID 与命名空间

- 用户模型 ID：`um_` + 12 位十六进制，服务端生成，客户端不可指定。
- 平台模型创建时拒绝 `um_` 前缀，避免命名空间冲突。
- `user_models.name` 只用于展示，不参与解析；同一用户下未删除模型名称唯一。
- 前端模型编码保持 `byok:<channelId>::<modelId>`；`modelId` 可以是平台 ID 或 `um_...`。
- 历史数据若已存在 `um_` 开头的平台模型（理论上没有），迁移前用只读脚本列出并人工处理。

### 8.5 Provider / 协议 / 上游 ID 的归属

| 字段 | 归属 | 说明 |
|---|---|---|
| `provider_type` | 连接（`channels` / `user_api_keys`） | 决定鉴权与协议；自定义模型只做一致性声明 |
| `protocol` | 派生字段 | 由 `provider_type` 映射，API 返回给前端展示；不单独存储 |
| `capability` | 逻辑模型（`models` / `user_models`） | 必填，禁止推断 |
| `supports_*` | 逻辑模型 + 绑定 | 绑定可收窄，不可扩张逻辑模型未声明能力 |
| `provider_model` | 绑定（`channel_models` / `user_key_models`） | 上游真实 ID，按连接不同可不同 |
| `model_id` | 逻辑模型 | 平台 ID 或 `um_...`；不是上游 ID |
| 价格 | 平台商业层 | 只对 `models` 生效；`user_models` 永不进入价格表 |

> 说明：当前 `ProviderType` 与协议是 1:1（openai/newapi/custom → OpenAI 兼容，anthropic → Anthropic，gemini → Gemini）。因此不建议新增独立的 `protocol` 存储字段；接口返回派生的 `protocol` 即可。若未来出现同 Provider 多协议，应给**连接**加 `api_format`，不要给模型加。

### 8.6 删除与引用完整性

- 平台模型删除前检查：
  ```sql
  SELECT COUNT(*) FROM channel_models WHERE model_id = ?;
  SELECT COUNT(*) FROM user_key_models WHERE model_id = ? AND model_source = 'catalog';
  ```
  有引用返回 409 `model_in_use`，引导改为 `enabled=0`，避免孤儿绑定。
- 自定义模型使用软删除 `deleted_at`；有绑定或历史用量时返回 409 `user_model_in_use`，要求先解绑；删除后历史用量仍能解析名称。
- `user_key_models` 在删除 BYOK 渠道时级联清理（现有 `user_api_keys` 软删除，绑定不清理；建议显式清理或保留只读历史）。需要确认“删除渠道后是否保留历史映射”这一产品语义。

---

## 9. 接口改动建议

### 9.1 目录

`GET /api/me/channels/catalog` 扩展为统一目录（保持旧字段兼容）：

```jsonc
{
  "providers": [ ... ],
  "models": [
    {
      "modelId": "demo-text",
      "source": "platform",
      "displayName": "演示·文本",
      "capability": "text",
      "protocol": "openai",
      "streaming": true,
      "vision": false,
      "toolCalling": false,
      "contextLength": 32000
    },
    {
      "modelId": "um_ab12cd34ef56",
      "source": "user",
      "displayName": "我的 GPT-4o",
      "capability": "text",
      "providerType": "openai",
      "protocol": "openai",
      "streaming": true,
      "vision": true,
      "toolCalling": true,
      "contextLength": 128000
    }
  ]
}
```

旧前端只读 `models[].modelId/displayName/capability`，新增 `source` 不破坏兼容。

### 9.2 用户模型 CRUD

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/me/models` | 当前用户的自定义模型列表（含绑定数、最近使用） |
| POST | `/api/me/models` | 新建；必填 `name/providerType/capability` |
| PATCH | `/api/me/models/:id` | 改名、flags、参数；**capability/providerType 创建后不可改** |
| DELETE | `/api/me/models/:id` | 软删除；有绑定返回 409 |

创建示例：

```jsonc
POST /api/me/models
{
  "name": "我的 GPT-4o",
  "providerType": "openai",
  "capability": "text",
  "supportsStreaming": true,
  "supportsVision": true,
  "supportsTools": true,
  "contextLength": 128000,
  "maxOutputTokens": 16384,
  "supportedParameters": ["temperature", "max_tokens", "top_p"]
}
```

校验：

- `providerType` 必须在 BYOK Provider 白名单内；`mock` 仅非生产。
- `capability` 只能是 `text/image/audio`；`video/embedding` 返回 `capability_not_supported`。
- `name` 1–60 字符，去首尾空白，同用户未删除唯一。
- `supportedParameters` 必须是 `CAPABILITY_PARAMS[capability]` 的子集；不传则用默认。
- 不允许只传名称让服务端猜能力。

### 9.3 渠道绑定

`POST /api/me/channels` 与 `PUT /api/me/channels/:id/models` 的 `models[]` 增加 `modelSource`：

```jsonc
{
  "models": [
    { "modelSource": "catalog", "modelId": "demo-text", "providerModel": "gpt-4o-mini", "enabled": true },
    { "modelSource": "custom",  "modelId": "um_ab12cd34ef56", "providerModel": "my-gpt4o", "enabled": true }
  ]
}
```

校验：

- `catalog`：`models` 存在；不要求 `enabled`；上游名可改。
- `custom`：`user_models` 属于当前用户且未删除；`provider_type` 与渠道一致。
- 同一渠道内 `model_id` 不重复；`provider_model` 不重复（沿用现有语义）。
- 绑定自定义模型时，`capability` 与渠道允许的操作集合必须兼容（例如 Anthropic 渠道不能绑 image 模型）。
- 绑定响应返回 `source/capability/providerType/protocol`，前端不再需要二次查目录。

### 9.4 模型请求

不变：

```jsonc
POST /api/chat
{ "model": "um_ab12cd34ef56", "keySource": "byok", "byokChannelId": "uk_...", "messages": [...] }
```

语义变化：

- `keySource=platform` + `model=um_...` → 400 `model_not_registered`（平台不认用户模型）。
- `keySource=byok` + `model=demo-text` → 允许，走平台逻辑模型 + 用户渠道。
- `keySource=byok` + `model=um_...` → 走用户模型；能力、参数、flags 来自 `user_models`。
- `byokChannelId` 省略时仍用默认渠道；保留 `apiKeyId` 兼容别名。

### 9.5 错误码建议

| 错误码 | HTTP | 场景 |
|---|---|---|
| `user_model_not_found` | 404 | 用户模型不存在/不属于当前用户/已删除 |
| `user_model_limit` | 400 | 超过每用户自定义模型上限 |
| `user_model_name_taken` | 409 | 同用户模型名重复 |
| `provider_mismatch` | 400 | 自定义模型 Provider 与渠道不一致 |
| `capability_not_supported` | 400 | 自定义模型声明了视频/embedding（本期） |
| `capability_mismatch` | 400 | 模型能力与端点不匹配 |
| `model_in_use` | 409 | 平台模型仍有渠道/BYOK 绑定，拒绝删除 |
| `user_model_in_use` | 409 | 自定义模型仍有绑定，拒绝删除 |
| `model_source_mismatch` | 400 | `modelSource=custom` 但 ID 不是用户模型，或反之 |

### 9.6 审计事件

新增（写操作全部审计，key 内容永不记录）：

- `byok.model.create` — 记录 name/provider/capability/flags/参数数量；
- `byok.model.update` — 记录变更字段（不记录 Key）；
- `byok.model.delete` — 记录 id/name；
- `byok.channel.models` 已存在，补充 `modelSource` 分布；
- `route_decisions` 增加 `model_source`（可选），区分平台模型/用户模型。

---

## 10. 迁移兼容方案

### 10.1 原则

- **只加不删**：新表 + 新列；不改 `models`、`channel_models`、`channels`、`user_api_keys` 现有列。
- **不重写历史**：现有 `user_key_models` 全部视为 `catalog`，不回填、不搬迁。
- **可回滚**：新表/新列可保留不用；关闭自定义模型入口即可回到当前行为。
- **不自动迁移数据库**：以下 DDL 需你确认后，随代码在启动时幂等执行（与现有 `db.ts` 风格一致）。

### 10.2 步骤

**Step 0：只读盘点（实施前先跑）**

```sql
-- 现有 BYOK 绑定
SELECT COUNT(*) AS total FROM user_key_models;
SELECT COUNT(*) AS custom_prefix FROM user_key_models WHERE model_id LIKE 'um\_%' ESCAPE '\';

-- 孤儿绑定（有绑定、无平台模型）
SELECT COUNT(*) AS orphan_channel_bindings
FROM channel_models cm LEFT JOIN models m ON m.model_id = cm.model_id
WHERE m.model_id IS NULL;

SELECT COUNT(*) AS orphan_byok_bindings
FROM user_key_models uk LEFT JOIN models m ON m.model_id = uk.model_id
WHERE m.model_id IS NULL;

-- 平台模型 ID 是否已占用 um_ 前缀
SELECT model_id FROM models WHERE model_id LIKE 'um\_%' ESCAPE '\';
```

**Step 1：加表/加列（幂等）**

- `CREATE TABLE IF NOT EXISTS user_models (...)`；
- `PRAGMA table_info(user_key_models)` 检查 `model_source`，缺失则 `ALTER TABLE ... ADD COLUMN model_source TEXT NOT NULL DEFAULT 'catalog'`。
- 不修改现有行；SQLite 会给存量行填默认值。

**Step 2：代码兼容读**

- `resolveLogicalModel(userId, modelId)`：先按 `user_models`（仅 custom）查，再按 `models` 查；两者都不存在返回 `model_not_found`。
- 旧 `/api/me/keys` 与旧 `apiKeyId` 继续工作；`user_key_models` 无 `model_source` 时按 `catalog` 处理。
- 旧 Key 自动补齐只保留一次（`models_migrated_at`），不新增自动补齐逻辑。

**Step 3：开放自定义模型**

- 新增 `/api/me/models`，渠道绑定支持 `modelSource=custom`。
- 前端目录合并 `source=user` 的模型；编辑器增加“添加自定义模型”。
- 新请求可以带 `um_...`；平台路径继续拒绝。

**Step 4：兼容性验收**

- 跑现有全部测试 + 新增自定义模型测试；
- 用 Step 0 的 SQL 复核孤儿数量未增加；
- 抽查 3 个存量 BYOK 渠道：模型列表、调用、用量均不变。

### 10.3 回滚

- 关闭自定义模型创建入口（服务端开关或前端隐藏），保留读取/执行；
- 已存在的 `user_models` 与 `model_source='custom'` 绑定不要删除；
- 若必须回滚到旧代码：旧代码不认 `user_models`，自定义绑定会报 `byok_model_not_configured`；因此回滚前应把自定义绑定临时禁用，或保留一个只读兼容补丁。**不建议直接回滚代码而不处理自定义绑定。**

### 10.4 前端本地配置兼容

- `localChannels` 快照与本地渠道编辑器不改；本地模型继续用 `{name, capability, script}`。
- 云端 `config.channels` 每次登录从服务端重建；新增 `source=user` 的模型会自然出现，不需要迁移 localStorage。
- 旧 `byok:<channel>::<platformModelId>` 编码继续有效；新编码只是 `modelId` 换成 `um_...`。
- 不在前端做“把本地模型自动复制为 BYOK”；本地 Key 从未落盘，自动复制必然产生不可用渠道。

---

## 11. 测试方案

### 11.1 单元测试

| 用例 | 断言 |
|---|---|
| `resolveLogicalModel` 平台模型 | 返回 `source=platform`，能力来自 `models` |
| `resolveLogicalModel` 用户模型 | 返回 `source=user`，能力来自 `user_models` |
| 跨用户解析 | A 的 `um_` 对 B 返回 `null/404` |
| `um_` 前缀在平台路径 | 平台解析拒绝 |
| 自定义模型创建 | 缺 capability/provider 直接 400；视频/embedding 400 |
| 名称不推断 | 创建 `name="sora-video"` 但 capability=text 时按 text 接受，不自动改成 video |
| 参数白名单 | 不在 `supported_parameters` 的参数 400 |
| Provider 匹配 | 自定义 openai 模型绑 anthropic 渠道 → `provider_mismatch` |
| 能力匹配 | image 模型走 chat → `capability_mismatch` |
| 计费策略 | BYOK 返回 `mode=byok` 且无 price；平台返回 price |
| 旧字段兼容 | `apiKeyId` 等价 `byokChannelId` |

### 11.2 集成测试（真实 HTTP + SQLite）

| # | 场景 | 期望 |
|---|---|---|
| 1 | 创建用户自定义文本模型 → 绑定 BYOK 渠道 → `/api/chat` | 200；`keySource=byok`；`costCents=0`；余额不变 |
| 2 | 同一模型走平台路径 | 400 `model_not_registered` |
| 3 | 平台模型（enabled=1）通过 BYOK 调用 | 200；cost=0；平台价格不参与 |
| 4 | 平台模型 `enabled=0` 通过 BYOK 调用 | 200（建议语义）；平台路径 400 `model_disabled` |
| 5 | 用户 A 读/改/删用户 B 的 `um_` | 404，不泄露存在性 |
| 6 | 用户 A 把 B 的 `um_` 绑到自己的渠道 | 404 `user_model_not_found` |
| 7 | 自定义图片模型 → `/api/generate/image-generations` | 200；不扣额度；不写渠道成本 |
| 8 | 自定义语音模型 → `/api/generate/audio-speech` | 200；二进制响应；不扣额度 |
| 9 | 自定义视频模型 | 400 `capability_not_supported`（本期） |
| 10 | 自定义模型 + 流式 | `supports_streaming=false` → 400；true → SSE 正常 |
| 11 | 自定义模型 + 不支持参数 | 400 `unsupported_parameter` |
| 12 | 删除自定义模型后调用 | 400 `user_model_not_found`，不 fallback 到同名平台模型 |
| 13 | 更新自定义模型 flags | 下一次调用按新 flags 校验 |
| 14 | 删除仍有绑定的自定义模型 | 409 `user_model_in_use` |
| 15 | 平台模型仍有渠道绑定，管理员删除 | 409 `model_in_use` |
| 16 | 并发 20 个 BYOK 请求 | 全部 cost=0；无平台扣费；`call_count` 正确；无重复结算 |
| 17 | 并发 20 个平台请求 | 预扣/结算总额正确；无负余额 |
| 18 | 上游 401/404/429/5xx | 映射为 `byok_key_invalid` / `byok_model_not_found` / `upstream_rate_limited` / `upstream_error`；错误不含 Key |
| 19 | 响应/日志/DB 扫描 | 无明文 Key；`user_models` 不含 Key |
| 20 | 旧 Key + 旧 `apiKeyId` 请求 | 与改造前一致 |
| 21 | 存量 `user_key_models` 无 `model_source` | 按 catalog 解析；列表/调用不变 |
| 22 | 前端模型选择器 | 平台/BYOK 来源标签正确；自定义模型只在所有者账号出现 |
| 23 | 本地渠道回归 | 模型列表、能力选择、直连调用不变 |
| 24 | 平台渠道回归 | 渠道测试、路由、计费、健康检查不变 |

### 11.3 回归基线

当前分支已通过（P1-3 验收）：

- 冒烟 46/46、安全 49/49、渠道 73/73、BYOK 72/72、渠道整合 46/46；
- 渠道单元 43/43、BYOK 单元 20/20、重定向 14/14、迁移 4/4、请求 ID 6/6；
- 前后端类型检查与 `vite build` 通过。

P1-4 完成后必须全部复跑，并新增本节的 24 个集成用例。

### 11.4 安全测试

- 自定义模型名称/展示名：长度、控制字符、HTML/日志注入；不参与 SQL 拼接。
- 上游模型 ID：长度 200、控制字符；只作为请求体 `model`，不拼 URL。
- 跨用户：`um_`、`key_id`、`channel_id` 三类枚举一律 404。
- SSRF：自定义模型不携带 URL；Base URL 仍走 `assertSafeChannelUrl` 与运行时逐 IP 校验。
- 限流：创建自定义模型、测试连接、BYOK 调用分别验证；不因 BYOK 绕过全局限流。
- 日志：`byok.model.*` 审计不记录 Key；错误信息经 `sanitizeUpstreamMessage`。

---

## 12. 实施顺序（建议）

| 阶段 | 内容 | 验收 |
|---|---|---|
| 0 | 确认本审计的 5 个取舍（见第 13 节） | 你确认 |
| 1 | 加 `user_models` / `model_source`，实现 `resolveLogicalModel` 与单元测试 | 存量数据不变；单测通过 |
| 2 | `/api/me/models` CRUD + 审计 + 用户隔离 | 跨用户 404；无明文 Key |
| 3 | 渠道绑定支持 `modelSource`，BYOK 执行器改用用户模型能力 | 自定义模型可调用；能力/Provider 校验生效 |
| 4 | Gateway 解析顺序调整：BYOK 不再走 `requireUsableModel` | 平台模型下架不影响 BYOK；平台计费不变 |
| 5 | 前端目录合并、自定义模型表单、模型选择器来源标签 | 不影响本地渠道与画布布局 |
| 6 | 迁移盘点、全量回归、验收报告 | 全部测试通过；孤儿绑定不增加 |

每阶段完成后先验收，再进入下一阶段，沿用前几轮节奏。

---

## 13. 需要你确认的取舍

1. **平台模型下架后，BYOK 还能不能用？**
   建议：能。BYOK 只要求逻辑模型存在且能力匹配，不要求 `enabled`/价格；平台路径仍要求上架与配价。

2. **自定义模型的 Provider 是否必须与 BYOK 渠道一致？**
   建议：必须一致。当前 `provider_type` 同时决定鉴权与协议，允许不一致会产生“OpenAI Key + Anthropic 报文”这类不可用组合。协议在 UI 中显式展示，但不单独存储。

3. **删除仍有绑定的自定义模型：阻断还是级联解绑？**
   建议：阻断（409），由用户先解绑；避免静默破坏正在使用的渠道配置。平台模型删除同理，有引用时改为下架。

4. **用户模型 ID 使用 `um_` 前缀并保留给用户命名空间？**
   建议：是。平台模型创建拒绝 `um_` 前缀，避免冲突；用户模型 ID 服务端生成，展示名可自由。

5. **自定义模型本期只开放 text/image/audio？**
   建议：是。视频 BYOK 明确不做；embedding 当前前端不展示，先不开放，等有明确使用场景再加。

---

## 14. 明确不做

- 不开发 Agent；
- 不开发视频 BYOK；
- 不删除、不改写本地渠道功能；
- 不迁移、不重写现有 `models` / `channel_models` / `user_api_keys` 数据；
- 不修改 Studio / Drama 等其他会话正在处理的前端文件；
- 不部署、不推送远程；
- 不在本阶段设计平台服务费或新的计费规则。

本轮只完成审计与方案，未改任何源码或数据库。确认上述取舍后，再按第 12 节分阶段实施。
