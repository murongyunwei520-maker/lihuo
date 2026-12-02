# P1-3 渠道配置与 BYOK 合并 · 审计与迁移方案

状态：**已按推荐方案实施，见 `docs/P1-unified-channels-acceptance.md`**
范围：只整合「渠道配置」与「我的密钥」，不动 Agent、不动画布交互、不改平台定价。

---

## 1. 现状审计

### 1.1 三套并存的配置/调用

| | A. 平台渠道 | B. BYOK 密钥（P1-2） | C. 本地渠道（原有） |
| --- | --- | --- | --- |
| 入口 | 配置 → 渠道（云模式只读） | 侧栏「我的密钥」 | 配置 → 渠道（本地/远程模式） |
| 数据位置 | 服务端 `channels` / `channel_models` | 服务端 `user_api_keys` | 浏览器 localStorage（**Key 不落盘**） |
| Key 存储 | 服务端加密（管理员维护） | 服务端加密（用户维护） | 仅当前页面内存，刷新即失 |
| Base URL | 管理员配置 | 用户配置（官方可省略） | 用户配置 |
| 模型列表 | 平台注册表 `/api/models` | 依赖平台 `channel_models` 的 Provider 映射 | 用户自由增删（名称+能力+脚本） |
| 调用路径 | 浏览器 → `/api/chat` 等 → 平台渠道 | 浏览器 → `/api/chat` 等 → 用户 Key | 浏览器 → 直连上游 |
| 计费 | 扣平台额度 | 不扣额度 | 不经过平台 |
| 前端模型编码 | `lihuo-cloud::<modelId>` | 无（全局开关 + 密钥 ID） | `<channelId>::<modelName>` |

### 1.2 重复点矩阵

| 能力 | 平台渠道 | BYOK 密钥页 | 本地渠道 | 结论 |
| --- | --- | --- | --- | --- |
| 填写 API Key | 管理员 | 用户 | 用户 | **重复**（BYOK/本地） |
| Provider 选择 | 管理员 | 用户 | apiFormat | **语义重复**（两套枚举） |
| Base URL | 管理员 | 用户 | 用户 | **重复** |
| 模型列表 | 平台注册表 | 依赖平台映射，不可见 | 用户可编辑 | **能力割裂** |
| Key 脱敏 | 有 | 有 | 无（明文输入框） | 标准不一 |
| Key 测试 | 管理员 | 用户 | 无 | **重复且缺一** |
| 默认项 | 优先级/权重 | 默认 Key | 无 | 概念不同但 UI 相似 |
| 删除/换 Key | 有 | 有 | 直接改输入框 | 不一致 |
| 计费标识 | 隐式 | 全局开关 | 隐式 | **用户无法在模型选择处看到来源** |

### 1.3 已确认的调用细节（决定方案）

1. **本地渠道 Key 不持久化**：`partialize` 写盘前走 `withoutCredentials`，`merge` 读盘后再次清空；`purgePersistedCredentials` 还会擦除历史遗留。
   → 迁移本地渠道到服务端时**拿不到原 Key**，只能迁移名称/Base URL/模型，Key 需用户重填。
2. **本地调用按渠道注入凭证**：`resolveModelRequestConfig()` 根据 `channelId::model` 找到渠道，把 `baseUrl/apiKey/apiFormat` 合入请求配置，浏览器直连。
3. **云端调用只认 `lihuo-cloud::`**：`cloudModelId()` 对其他 channelId 一律返回空，报「请先选择云端模型」。
4. **云端模型同步会重写 channels**：`syncCloudModels()` 在云模式下把 `config.channels` 替换为单个平台虚拟渠道。
5. **BYOK 是全局开关**：`key-selection`（localStorage）对所有云端请求生效，与所选模型是否被该 Provider 支持无关——选错 Provider 只会在调用时报 `byok_model_unsupported`，属于真实的体验缺陷。
6. **BYOK 的模型名来自平台 `channel_models`**：用户看不到、也改不了「这个 Key 能调哪些上游模型」。

### 1.4 结论

重复的根源不是「两个页面」，而是**两套渠道模型**：
- 本地渠道 = 客户端凭据 + 客户端直连；
- BYOK = 服务端凭据 + 服务端转发。

正确做法是把「渠道」升级为同时描述**连接方式**和**计费来源**的统一实体，让 BYOK 成为渠道的一种属性，而不是独立页面。

---

## 2. 目标模型

### 2.1 统一渠道实体

```
Channel {
  id
  name
  kind: "platform" | "byok" | "local"     // 计费/执行方式
  provider: openai | anthropic | gemini | newapi | custom | mock
  baseUrl
  credential: none（platform）| server-encrypted（byok）| browser-memory（local）
  models: [{ modelId, upstreamName, enabled }]
  isDefault
  status / lastTest / lastUsed
}
```

- **platform**：只读。模型来自平台注册表，调用走平台渠道，扣平台额度。
- **byok**：用户可增删改。Key 服务端加密；模型从平台目录中挑选并为每条模型指定上游名称；调用走用户 Key，不扣额度。
- **local**：保留原有能力（任意 Base URL、任意模型名、能力、脚本、直连）。明确标注「Key 只保存在当前浏览器内存」。

### 2.2 模型选择即来源选择

模型选择值统一编码：

```
platform:  lihu-cloud::<modelId>
byok:      byok:<channelId>::<modelId>       // 上游名由渠道配置决定
local:     <localChannelId>::<modelName>     // 现状不变
```

这样：
- 用户在模型下拉里选哪个渠道的模型，就用哪种计费来源；
- 不再需要「全局密钥来源」开关；
- 不会出现「选了 A 家的 Key，却调用 B 家模型」的错配。

### 2.3 前端入口

配置 → 渠道（云模式）分成三块：

1. **平台渠道**（只读）：模型数量、计费说明。
2. **我的渠道（BYOK）**：列表 + 新建/编辑（Provider、Base URL、Key、模型映射）+ 测试/换 Key/删除/设为默认。
3. 切到本地模式后，仍是原来的本地渠道编辑器（不动）。

「我的密钥」页与侧栏入口移除；`/keys` 重定向到 `/config`（保留书签兼容）。

---

## 3. 数据库与迁移

### 3.1 不新建平行表

复用 `user_api_keys` 作为 BYOK 渠道主表（一行 = 一个 BYOK 渠道 = 一把 Key），新增：

```sql
CREATE TABLE user_key_models (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  key_id         TEXT NOT NULL REFERENCES user_api_keys(id) ON DELETE CASCADE,
  model_id       TEXT NOT NULL,          -- 平台逻辑模型
  provider_model TEXT NOT NULL,          -- 用户可改的上游名
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (key_id, model_id)
);
```

理由：`user_api_keys` 已具备名称/Provider/BaseURL/密文/版本/默认/测试/调用统计，改造成本为零；新建 `user_channels` 反而要做双写和数据搬迁。

### 3.2 存量数据迁移（启动时幂等执行）

1. 对每个未删除的 `user_api_keys`：
   - 若 `user_key_models` 为空，则从 `channel_models JOIN channels` 中取出同 Provider 的映射，
     写入 `(key_id, model_id, provider_model)`；
   - 没有映射的 Key 保持空模型列表，前端提示「请选择模型」。
2. 不做删除、不改 `user_api_keys` 结构；`/api/me/keys` 继续可用（兼容旧客户端/脚本）。
3. 迁移记录写入内存标记（只需每进程执行一次），失败只记日志、不阻塞启动。

### 3.3 本地渠道是否迁移

**不自动迁移**。原因：Key 从未落盘，自动迁移只能得到「没有 Key 的渠道」。
提供显式操作「复制为服务端渠道」：复制名称/Base URL/模型，要求重新输入 Key；用户不点就不动。

---

## 4. API 变更

### 4.1 新增（渠道语义）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/me/channels` | BYOK 渠道列表（含模型映射、脱敏 Key、测试状态） |
| POST | `/api/me/channels` | 新建（name/provider/baseUrl/apiKey/models[]/isDefault） |
| PATCH | `/api/me/channels/:id` | 改名/BaseURL/默认 |
| PUT | `/api/me/channels/:id/key` | 换 Key（版本 +1） |
| DELETE | `/api/me/channels/:id` | 删除（清空密文、默认顺延） |
| POST | `/api/me/channels/:id/test` | 测试连接（限流/超时/SSRF） |
| GET | `/api/me/channels/:id/models` | 模型映射列表 |
| PUT | `/api/me/channels/:id/models` | 整体替换模型映射（含上游名/开关） |
| GET | `/api/me/channels/catalog` | 平台可绑定模型 + Provider 目录 |

### 4.2 模型请求

```jsonc
{
  "model": "gpt-4o-mini",
  "keySource": "byok",
  "byokChannelId": "uk_xxx"     // 新字段
  // "apiKeyId": "uk_xxx"       // 保留为兼容别名（P1-2 脚本/旧客户端）
}
```

后端解析顺序：`byokChannelId ?? apiKeyId`；两者都指向同一行 `user_api_keys`。
上游模型名优先取 `user_key_models.provider_model`，缺失时回退到平台 `channel_models`（兼容 P1-2 已存在的 Key）。

### 4.3 保留

- `/api/me/keys` 全套接口保留但标记 deprecated；「我的密钥」页面移除后不再有入口。
- `keySource` 字段、`apiKeyId` 别名保留，避免破坏 P1-2 测试与已接入客户端。

---

## 5. 前端改动

| 文件 | 改动 |
| --- | --- |
| `stores/use-config-store.ts` | `syncCloudModels` 接收平台模型 + BYOK 渠道，生成 `[平台渠道, ...BYOK 渠道]`；`cloudModelId` 支持 `byok:` 前缀；`isAiConfigReady`/`describeConfigGap` 接受 BYOK 渠道 |
| `services/api/cloud-generation.ts` | 解析编码后的模型，返回 `{model, keySource, byokChannelId}`，请求显式携带来源 |
| `services/api/lihuo-server.ts` | `chat/stream/generate/video` 从模型编码推导来源，不再读全局开关 |
| `components/layout/app-config-modal.tsx` | 云模式渠道页改为「平台渠道 + 我的渠道」；删除 `KeySourceCard`；BYOK 渠道抽屉 |
| `components/layout/byok-channel-drawer.tsx`（新） | Provider/名称/BaseURL/Key/模型勾选+上游名/默认 |
| `pages/keys/*`、`hooks/use-key-selection.ts`、`services/api/key-selection.ts` | 移除；`/keys` 重定向 `/config` |
| `router.tsx`、`app-sidebar.tsx`、i18n | 去掉「我的密钥」入口 |

本地渠道编辑器、模型能力/脚本编辑、直连调用**一行不改**。

---

## 6. 计费隔离（不变）

- BYOK 仍然不 reserve / 不 settle，`cost_cents=0`，不写 `channel_model_usage_daily`。
- 平台渠道仍按原定价扣额度。
- 渠道实体增加 `kind` 只影响展示与来源判定，不参与定价计算。

---

## 7. 测试计划

后端 `scripts/channel-unify-test.mjs`：

1. 迁移幂等：已有 Key 自动生成模型映射；重复启动不重复插入。
2. `/api/me/channels` CRUD 与用户隔离（A 改不了 B 的渠道）。
3. BYOK 调用使用 `byokChannelId`：不扣额度、不写渠道成本、上游模型名来自 `user_key_models`。
4. 旧字段 `apiKeyId` 仍可用（兼容）。
5. 平台调用仍扣费。
6. 渠道模型删除后该模型不可再经此渠道调用（回退平台映射的行为需显式定义）。
7. 换 Key / 删除 / 默认顺延。

前端 `web/tests/cloud-channel-source.test.ts`（bun）：

1. `syncCloudModels` 同时生成平台与 BYOK 渠道。
2. `byok:` 模型编码能解析出渠道与来源。
3. `isAiConfigReady` 对 BYOK 渠道返回 true。
4. 本地渠道解析（`resolveModelRequestConfig`）行为不变。

回归：P1-2 BYOK 72 项、P1-1 渠道 73 项、P0 smoke/security。

---

## 8. 风险与取舍

1. **BYOK 模型仍受平台目录约束**：用户只能从平台已注册的模型中选择（可改上游名），不能凭空新增未知模型。
   好处是能力位、展示名、前端选择器一致；代价是「完全自定义模型」仍要用本地渠道。
2. **本地渠道与 BYOK 并存**：保留本地渠道意味着仍有两种 Key 输入方式，但语义清晰（浏览器直连 vs 服务端转发），且这是原有能力，不能删。
3. **`user_api_keys` 表名不变**：内部命名与「渠道」语义有偏差，但避免了数据搬迁风险；API 层已统一为 channel。
4. **回退平台映射**：若用户删除了某模型映射，但平台仍有同 Provider 映射，是否继续可调用？建议**不**回退（用户删除即视为禁用），仅对迁移前的旧 Key 保留一次回退。此点需确认。
5. **前端仓库有其它会话 WIP**：本次只改上述文件，不碰 studio/drama。

---

## 9. 待确认

1. BYOK 渠道的模型来源：**平台目录 + 可改上游名**（推荐）还是允许任意未注册模型？
2. 本地渠道：**保留为第三种模式**（推荐）还是全部引导迁移到服务端？
3. 用户删除某条模型映射后，是否还允许回退到平台同 Provider 映射？（建议不允许）
