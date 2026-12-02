# P1-1 统一模型渠道管理中心 · 验收报告

分支：`feature/p1-channel-management`（后端）
基线：`security/p0-hardening@f14de16`
提交：`4128f52` → `b4f373b` → `efaf065` → `cf3789e`
日期：2026-11-18
状态：**已完成，暂停等待验收**；未部署、未推送远程，未开始 BYOK / Agent。

---

## 1. 架构说明

```
/api/chat, /api/chat/stream, /api/generate/:endpoint, /api/tasks
        │
        ├─ 模型有渠道绑定 → core/channel/executor
        │     选路（优先级/权重/健康/并发/能力）
        │     → Provider Adapter（openai/anthropic/gemini/newapi/custom/mock）
        │     → channel-fetch（DNS 解析 + 逐 IP 校验 + 固定 IP 建连）
        │     → 归一化为 OpenAI 形状 → 计费
        │
        └─ 模型无绑定 → core/gateway（P0 单网关，原样保留）
```

- 不重写 Gateway：`core/gateway.ts` 仅把两个 mock 函数改为导出，供 mock 渠道复用。
- 不改前端调用协议：`/api/chat`、SSE 帧、`/api/generate/*`、`/api/tasks` 的入参出参保持不变，只增字段。
- New-API 仍是可选 Provider：`newapi` 适配器 + 启动迁移生成默认渠道。

详细设计见 `docs/P1-channel-management.md`。

---

## 2. 数据库结构与迁移

迁移脚本：`scripts/migrations/001_p1_channels.sql`；应用启动时由 `src/db.ts` 幂等执行同一套 DDL。

| 表 | 用途 | 关键点 |
| --- | --- | --- |
| `channels` | 上游连接 | `api_key_cipher`（AES-GCM）、`api_key_version`、优先级/权重/并发/超时、健康状态 |
| `channel_models` | 逻辑模型 ↔ 上游模型 | 上游真实模型名、能力位、上游成本（微分）、`UNIQUE(channel_id, provider_model)` |
| `route_decisions` | 每次尝试的选路记录 | 选中渠道、原因、候选与淘汰原因、耗时、状态 |
| `channel_model_usage_daily` | 渠道 × 模型 × 日 用量 | 请求/成功/失败、tokens、上游成本、销售额、延迟累计 |
| `channel_health_checks` | 探活历史 | 7 天保留，用于排查 |

既有表增量列（`PRAGMA table_info` + `ALTER TABLE`）：

- `models`：`context_length`、`max_output_tokens`、`supports_vision`、`supports_tools`、`supports_video`
- `usage_records`：`channel_id`、`provider_model`、`upstream_cost_micros`、`route_reason`
- `tasks`：`channel_id`、`provider_model`（保证视频任务轮询回到原渠道）

金额：售价为整数「分」；上游成本为整数「微分」（1 分 = 1,000,000 微分），两者不互相换算覆盖。

---

## 3. Provider Adapter

接口：`src/core/channel/types.ts` 的 `ProviderAdapter`，实现位于 `src/core/channel/providers/`。

| Provider | 对话 | 流式 | 向量 | 图片 | 语音 | 视频 | 鉴权 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `openai` | ✓ | ✓ | ✓ | ✓（含 multipart 编辑） | ✓ | ✓ | `Authorization: Bearer` |
| `newapi` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | 同上，兼容 `x-oneapi-request-id` |
| `anthropic` | ✓ | ✓ | — | — | — | — | `x-api-key` + `anthropic-version` |
| `gemini` | ✓ | ✓ | ✓ | ✓（JSON） | — | — | `x-goog-api-key` |
| `custom` | ✓ | ✓ | ✓ | ✓ | — | — | 可配置头/前缀 |
| `mock` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | 无（仅非生产） |

各家差异由适配器翻译，不做「统一成 OpenAI 请求格式」：

- Anthropic：system 抽到顶层、`max_tokens` 默认 1024、content block ↔ 文本、SSE `content_block_delta` → `choices[].delta.content`。
- Gemini：模型名在 URL、`contents/parts`、`systemInstruction`、`generationConfig`、`inlineData` → `b64_json`、SSE 逐帧归一化。
- 厂商私有参数：渠道绑定上的 `paramsOverride` 与渠道 `providerOptions` 原样透传，路由层不解释。

---

## 4. 管理接口清单

全部 `requireAdmin`；写操作写 `audit_logs`（不含密钥）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/channels` | 列表（脱敏 Key、健康、今日用量） |
| POST | `/api/admin/channels` | 新建 |
| GET | `/api/admin/channels/:id` | 详情（含绑定与最近探活） |
| PATCH | `/api/admin/channels/:id` | 改名/URL/优先级/权重/并发/超时/状态/请求头/Provider 选项 |
| PUT | `/api/admin/channels/:id/key` | 换钥（版本 +1，只写不读） |
| DELETE | `/api/admin/channels/:id` | 删除（有绑定返回 409） |
| POST | `/api/admin/channels/:id/test` | 连通性 + 鉴权（文本模型会真实调用一次，响应标注 `billable`） |
| POST | `/api/admin/channels/:id/health-check` | 立即探活（受最小间隔限制，可 `force`） |
| GET | `/api/admin/channels/:id/usage?days=7` | 渠道成本与模型维度用量 |
| GET | `/api/admin/channels/usage/overview?days=7` | 全渠道成本/毛利总览 |
| GET | `/api/admin/channels/:id/models` | 绑定列表 |
| POST | `/api/admin/channels/:id/models` | 新增绑定 |
| PATCH | `/api/admin/channel-models/:bindingId` | 改上游名/能力位/成本/开关 |
| DELETE | `/api/admin/channel-models/:bindingId` | 解绑 |
| GET | `/api/admin/route-decisions` | 路由决策审计 |

---

## 5. 前端管理页面

- 路由：`/admin/channels`，侧栏「渠道管理」（在「模型中心」之前）。
- 文件：`web/src/pages/admin/channels.tsx`；API 客户端在 `web/src/services/api/lihuo-server.ts`。
- 能力：列表（Provider/地址/状态/健康/优先级/权重/并发/今日成本）、新建、编辑、启停、换钥、测试、探活、模型映射抽屉、用量抽屉、路由决策弹窗、删除。
- 模型中心：新增「渠道（可用/总数）」「能力位」两列，能力值来自渠道计算。
- 密钥：页面只显示 `••••abcd` 与版本号，没有任何读取明文的入口。

---

## 6. 路由策略

1. 取模型的所有绑定（`channel_models.enabled=1`）并 join 渠道（`status='enabled'`）。
2. 过滤：排除已失败渠道、非指定渠道（pinned）、Provider 不支持该操作、`unhealthy`、能力位不满足、并发已满。
3. 排序：优先级降序；同优先级内健康优先；同层按权重加权随机（权重全 0 时均匀兜底）。
4. 记录 `route_decisions`：`reason` ∈ `pinned` / `priority` / `weighted` / `failover` / `legacy_fallback`，并保留候选淘汰原因。
   `pinned` 当前用于视频任务轮询（必须回到创建任务的渠道）与管理员「测试渠道」；用户请求的「指定渠道」可在此能力上直接开放。
5. 无任何绑定的模型走 `legacy_fallback`，调用原 `gateway.ts`。

故障切换（按操作）：

| 操作 | 策略 | 可重试 |
| --- | --- | --- |
| chat / chat_stream / embedding | safe | 建连失败、超时、429、5xx、401/403、404 |
| image / audio / video_create | connect_only | 仅建连阶段失败（确定未送达）；超时/5xx 不重投 |
| video_poll / content / cancel | 固定渠道 | 幂等重试，但不换渠道 |

任务轮询固定渠道时，跳过健康过滤与并发限制，避免健康抖动中断已在跑的视频任务。

周期探活只调用不计费的 `/models`，覆盖连通性与鉴权；单个模型是否真正可用，由管理员在「测试」时指定模型发一次最小真实调用来确认（响应标注 `billable`）。

---

## 7. 密钥与 SSRF

- AES-256-GCM；主密钥 `scrypt(LIHUO_CHANNEL_KEY_SECRET, "lihuo-channel-key-v1", 32)`。
- 密文 `v1.<iv>.<tag>.<ct>`；AAD = `channel:<id>:v<version>`，跨渠道或跨版本复制会解密失败。
- 换钥：版本 +1 并重新加密，旧密文被覆盖；每个请求实时解密，不存在长期缓存。
- 接口与日志只有末 4 位 hint；上游错误经 `sanitizeUpstreamMessage` 脱敏。
- 生产启动强制 `LIHUO_CHANNEL_KEY_SECRET`（≥32 位）、禁止 `LIHUO_CHANNEL_ALLOW_INSECURE`、禁止 mock 网关与 mock 渠道。
- SSRF：协议/凭据/字面量 IP 写入校验；运行时 DNS 解析后逐 IP 校验并用解析结果建连，拒绝 3xx，避免 DNS rebinding 与凭据外带。

---

## 8. 自动化测试报告

环境：Node 22 + 本地 SQLite + `LIHUO_MOCK_GATEWAY=true`（mock 渠道）；所有测试走真实 HTTP 与真实 Cookie/CSRF。

| 测试 | 命令 | 结果 |
| --- | --- | --- |
| 渠道端到端 | `node scripts/channel-test.mjs <base>` | **73 / 73 通过** |
| 渠道单元（选路/密钥/适配器） | `node --experimental-strip-types --experimental-sqlite scripts/channel-unit-test.mjs` | **43 / 43 通过** |
| P0 冒烟 | `node scripts/smoke.mjs <base>` | 46 / 46 通过 |
| P0 安全 | `node scripts/security-test.mjs <base>` | 49 / 49 通过 |
| SSRF 重定向 | `node --experimental-strip-types scripts/redirect-test.mjs` | 14 / 14 通过 |
| 旧库迁移 | `node --experimental-strip-types scripts/migration-test.mjs` | 4 / 4 通过 |
| 任务请求 ID | `node scripts/provider-request-id-test.mjs <base> <db>` | 6 / 6 通过 |
| 类型检查 | `npx tsc --noEmit`（后端/前端） | 通过 |
| 前端构建 | `npx vite build` | 通过 |
| 镜像构建 | `docker build` | 通过 |

渠道端到端覆盖：权限隔离（401/403）、创建/修改/删除、Key 密文入库与脱敏、换钥版本、SSRF（file/metadata/apiRoot）、绑定与重复绑定、优先级、权重、健康过滤、故障切换、能力匹配、并发限制、计费拆分、旧配置迁移与 legacy 回退、模型契约、用量/审计、删除保护、失败退款。

未执行：真实 New-API/Anthropic/Gemini 网络调用（无可用密钥）、S3 上传（需要 LocalStack）、CSP 浏览器用例（需要浏览器环境）。

---

## 9. Git 修改文件清单

`git diff --stat 4128f52..HEAD`：38 个文件，+5784 / -103（含本报告）。

新增（20）：

```
docs/P1-channel-management.md
docs/P1-channel-acceptance.md
scripts/migrations/001_p1_channels.sql
scripts/channel-test.mjs
scripts/channel-unit-test.mjs
src/core/audit.ts
src/core/channel/{types,secret-box,channel-fetch,concurrency,router,executor,usage,migrate}.ts
src/core/channel/providers/{base,openai,anthropic,gemini,mock,index}.ts
src/modules/channels.ts
src/modules/channel-health.ts
```

修改（18）：

```
.env.example  README.md  package.json
src/app.ts  src/db.ts  src/env.ts  src/index.ts  src/seed.ts
src/core/gateway.ts  src/core/registry.ts  src/core/safe-fetch.ts
src/modules/admin.ts  src/modules/billing.ts  src/modules/chat.ts
src/modules/generate.ts  src/modules/models.ts  src/modules/tasks.ts
```

前端（未提交，仓库中已有大量历史未提交改动，避免混入）：

```
web/src/pages/admin/channels.tsx（新）
web/src/router.tsx
web/src/layouts/admin-layout.tsx
web/src/pages/admin/models.tsx
web/src/services/api/lihuo-server.ts
```

---

## 10. 未完成事项与风险

1. **多实例并发计数**：`maxConcurrency` 是进程内计数，多副本部署时需要 Redis 计数器。
2. **主密钥轮换**：当前只支持渠道级换钥；主密钥轮换需要批量重加密，未实现。
3. **真实厂商联调**：Anthropic/Gemini 仅做了请求构造与响应归一化的单元测试，未做线上调用；上线前需用真实 Key 复测。
4. **New-API 实机**：迁移路径以 mock 渠道验证；有 `NEW_API_KEY` 的环境需再跑一次 `channel-test`。
5. **健康探活依赖 `/models`**：个别中转不提供该接口，会长期显示 `degraded`；可改为自定义探活路径（未实现）。
6. **Anthropic 工具调用**：只透传 OpenAI 形状的 `tools`，未做格式转换；当前 `/api/chat` 不接受工具参数，暂不影响。
7. **非 OpenAI 系的多模态**：图片仅 OpenAI/Gemini（JSON），视频/语音仅 OpenAI 兼容；Anthropic 无图片/语音。
8. **统计保留**：`route_decisions` 保留 30 天，`channel_model_usage_daily` 永久按日保留，未做月度归档。
9. **Git 历史**：P0 遗留的旧演示口令仍在历史提交中（已轮换），未重写历史。
10. **部署**：按要求未部署、未推送；当前仅本地分支与本地验证实例。

---

本阶段到此暂停，等待验收后再讨论 BYOK 或 Agent。
