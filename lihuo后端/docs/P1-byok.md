# P1-2 BYOK 用户自带密钥 · 设计与数据流

状态：实施中（分支 `feature/p1-byok`，基线 `feature/p1-channel-management@455985d`）
目标：让用户在「平台渠道」与「自己的 Key」之间显式选择，两条链路的密钥来源、权限、计费完全隔离。

---

## 1. 现状审计

### 1.1 已有的调用链（P1-1 完成后）

```
/api/chat, /api/chat/stream, /api/generate/:endpoint, /api/tasks
   → core/channel/executor（选路：优先级/权重/健康/并发/能力）
   → core/channel/providers/*（openai / newapi / anthropic / gemini / custom / mock）
   → core/channel/channel-fetch（DNS 逐 IP 校验 + 固定 IP 建连）
   → modules/billing（reserve → settle/refund）
```

- 密钥来源只有一种：`channels.api_key_cipher`，属于平台，管理员维护。
- 计费只有一种：进入上游前 `reserve()` 预扣平台额度，成功后 `settle()`。
- 模型与上游的映射在 `channel_models`：`model_id + channel.provider_type → provider_model`。

### 1.2 缺口

| 能力 | 现状 |
| --- | --- |
| 用户自己的 Key | 无表、无接口、无加密 |
| 请求区分密钥来源 | 无字段，全部走平台渠道 |
| BYOK 计费 | 不存在；若直接复用 reserve 会误扣平台额度 |
| 密钥测试 | 只有管理员「测试渠道」，没有用户维度 |
| 前端选择 | 只有平台模型选择，无 BYOK 入口 |

### 1.3 约束

- 不改 `core/gateway.ts`，不破坏平台渠道与 New-API 兼容。
- 客户端只能提交 `apiKeyId`，**禁止**在模型请求里携带真实 Key。
- BYOK 不得写入 `channel_model_usage_daily`（那是平台渠道成本口径）。
- 不修改现有定价规则；BYOK 本阶段不收取平台服务费。

---

## 2. 数据流

### 2.1 PLATFORM（默认，兼容旧行为）

```
用户请求（keySource 缺省 / "platform"）
  → requireUser → requireUsableModel → 平台定价校验
  → reserve 平台额度
  → 渠道执行器选路 → 平台渠道密钥 → 上游
  → settle：cost_cents（售价）+ upstream_cost_micros（成本）
  → usage_records(key_source=platform)
```

### 2.2 BYOK

```
用户请求（keySource="byok", apiKeyId 可选）
  → requireUser
  → 取 Key：apiKeyId 指定，或该用户 is_default=1 的 Key
     ├ 不属于当前用户 / 已删除 → 404 byok_key_not_found
     └ 解密失败 → 500 byok_key_unreadable（不返回细节）
  → requireUsableModel（不校验平台售价）
  → 能力/映射校验：
     channel_models JOIN channels
     WHERE model_id=? AND channels.provider_type=?
     → provider_model + 能力位；没有映射 → 400 byok_model_unsupported
  → Provider Adapter（同一套适配器）
  → 用户 Key → 上游（不选路、不故障切换）
  → usage_records(key_source=byok, cost_cents=0, upstream_cost_micros=0)
  → 不 reserve、不 settle、不写渠道成本表
```

BYOK 不做渠道级故障切换：用户只给了一个 Key，切换没有意义；失败原样归类返回。

---

## 3. 数据库设计

### 3.1 `user_api_keys`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | TEXT PK | `uk_` + 12 字节随机 |
| `user_id` | INTEGER | → users(id)，所有查询必须带此条件 |
| `name` | TEXT | 用户自定义名称 |
| `provider_type` | TEXT | `openai` / `anthropic` / `gemini` / `newapi` / `custom` / `mock`(仅非生产) |
| `base_url` | TEXT | 官方端点留空；自建/中转才填，写入与运行时都做 SSRF 校验 |
| `api_key_cipher` | TEXT | `v1.iv.tag.ct`，AES-256-GCM；删除时置 NULL |
| `api_key_hint` | TEXT | 末 4 位 |
| `api_key_version` | INTEGER | 每次换钥 +1 |
| `is_default` | INTEGER | 每用户最多一个，部分唯一索引保证 |
| `last_test_at` / `last_test_ok` / `last_error` | | 「测试连接」结果（错误已脱敏） |
| `last_used_at` / `last_call_status` | | 最近一次模型调用 |
| `call_count` / `fail_count` | INTEGER | 调用统计 |
| `deleted_at` | INTEGER | 软删除；删除即清空密文 |
| `created_at` / `updated_at` | INTEGER | |

索引：

```sql
CREATE UNIQUE INDEX idx_byok_default ON user_api_keys(user_id)
  WHERE is_default = 1 AND deleted_at IS NULL;
CREATE INDEX idx_byok_user ON user_api_keys(user_id, deleted_at, created_at DESC);
```

### 3.2 既有表增量列

- `usage_records`：`key_source TEXT NOT NULL DEFAULT 'platform'`、`byok_key_id TEXT`
  - 默认值保证历史数据全部归为 PLATFORM。
  - BYOK 行：`reserved_cents=0`、`cost_cents=0`、`upstream_cost_micros=0`、`channel_id=NULL`。
- `route_decisions`：`key_source TEXT NOT NULL DEFAULT 'platform'`、`byok_key_id TEXT`
  - BYOK 的路由原因固定为 `byok`，便于和平台选路区分。

不新增 `byok_usage` 表：`usage_records` 已经是「一次调用一条」的事实表，加来源列即可，避免两套账。

---

## 4. 密钥安全

- 独立主密钥 `LIHUO_BYOK_KEY_SECRET`（生产必填，≥32 位，且不得与 `LIHUO_CHANNEL_KEY_SECRET` 相同）。
- 独立 KDF 盐 `lihuo-byok-key-v1`；即使开发环境回退到同一 Secret，派生密钥也与平台渠道不同。
- AAD：`byok:<keyId>:v<version>`。把用户密文复制到别的 Key/版本会解密失败；平台渠道密文 AAD 为 `channel:<id>:v<version>`，两个命名空间不互通。
- 密文只进数据库；任何接口只返回 `apiKeyHint`。没有「管理员读取用户 Key」的接口。
- 换钥：版本 +1、密文覆盖、`last_test_*` 清空；旧密文不可恢复。
- 删除：`deleted_at` + `api_key_cipher=NULL`，列表与调用都查不到。
- 日志：请求体不落日志；上游错误经 `sanitizeUpstreamMessage` 脱敏；测试失败只存状态码与截断后的消息。
- 测试接口：8s 超时、单 Key 最小间隔 10s、每用户最多 10 个 Key、目标 URL 复用渠道的 SSRF 客户端。

---

## 5. 接口

### 5.1 用户密钥

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/byok/providers` | 支持的 Provider、默认端点、是否必须填 Base URL |
| GET | `/api/me/keys` | 列表（脱敏、默认、最近状态） |
| POST | `/api/me/keys` | 新建（名称/Provider/Key/可选 Base URL/是否默认） |
| PATCH | `/api/me/keys/:id` | 改名、改 Base URL、设为默认 |
| PUT | `/api/me/keys/:id/key` | 换 Key（版本 +1） |
| DELETE | `/api/me/keys/:id` | 删除（清空密文；默认 Key 自动顺延） |
| POST | `/api/me/keys/:id/test` | 测试连接（限流、超时、SSRF） |
| GET | `/api/me/keys/:id/usage` | 最近 BYOK 调用记录 |

### 5.2 模型请求的字段

`POST /api/chat`、`/api/chat/stream`、`/api/generate/:endpoint`、`/api/generate/video-generations` 增加：

```jsonc
{
  "model": "gpt-4o-mini",
  "keySource": "platform" | "byok",   // 缺省 platform
  "apiKeyId": "uk_xxx"                // BYOK 时可选；缺省用默认 Key
}
```

规则：

- `keySource=byok` 时若请求体出现 `apiKey` / `authorization` 等字段 → 400 `api_key_in_request`。
- `keySource=platform` 但带 `apiKeyId` → 400 `key_source_mismatch`。
- `keySource=byok` 且没有默认 Key 且未指定 `apiKeyId` → 400 `byok_no_default_key`。
- 本阶段视频任务不支持 BYOK：`POST /api/generate/video-generations` 返回 400 `byok_video_unsupported`，避免任务轮询与 Key 生命周期耦合。

---

## 6. 计费隔离

| 项目 | PLATFORM | BYOK |
| --- | --- | --- |
| 预扣 | `reserve()` | 无 |
| 用户消费 | `cost_cents > 0` | 固定 0 |
| 上游成本 | 按绑定单价计算 | 固定 0（不伪造第三方账单） |
| 渠道成本表 | 写入 | **不写** |
| 用量表 | `key_source=platform` | `key_source=byok` |
| 余额 | 扣减 | 不变 |

BYOK 的 token 用量仍记录在 `usage_records`，用于「最近调用状态」和后续可能的服务费设计；
平台服务费与模型额度分离，本阶段不收费。

---

## 7. 前端

- 新页面 `/keys`（侧栏「我的密钥」）：列表、新建、改名、换 Key、删除、设为默认、测试、最近调用。
- 配置面板「模型渠道」页（云模式）新增「密钥来源」：平台额度 / 我的 Key + 选择 Key；
  选择写入 `byok-selection`（localStorage），所有云端对话与生成请求自动带上 `keySource/apiKeyId`。
- 不修改画布布局与节点交互；不改现有模型选择器结构。
- BYOK 模式下生成结果不显示扣费金额，显示「BYOK · 不扣平台额度」。

---

## 8. 测试计划

`scripts/byok-test.mjs`（真实 HTTP + 真实 SQLite 检查）：

1. 用户 A 不能读/改/删/测用户 B 的 Key（404）
2. Key 密文入库、接口只返回 hint、日志/响应无明文
3. 默认 Key 唯一、切换默认、删除后默认顺延
4. 换 Key 后版本 +1、密文变化、旧密文不可用
5. 删除后调用返回 `byok_key_not_found`
6. BYOK 对话成功、余额不变、`cost_cents=0`、不写渠道成本表
7. PLATFORM 对话正常扣费
8. Provider 与模型映射不匹配 → 400
9. 上游 401（本地假服务）→ 明确错误码，不泄漏 Key
10. 测试连接限流（10s 内第二次 429）与超时
11. 请求体携带 `apiKey` → 400
12. 并发：PLATFORM 并发扣费正确；BYOK 并发余额不变

`scripts/byok-unit-test.mjs`：加密 AAD/版本、Provider 校验与默认端点、映射选择。

回归：P0 smoke/security、P1 channel 73 项、单元 43 项。

---

## 9. 边界

本阶段不做：BYOK 视频任务、按 BYOK 用量收平台服务费、团队共享 Key、Key 使用配额/预算、Key 自动轮换。
