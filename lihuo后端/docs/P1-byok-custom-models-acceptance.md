# P1-4 验收报告：BYOK 自定义模型与逻辑模型目录解耦

分支：`feature/p1-unified-channels`（基线 `ceb0302`）
状态：**已实现并完成回归，未部署、未推送远程**。

---

## 1. 交付结果

BYOK 不再依赖平台 `models` 表才能使用模型。现在有三条明确路径：

| 路径 | 逻辑模型来源 | 连接来源 | 计费 |
|---|---|---|---|
| 平台额度 | `models`（平台目录） | `channels` + `channel_models` | 预扣/结算，扣平台额度 |
| BYOK + 平台模型 | `models`（不要求 `enabled`/价格） | `user_api_keys` + `user_key_models` | 不扣额度，`cost=0` |
| BYOK + 自定义模型 | `user_models`（用户作用域） | 同上 | 不扣额度，`cost=0` |

平台路径（`keySource=platform`）仍然只认 `models`，不能使用 `um_` 前缀的用户模型。

---

## 2. 数据层

### 2.1 新增 `user_models`

用户作用域的逻辑模型，字段：

```
id, user_id, name, provider_type, capability,
supports_streaming/vision/tools,
context_length, max_output_tokens,
supported_parameters, created_at, updated_at, deleted_at
```

- `capability` 只允许 `text | image | audio`；视频与 embedding 本期不开放。
- `provider_type` 必须是现有 BYOK Provider 白名单；`protocol` 由 Provider 派生，不单独存储。
- 同用户未删除模型名称唯一（部分唯一索引）。
- 软删除，保留历史用量可解析。

### 2.2 `user_key_models` 增加 `model_source`

- `catalog`：`model_id` 指向 `models.model_id`。
- `custom`：`model_id` 指向 `user_models.id`（`um_` 前缀）。
- 存量行由迁移默认填 `catalog`，不重写、不搬迁。

### 2.3 迁移

- 只加表/加列，不改 `models`、`channel_models`、`channels`、`user_api_keys`。
- `db.ts` 启动时幂等执行；`ALTER TABLE ... ADD COLUMN model_source TEXT NOT NULL DEFAULT 'catalog'`。
- 旧 Key 的 `models_migrated_at` 补齐逻辑保留，只对 P1-2 老 Key 生效。
- 迁移测试：`scripts/byok-schema-migration-test.mjs` **5/5**。

---

## 3. 后端改动

### 3.1 解析层

新增 `src/core/byok/models.ts`：

- `getUserModel / listUserModels / countUserModels`
- `createUserModel / updateUserModel / deleteUserModel`
- `resolveLogicalModel(userId, modelId)`
- `logicalFromPlatform / logicalFromUser`
- `protocolForProvider`

`src/core/byok/model-map.ts` 改为：

```ts
resolveByokTarget(key, modelId) -> { binding, logical } | null
```

- `catalog` 绑定从 `models` 取能力位，但**不检查 `enabled` 与价格**。
- `custom` 绑定从 `user_models` 取能力、Provider、参数。
- `byokBindingFor` 保留为兼容包装。

### 3.2 Gateway 顺序

`/api/chat`、`/api/chat/stream`、`/api/generate/:endpoint`：

- `keySource=byok` 时先走 BYOK 解析，不再调用 `requireUsableModel`。
- 平台分支才调用 `requireUsableModel` + 价格校验。
- BYOK 执行器新增能力比对：`logical.capability !== call.capability` → 400 `byok_capability_mismatch`。
- `/api/generate/video-generations` 将 BYOK 检查提前，返回明确的 `byok_video_unsupported`。

### 3.3 接口

新增：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/me/models` | 当前用户自定义模型列表（含绑定数） |
| GET | `/api/me/models/:id` | 单个模型，跨用户 404 |
| POST | `/api/me/models` | 创建，显式 Provider/能力/参数 |
| PATCH | `/api/me/models/:id` | 改名、flags、上下文、参数；Provider/能力不可改 |
| DELETE | `/api/me/models/:id` | 软删除；有绑定返回 409 |

扩展：

- `GET /api/me/channels/catalog`：`models[]` 增加 `source/platform|user`、`enabled`、`providerType`、`protocol`；平台模型包含已下架项（标记 `enabled=false`），BYOK 可绑定。
- `POST /api/me/channels`、`PUT /api/me/channels/:id/models`：`models[]` 支持 `modelSource`。
- 绑定校验：`custom` 必须属于当前用户且 Provider 与渠道一致；平台视频模型拒绝绑定。
- `/api/me/channels` 的模型视图增加 `source/capability/providerType/protocol`。

审计事件：`byok.model.create/update/delete`。

### 3.4 平台保护

- 管理员创建 `um_` 前缀模型 → 400 `reserved_model_id`。
- 平台模型仍有 `channel_models` 或 `user_key_models(catalog)` 引用时，删除返回 409 `model_in_use`。
- 平台模型下架不影响 BYOK；平台路径仍返回 `model_disabled`。

---

## 4. 前端改动

| 文件 | 改动 |
|---|---|
| `services/api/byok.ts` | 自定义模型类型与 CRUD；目录/绑定类型增加 source/provider/protocol |
| `stores/use-auth-store.ts` | 登录同步 BYOK 渠道时带上模型来源与能力 |
| `stores/use-config-store.ts` | `ChannelModel` 支持展示名 label；BYOK 自定义模型显示名进入模型选择器 |
| `components/layout/byok-channels.tsx` | 模型条目带「自定义」标记；新增自定义模型弹窗（创建/删除/能力/Provider/上下限/flags）；上游名可改 |

未改动画布布局、节点交互、本地渠道编辑器。

---

## 5. 测试结果

最终代码实跑：

| 测试 | 结果 |
|---|---|
| 自定义模型端到端 `byok-custom-model-test.mjs` | **53 / 53** |
| BYOK 旧库迁移 `byok-schema-migration-test.mjs` | **5 / 5** |
| P0 冒烟 | 46 / 46 |
| 安全 | 49 / 49 |
| 渠道中心回归 | 73 / 73 |
| BYOK 回归 | 72 / 72 |
| 渠道整合回归 | 46 / 46 |
| 渠道单元 | 43 / 43 |
| BYOK 单元 | 20 / 20 |
| SSRF 重定向 / 迁移 / 请求 ID | 14 / 14、4 / 4、6 / 6 |

合计 **431 项断言通过**。

自定义模型覆盖：CRUD、重名、视频能力拒绝、名称不推断能力、跨用户读写/绑定 404、Provider 不一致、目录来源、映射落库、BYOK 对话/生图零扣费、平台路径拒绝 `um_`、平台下架模型 BYOK 仍可用、能力错配、删除保护、解绑后删除、并发计费一致、数据库 BYOK 成本汇总为 0。

前端：`tsc` 通过、`vite build` 通过；通过预览代理按页面真实路径验证「创建自定义模型 → 创建渠道 → 选择模型 → BYOK 对话 cost=0 → /config 200」。

---

## 6. 兼容性

- 存量 `user_key_models` 全部按 `catalog` 解析；旧 BYOK 渠道/Key 不需要重建。
- 旧 `/api/me/keys` 与 `apiKeyId` 继续工作。
- 旧 Key 自动补齐仍只执行一次，不重复补回。
- 本地渠道配置与直连调用未改。
- 平台渠道、价格、计费流水未改。
- 回滚：新表/新列可保留不用；若回滚代码，需先解除 `custom` 绑定，否则旧代码会报 `byok_model_not_configured`。

---

## 7. 已知边界

1. 自定义模型的 `capability/providerType` 创建后不可改；需要换能力时删除重建（有绑定会阻止删除）。
2. BYOK 图片/语音参数仍未走平台式白名单校验（P1-9 遗留）；自定义模型只声明能力与参数集合，生成端点暂未强制按集合过滤。
3. 视频 BYOK 仍不支持；平台视频模型不能绑定到 BYOK 渠道。
4. embedding 自定义模型未开放（前端不展示）；平台 embedding 模型若手动绑定仍可走 BYOK 通道。
5. 平台模型下架后仍出现在 BYOK 目录中（标记 `enabled=false`），这是有意行为；前端暂未加「已下架」标签。
6. 旧 `/api/me/keys` 自动补齐仍从平台 `channel_models` 取映射，仅为兼容 P1-2 老 Key，新流程不再使用。

---

## 8. Git 状态

后端改动待提交（本轮实现）；前端因仓库存在其它会话 WIP，改动未提交，文件见第 4 节。

本地预览：`http://127.0.0.1:4186/config`（验收实例 3226）。

本阶段到此暂停，等待验收后再讨论 Agent。
