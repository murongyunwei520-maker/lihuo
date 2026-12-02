# Phase 5.3K 前置资源准备审计

- 审计时间：2026-11-25 21:12（GMT+8）
- 审计对象：`lihuo后端`（分支 `feature/p1-unified-channels`，HEAD `6514e1b`）
- 审计性质：**只读检查 + 文档输出**。未修改业务代码，未发送任何真实 Provider 请求，未执行数据库迁移，未部署 / 提交 / 推送。
- 结论前置：**本文件是「准备审计」，不是 5.3K 完成，也不是 5.3K 通过。5.3K 当前状态为 BLOCKED。**

---

## 0. 结论摘要

| 问题 | 回答 |
| --- | --- |
| 是否已经具备启动 5.3K 的条件？ | **不具备（BLOCKED）**。当前没有任何真实渠道、API Key、Sandbox 授权，也没有已上架的视频模型与定价。 |
| 还缺哪些授权和资源？ | 2～3 个主力渠道的接入授权与专用 API Key；官方文档/账单访问；隔离环境与渠道主密钥；管理员与测试用户；视频模型与价格；最小付费测试的预算授权。详见第 10 节。 |
| 用户需要先完成哪些操作？ | 确认渠道清单 → 安全交付 Key → 开通账单/用量访问 → 授权最小付费测试 → 提供隔离环境并设置主密钥 → 确认管理员/测试用户 → 登记视频模型与价格。详见第 11 节。 |

**当前实测数据（只读）**：`channels = 0`、`models = 0`、`generation_prices = 0`、`provider_capability_verifications = 0`、`provider_error_rules = 0`、`usage_records(status=review) = 0`。

---

## 1. 操作前保护与审计范围

| 项目 | 结果 |
| --- | --- |
| 分支 / HEAD | `feature/p1-unified-channels` / `6514e1bc9785968fd4797c6815b05f9b44f4ff27` |
| 暂存区 | 空 |
| 工作区 | 120 条目（修改 53 / 删除 1 / 新增 66），与上一轮一致 |
| 仓库外备份 | `Desktop/lihuo-backups/p5.3k-audit-20261125-2112/`（7192 文件 / 76.9 MB，含 `.git`、未跟踪文件与全部未提交修改） |
| 备份校验 | `src` 81=81、`scripts` 49=49、`docs` 32=32、`data` 53=53；仓库条目仍为 120（未被备份污染） |
| 补丁 / 对象快照 | `working-tree.patch` + `patch.sha256` + `status-before.txt`；`git stash create` → `fbd22bae…` |
| 前端工作区 | `Desktop/lihuo` 的 261 个未提交改动**零触碰** |
| 秘密处理 | 仅检查布尔值与长度，未读取、未输出任何 API Key / 密码 / 密文 |
| 真实请求 | **0 次**。未向 OpenAI、New-API 或任何上游发送请求 |
| 数据库 | 未迁移、未写入；只执行了 `COUNT(*)` 查询 |

审计覆盖：渠道管理 API、Provider 类型与适配器、渠道/模型/价格表、能力验证与错误规则、Review API 与运行手册、Redis / 多实例 / PITR 相关配置与编排。

---

## 2. 当前渠道与 Provider 现状

### 2.1 Provider 类型与适配器能力

代码中的 Provider 类型：`openai` / `newapi` / `anthropic` / `gemini` / `custom` / `mock`（`src/core/channel/types.ts`）。

| Provider | 适配器 | 视频创建 | 任务查询 | 取回产物 | 取消 | 费用字段归一化 | 幂等头 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `openai` | `OpenAiAdapter` | ✅ 实现 | ✅ | ✅ | ✅（DELETE） | ❌ 无 | 仅声明后发送 |
| `newapi` | 同 `OpenAiAdapter`（type=newapi） | ✅ 实现 | ✅ | ✅ | ✅（DELETE） | ❌ 无 | 仅声明后发送 |
| `custom` | `CustomAdapter` | ❌ 默认不开放 | ❌ | ❌ | ❌ | ❌ | — |
| `anthropic` / `gemini` | 各自适配器 | ❌ | ❌ | ❌ | ❌ | ❌ | — |
| `mock` | 测试适配器 | ✅ 注入 | ✅ | ✅ | ✅ | 注入 | 仅测试 |

> 「实现」只代表适配器会发请求、能解析响应，**不代表上游真的支持**。真实能力必须由 5.3K 取证。

### 2.2 配置层面现状

| 项目 | 当前值 | 判定 |
| --- | --- | --- |
| `channels` 行数 | **0** | **MISSING**：没有任何真实渠道 |
| `models` 行数 | **0** | **MISSING**：连逻辑模型都未注册 |
| `generation_prices` 行数 | **0** | **MISSING**：视频无法定价，创建会被拒 |
| `provider_capability_verifications` | **0** | **MISSING**：没有任何能力验证记录 |
| `provider_error_rules` | **0** | **MISSING**：4xx 全部按 unknown 处理 |
| `usage_records(status=review)` | 0 | READY：当前无积压 |
| `LIHUO_CHANNEL_KEY_SECRET` | **未设置**（长度 0） | **MISSING**：开发环境会回退到弱默认 `STORAGE_SECRET`，不适合承载真实 Key |
| `.env` 文件 | 不存在（只有 `.env.example`） | 需在隔离环境显式配置 |
| 管理员引导凭据 | `data/.bootstrap-admin.txt` 不存在 | **UNKNOWN**：需确认现有管理员口令可用 |
| 数据库驱动 | `sqlite` | 5.3K 可用（隔离环境），生产需 PostgreSQL（5.4/5.5） |
| Redis | `LIHUO_REDIS_URL` 未设置，配额驱动 `memory` | 5.3K 不强制；5.5 必须 |

### 2.3 渠道管理 API 清单

全部 `requireAdmin`，密钥只写不读（列表只返回 `apiKeyHint`）。

| 方法 | 路径 | 用途 | 关键参数 |
| --- | --- | --- | --- |
| GET | `/api/admin/channels` | 列表 + Provider 枚举 | — |
| POST | `/api/admin/channels` | 新建渠道 | `name`、`providerType`、`baseUrl`、`apiKey`、`providerOptions`、优先级/并发/超时 |
| GET | `/api/admin/channels/:id` | 详情 + 绑定 + 健康历史 | — |
| PATCH | `/api/admin/channels/:id` | 改名称/URL/状态/优先级/选项 | `providerType` 不可改 |
| PUT | `/api/admin/channels/:id/key` | 轮换 Key（版本 +1） | `apiKey` |
| DELETE | `/api/admin/channels/:id` | 删除（有绑定则 409） | — |
| POST | `/api/admin/channels/:id/health-check` | 健康检查 | `force` |
| POST | `/api/admin/channels/:id/test` | 显式测试（文本计费 / 其它走探针） | `modelId` |
| GET/POST | `/api/admin/channels/:id/models` | 绑定列表 / 新增绑定 | `modelId`、`providerModel`、`supportsVideo`、成本价 |
| PATCH/DELETE | `/api/admin/channel-models/:bindingId` | 改 / 删绑定 | — |

### 2.4 渠道与绑定表结构（关键字段）

`channels`：`id`、`name`、`provider_type`、`base_url`、`api_key_cipher`、`api_key_hint`、`api_key_version`、`status`、`priority`、`weight`、`max_concurrency`、`timeout_ms`、`connect_timeout_ms`、`extra_headers`、`provider_options`、健康字段。

`channel_models`：`channel_id`、`model_id`、`provider_model`、`enabled`、`supports_video`、`upstream_in/out_micros_per_1k`、`upstream_call_micros`、`params_override`。

`provider_options` 支持（代码实际读取）：`apiRoot`、`videoIdempotentCreate`；`custom` 额外支持 `authHeader` / `authPrefix`。上限 4KB。

---

## 3. 接入 OpenAI 官方渠道所需条件

### 3.1 离火侧配置

| 配置 | 必填 | 说明 |
| --- | --- | --- |
| `providerType` | ✅ | `openai` |
| `baseUrl` | ✅ | `https://api.openai.com`（自动补 `/v1`）或 `https://api.openai.com/v1`；生产强制 https |
| `apiKey` | ✅ | 项目级 API Key，写入即 AES-256-GCM 加密；接口永不回读明文 |
| `providerOptions.apiRoot` | 可选 | 仅当根路径不是标准 `/v1` |
| `providerOptions.videoIdempotentCreate` | 默认 false | **未验证前不得打开**；打开后才会发 `Idempotency-Key` |
| `extraHeaders` | 可选 | 可放 `openai-organization` / `openai-project`；`authorization` 等保留头禁止覆盖 |
| 模型绑定 | ✅ | `providerModel` 必须是上游真实模型名；`supportsVideo: true` |
| 逻辑模型 | ✅ | `models.capability='video'`、`enabled=1` |
| 定价 | ✅ | `generation_prices.cents_per_call`，否则创建被拒（`model_not_priced`） |
| 渠道主密钥 | ✅ | `LIHUO_CHANNEL_KEY_SECRET` ≥32 位；生产禁止弱值，且不得与 BYOK 主密钥相同 |

### 3.2 OpenAI 侧权限与凭证

| 项目 | 需要确认 |
| --- | --- |
| 账号 / 组织 | 已开通对应视频模型的访问权限；若模型需要组织验证/白名单，需先完成 |
| API Key | 建议使用**专用项目 Key**（不要用生产主 Key），并设置低额度/预算上限；记录 key hint，不记录明文 |
| 项目 / 组织 ID | 如账单按项目归集，需要 `project_id` / `organization_id`（可通过 extraHeaders 传递） |
| 账单与用量 | 需要能查看该 Key/项目的用量与费用（控制台账单，或具备组织级 Costs API 权限的 Admin Key）；否则只能靠响应字段，费用很可能 unknown |
| 网络 | 出网到 `api.openai.com:443`；代理/防火墙需放行，且不能被中间层改写响应 |
| 速率限制 | 确认视频模型的 RPM/并发限制，避免取证时被 429 干扰 |

### 3.3 必须在 5.3K 取证时确认的 OpenAI 事实

> 本次审计**未能联网核对官方文档**（`platform.openai.com` 返回 Cloudflare 拦截页），以下均为「适配器假设 / 待取证」，不得当作已确认。

1. 视频创建的真实端点与请求体格式（适配器当前为 `POST /v1/videos` + JSON）。
2. 查询端点是否为 `GET /v1/videos/{id}`，状态字段的取值集合（`queued` / `in_progress` / `completed` / `failed` …）。
3. 取消是否支持 `DELETE /v1/videos/{id}`，取消后的任务状态与计费口径。
4. 响应中是否包含费用（金额、币种、单位、是否最终）；是否只能从账单/用量接口获取。
5. `Idempotency-Key` 是否被官方视频接口支持；若不支持，禁止重放创建。
6. 取消/失败是否按已生成秒数计费，是否存在部分费用。

---

## 4. 接入 New-API 中转渠道所需条件

### 4.1 离火侧配置

| 配置 | 必填 | 说明 |
| --- | --- | --- |
| `providerType` | ✅ | `newapi`（与 `openai` 共用适配器，鉴权为 Bearer） |
| `baseUrl` | ✅ | 中转站根地址（自动补 `/v1`）或完整 `/v1`；生产必须 https |
| `apiKey` | ✅ | 中转站签发的 `sk-...`；加密存储 |
| `providerOptions.apiRoot` | 可选 | 中转站的视频根路径与默认不同时使用 |
| `providerOptions.videoIdempotentCreate` | 默认 false | 中转层是否真正去重必须实测，不能凭配置声明 |
| 模型绑定 | ✅ | `providerModel` 必须是中转站可路由的模型名；`supportsVideo: true` |
| 网络 | 条件 | 若中转站是内网/自建，需要 `LIHUO_CHANNEL_ALLOW_PRIVATE_HOSTS=true`；生产默认禁止，需安全评估 |

### 4.2 New-API 侧需要确认/提供

| 项目 | 需要确认 |
| --- | --- |
| Key | 专用 Key，绑定可用模型与额度；不要使用管理员 Key |
| 视频支持 | 中转站是否真正代理 `/v1/videos`（创建/查询/取消/内容）；部分中转只代理 chat/image |
| 请求 ID | 是否返回 `x-oneapi-request-id` 或 `x-request-id`（代码会捕获这两类头） |
| 错误包装 | 中转层的 4xx/5xx 可能是它自己生成的；需确认错误体格式，避免误判「未受理」 |
| 账单/日志 | 是否提供后台日志、额度消耗明细或导出接口；这是 New-API 场景下最可能的费用来源 |
| 计费口径 | 按次 / 按秒 / 按 token？币种与单位？是否含加价？是否最终？ |
| 速率/并发 | 中转站对视频模型的限制 |
| 鉴权头 | 是否为标准 `Authorization: Bearer`；若不是，当前 `newapi` 适配器不支持自定义头（`custom` 适配器又不开放视频）——这是硬缺口 |

> `newapi` 与 `openai` 共用同一个适配器，因此 **OpenAI 侧的所有未确认项，在 New-API 侧同样未确认，且多一层中转不确定性**。

---

## 5. 真实费用合同验证所需的接口与计费信息

### 5.1 接口清单（适配器当前调用的路径）

| 目的 | 方法 / 路径 | 需要记录的证据 |
| --- | --- | --- |
| 创建任务 | `POST {root}/videos` | HTTP 状态、`providerTaskId`、`request-id`、完整响应（脱敏）、创建时间 |
| 查询任务 | `GET {root}/videos/{id}` | 每次状态迁移、`progress`、`error`、任何 `usage`/`billing` 字段、响应时间 |
| 取回产物 | `GET {root}/videos/{id}/content` | 仅用于确认任务真正完成（不用于费用判定） |
| 取消任务 | `DELETE {root}/videos/{id}` | HTTP 状态、取消后的状态、是否返回计费字段、`request-id` |
| 幂等验证 | 同 Key 重放 `POST /videos` | 是否返回同一 `providerTaskId`；**仅在上游明确支持且获授权时执行** |

### 5.2 计费信息来源（按可信度排序）

1. **Provider 响应中的显式费用字段**：金额、币种、单位、是否最终（`final`）。当前适配器不解析厂商字段，需在 5.3K 做映射。
2. **Provider 官方账单/用量接口**：OpenAI 组织级用量/费用（可能需要 Admin Key）；New-API 后台日志/额度明细。
3. **控制台账单/发票**：作为最终对账依据，但不能用于单任务实时结算。
4. **响应中的 token/秒数 + 公开单价**：只能作为估算，**不得**当作最终费用入账。

### 5.3 最小证据集（每个渠道）

- 官方文档链接 + 摘录 + 访问日期；
- 渠道标识、`provider_type`、`base_url` 域名（不含 Key）、模型名；
- 一次真实创建 + 至少一次查询 + 一次取消的脱敏响应；
- `providerTaskId`、`request-id`、时间戳；
- 费用字段的完整路径与原始值（如 `usage.cost_cents=12`），以及币种/单位/最终性；
- 账单侧对应记录（订单号/日志 ID/导出文件哈希）；
- 结论：`video_fee_query` / `video_cancel_fee_query` 分别是 `verified` 还是 `failed`，附证据。

---

## 6. Provider Adapter 对费用字段映射的支持度

| 能力 | 现状 | 缺口 |
| --- | --- | --- |
| 视频创建 / 查询 / 取消 | `openai` / `newapi` 已实现请求构造 | 端点与请求体格式未经真实验证 |
| 视频响应归一化 | **无**（只有 chat/embedding/image 的 `normalize*`） | 厂商费用字段无法转成内部契约 |
| 费用字段映射 | **无**（`parseChargeSignal` 只认内部字段名） | 需要渠道级映射层或 `normalizeVideoPoll/Cancel` |
| 费用查询独立接口 | **无**（没有 billing/cost 查询 op） | 若费用只在账单接口，需要新增对账客户端或人工导出 |
| 取消语义 | **全局硬编码**：405/501=unsupported、404/410=already_finished、5xx=failed | 没有 Provider/渠道级取消规则表；中转层 404 可能含义不同 |
| 任务状态词表 | 通用映射（`succeeded/completed/success`、`failed/error/cancelled`、其余 running） | 各厂商状态名未取证 |
| 幂等头 | 只有 `providerOptions.videoIdempotentCreate=true` 才发送 | 官方/中转是否支持未验证；默认关闭是正确的 |
| 错误体分类 | 创建走 `classifyCreateHttp` + 已验证规则；取消仍按状态码 | 取消错误体未纳入 Provider 规则 |

**结论**：适配器目前只能「发出请求、拿回原始 JSON」，**不具备把厂商费用字段转成离火契约的能力**。5.3K 实施时必须补一层渠道级映射（建议在适配器增加视频响应归一化钩子，或在 `observeProviderTask` 前做映射），并为取消语义增加可配置规则；否则即使上游返回了费用，也只会落 `charge_unknown`。

---

## 7. 能力验证与错误规则登记方式

### 7.1 `provider_capability_verifications`（能力验证）

| 项目 | 说明 |
| --- | --- |
| 字段 | `id`、`channel_id`、`provider_type`、`capability`、`status`（verified/failed）、`evidence`、`note`、`verified_by`、`verified_at` |
| 能力枚举 | `video_create`、`video_task_query`、`video_cancel`、`video_final_state`、`video_fee_query`、`video_cancel_fee_query`、`video_idempotent_create` |
| 登记 API | `POST /api/admin/channels/:id/capabilities/:capability/verify`，body `{status, evidence, note}` |
| 证据要求 | `evidence` 至少 10 个字符；建议放文档链接 + 响应样本路径 + 观察结论 |
| 查询 API | `GET /api/admin/channels/:id/capabilities`（等级 + 最近记录 + 历史）、`GET /api/admin/channels/:id/contract`（7 项矩阵 + 费用能力） |
| 生效规则 | 每个能力**取最新一条**记录；`failed` 会推翻此前的 `verified`；`feeContractStatus` 只认 `video_fee_query` / `video_cancel_fee_query` 的 verified |
| 缺口 | 证据是自由文本，没有结构化的「币种/单位/最终性/字段路径」字段；建议 5.3K 用统一模板写入 `evidence` |

### 7.2 `provider_error_rules`（4xx 拒绝语义）

| 项目 | 说明 |
| --- | --- |
| 字段 | `scope`（provider/channel）、`provider_type`、`channel_id`、`status_min/max`、`error_type`、`semantics`（not_accepted/unknown）、`status`（unverified/verified/disabled）、`evidence`、`version` |
| 登记 API | `GET/POST /api/admin/provider-error-rules`、`POST /api/admin/provider-error-rules/:id/verify` |
| 生效规则 | 默认 `unverified`；只有 `verified` 且命中渠道/Provider/状态区间/错误类型才允许判 `not_accepted` |
| 当前用途 | **只用于创建受理判定**；取消路径没有使用规则表 |
| 缺口 | 5.3K 需要验证「取消」语义（405/404/409 的真实含义），但现有规则表不参与取消分类；这是需要补的代码能力，不是配置能解决的 |

---

## 8. Review API 与人工处理流程

### 8.1 已实现接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/usage-reviews` | 列表；支持 `status`、`userId`、`taskId`、`from/to`、`reason`、`channelId`、分页 |
| GET | `/api/admin/usage-reviews/:id` | 详情：`record` + `task` + `audits`（**不含 compensations**） |
| POST | `/api/admin/usage-reviews/:id/settle` | 人工结算；必须给 `costCents` + `note`；条件迁移防并发 |
| POST | `/api/admin/usage-reviews/:id/refund` | 人工退款；必须给 `note`；条件迁移防并发 |
| GET | `/api/admin/usage-reviews/stats` | 待处理、原因/渠道分布、年龄分桶、最长等待、已处理金额 |
| GET | `/api/admin/usage-reviews/daily` | 24h 汇总，供日报/监控 |
| GET | `/api/admin/review-alerts` | 待处理阈值、最长等待、单渠道激增告警（只读） |
| GET | `/api/admin/task-compensations` | 补偿记录列表；仅支持 `status` / `kind` 过滤 |

权限：全部 `requireAdmin`；普通用户 403。结算/退款都是条件更新，重复提交只会成功一次。

### 8.2 完整性问题（需要修文档或补接口）

| # | 问题 | 影响 | 建议 |
| --- | --- | --- | --- |
| 1 | 详情接口**没有** `compensations`，但 `usage-review-runbook.md` 第 2 节说详情里有 | 运营按手册找不到上游核对证据 | 二选一：详情补 compensations，或改手册指向 `/api/admin/task-compensations` 并补 `usageRecordId` 过滤 |
| 2 | 补偿列表不支持按 `usageRecordId` / `taskId` 过滤 | 无法从一条 review 直接定位补偿证据 | 增加过滤参数（小改动，属 5.3K 运营准备） |
| 3 | 手册第 5 节仍写「`charged:false` / `cost_cents:0` → 退款（系统通常已自动处理）」 | 与 5.3J 修正后的零费用闸门不一致（必须有已验证合同 + 币种/单位/final） | 更新手册 |
| 4 | 手册原因表写 `cancel_unconfirmed:charge_unknown`、`persist_unconfirmed:*` | 代码现在使用 `cancel_charge_unverified`、`persist_charge_unverified:*` | 更新手册 |
| 5 | 前端 Review 页未接路由/菜单（261 处 WIP，未授权修改） | 运营只能走 API | 单独立项，不在 5.3K 内实施 |
| 6 | 没有导出 / 批量处理 / 处理人分派 | 大量 review 时效率低 | 5.5 运营准备阶段评估 |

**结论**：Review 的**账务接口是完整的**（权限、条件迁移、审计、统计、告警），但**运营视图有缺口**（详情缺补偿、手册与实现不一致、前端未接入）。这些不影响 5.3K 的渠道取证，但会影响取证期间产生的 Review 的处理效率。

---

## 9. Redis / 多实例 / PITR 准备情况（只给清单，不部署）

### 9.1 现状

| 项目 | 现状 | 判定 |
| --- | --- | --- |
| Redis 依赖 | `ioredis ^5.11.1` 已安装 | READY（依赖层面） |
| Redis 使用范围 | **仅 BYOK 配额存储**（`src/core/byok/quota/store.ts`） | PARTIAL：任务/限流/锁均未使用 Redis |
| Redis 配置 | `LIHUO_REDIS_URL` 未设置；配额驱动 `memory` | MISSING（多实例必须 redis） |
| 部署编排 | `docker-compose.yml` 只有 1 个 API + SQLite 卷 | NOT READY：无 PG / Redis / PgBouncer |
| PG 测试编排 | `docker-compose.pg-test.yml`：`tmpfs` + `fsync=off` | 仅测试，不可用于生产/容灾 |
| 多实例协调 | 任务用 `SKIP LOCKED` 认领；孤儿预扣/补偿用 `worker_leases`（DB 租约 + fencing token） | PARTIAL：核心资金 Worker 有协调；渠道健康/配额镜像**无选主** |
| 备份 / PITR | 仓库内无 `pg_dump` / `pg_basebackup` / WAL 归档 / 恢复脚本 | NOT READY |
| 恢复演练库 | 不存在 | NOT READY |

### 9.2 5.3K 所需（最小）

5.3K **不要求** Redis / 多实例 / PITR。只需要：

- 一个隔离的后端实例（SQLite 即可），能访问外部 Provider；
- `LIHUO_CHANNEL_KEY_SECRET`（≥32 位）；
- 管理员账号 + 一个有额度的测试用户；
- 已注册并上架的视频模型 + 定价。

### 9.3 5.5 准备清单（不阻断 5.3K）

| # | 准备项 | 验收标准 |
| --- | --- | --- |
| R1 | Redis 实例（独立于测试库） | `LIHUO_BYOK_QUOTA_DRIVER=redis` + `LIHUO_REDIS_URL` 可用；断连时有明确降级/告警 |
| R2 | 2～3 个 API 实例 + 反向代理 | 同一 PG、同一 Redis；滚动重启不掉请求 |
| R3 | PostgreSQL 生产实例 + 连接池 | 连接数、超时、`statement_timeout` 有基线；PgBouncer 视规模决定 |
| R4 | Worker 选主验证 | 任务/渠道健康/配额镜像在多实例下不重复执行或重复可接受 |
| R5 | 备份 | 每日全量 + WAL 归档；保留 14～30 天；备份与数据库分离 |
| R6 | PITR 演练库 | 能恢复到指定时间点，且恢复后账实一致 |
| R7 | 部署/回滚/故障手册 | 他人可按步骤执行；维护窗口 5～15 分钟 |
| R8 | 监控与告警 | 错误率、重复结算、Review 积压、连接池饱和有阈值 |

---

## 10. 准备条件总表（当前状态 / 缺失 / 需要用户提供 / 顺序）

| # | 准备条件 | 当前状态 | 缺失内容 | 需要用户提供 | 顺序 |
| --- | --- | --- | --- | --- | --- |
| 1 | 主力渠道清单（2～3 个） | **BLOCKED** | 未选定渠道；`channels=0` | 确认 OpenAI 官方 + 1～2 个 New-API 中转；提供 base URL、模型名、用途 | 1 |
| 2 | 渠道 API Key | **MISSING** | 无任何 Key | 通过安全渠道交付专用 Key（非生产主 Key），并说明额度/权限 | 2 |
| 3 | 账单/用量访问 | **MISSING** | 无对账数据源 | OpenAI 组织/项目用量权限或后台账号；New-API 后台日志/导出权限；指定对账人 | 2 |
| 4 | 隔离环境 | **MISSING** | 无 `.env`、无域名/TLS、无出网配置 | 提供隔离主机/域名、出网白名单（api.openai.com / relay）、TLS | 3 |
| 5 | 渠道主密钥 | **MISSING** | `LIHUO_CHANNEL_KEY_SECRET` 未设置 | 在隔离环境配置 ≥32 位随机值（不要发到聊天） | 3 |
| 6 | 管理员账号 | **UNKNOWN** | 无 `.env` / 无引导凭据文件 | 确认管理员可登录，或提供初始化方式（不提供明文口令） | 3 |
| 7 | 视频模型 + 定价 | **MISSING** | `models=0`、`generation_prices=0` | 确认逻辑模型 ID、上游模型名、单次价格（分）与限额 | 4 |
| 8 | 渠道接入 + 绑定 | **MISSING** | 无渠道、无绑定 | 提供 Key 后由实施方创建；用户确认渠道归属 | 4 |
| 9 | 官方文档与证据模板 | **MISSING** | 无 `docs/providers/`；官方文档未取证 | 提供可访问的官方文档/账号；确认证据留存位置与脱敏规则 | 5 |
| 10 | 最小付费测试授权 | **MISSING** | 未授权任何真实调用 | 书面授权：允许创建 1 个最短/最便宜的视频任务 + 查询 + 取消；给出预算上限 | 5 |
| 11 | 费用字段映射能力 | **GAP（代码）** | 无视频归一化钩子；`parseChargeSignal` 只认内部字段 | 无（5.3K 实施时补） | 6 |
| 12 | 取消语义配置 | **GAP（代码）** | 取消分类全局硬编码，未接入 Provider 规则 | 无（5.3K 实施时补或明确接受现状） | 6 |
| 13 | 能力登记 | **READY（工具）** | 表与 API 已就绪，缺证据 | 提供证据内容/确认验证结论 | 7 |
| 14 | Review 运营 | **PARTIAL** | 详情缺补偿、手册过期、前端未接入 | 确认是否在 5.3K 期间修手册/补过滤 | 7 |
| 15 | Redis / 多实例 / PITR | **NOT READY** | 无 Redis、无多实例、无备份脚本 | 5.5 前提供基础设施；**不阻断 5.3K** | 8 |

---

## 11. 完成顺序（建议）

```
0. 渠道决策与授权
   确认 2～3 个渠道、Key 交付方式、账单访问、付费测试预算
        │
1. 隔离环境
   主机/域名/TLS/出网 + LIHUO_CHANNEL_KEY_SECRET + 管理员
        │
2. 基础数据
   注册视频逻辑模型 → 设价格 → 上架
        │
3. 渠道接入
   创建渠道（openai/newapi）→ 绑定 providerModel + supportsVideo → 健康检查
        │
4. 文档取证
   官方文档 + 错误码 + 计费口径 → docs/providers/<channel>/fee-contract.md
        │
5. 最小真实调用
   创建 1 个任务 → 查询 → 取消（如支持）→ 保存脱敏响应与 request-id
        │
6. 字段映射与判定
   厂商字段 → 内部契约；补视频归一化/取消语义；跑费用矩阵
        │
7. 能力登记
   video_fee_query / video_cancel_fee_query 逐项 verify（证据可追溯）
        │
8. 验收报告
   phase-5-3k-provider-fee-contract.md；未验证渠道保持 Review
        │
9. 放行 5.4
   只有 5.3K 验收通过，才把 5.4 从 BLOCKED 改为可开始
```

---

## 12. 最终回答

### 12.1 是否已经具备启动 5.3K 的条件？

**不具备，状态为 BLOCKED。** 直接原因：

1. `channels = 0`：没有任何真实渠道；
2. 没有任何 API Key、Sandbox 授权或账单访问；
3. `models = 0`、`generation_prices = 0`：即使有渠道也无法创建视频任务；
4. `LIHUO_CHANNEL_KEY_SECRET` 未设置：无法安全保存渠道 Key；
5. 没有官方文档证据与付费测试授权。

### 12.2 还缺哪些授权和资源？

**授权类**

- 2～3 个主力渠道的接入授权（OpenAI 官方 + 实际使用的 New-API 中转）；
- 专用 API Key 的使用授权（非生产主 Key，建议限额）；
- 账单/用量数据的查看或导出授权；
- **最小付费测试的书面授权与预算上限**（创建/查询/取消可能产生真实费用）；
- 证据留存与脱敏规则的确认（谁可以看、保存多久）。

**资源类**

- 隔离环境（主机/域名/TLS/出网白名单），不与生产共用；
- `LIHUO_CHANNEL_KEY_SECRET`（≥32 位随机）；
- 可登录的管理员账号；
- 一个带额度的测试用户；
- 视频逻辑模型 + 上游模型名 + 单次价格；
- 官方文档访问方式（本次 OpenAI 文档被 Cloudflare 拦截，未能取证）；
- 证据归档目录（建议 `docs/providers/<channel>/`）。

### 12.3 用户需要先完成哪些操作？

1. **确认渠道清单**：选定 2～3 个准备上线的渠道，给出 base URL、模型名、用途与优先级。
2. **安全交付 Key**：通过服务器环境变量/密钥管理交付，不要贴在聊天或文档；同时说明 Key 的额度与权限范围。
3. **开通账单/用量访问**：OpenAI 组织/项目用量权限，或 New-API 后台日志/导出权限；指定对账人。
4. **授权最小付费测试**：明确允许创建 1 个最短/最便宜的视频任务、查询、取消，并给出预算上限与失败处理方式。
5. **提供隔离环境**：主机/域名/TLS、出网白名单；设置 `LIHUO_CHANNEL_KEY_SECRET`。
6. **确认管理员与测试用户**：管理员可登录；测试用户有足够额度。
7. **确认视频模型与价格**：逻辑模型 ID、上游模型名、单次价格（分）。
8. **确认证据与验收人**：证据存放位置、脱敏要求、5.3K 验收由谁签字。

> 完成以上 1～7 后，才能把 5.3K 从 BLOCKED 改为「可开始」；完成 8 并跑完取证与测试，才可能通过 5.3K 验收。

---

## 13. 未解决问题与风险

| # | 问题 | 影响 |
| --- | --- | --- |
| 1 | OpenAI 官方文档本次无法访问（Cloudflare） | 端点、取消、费用、幂等均未取证；报告中所有 OpenAI 结论均为「适配器假设」 |
| 2 | `newapi` 与 `openai` 共用适配器 | 中转层差异（错误体、状态词、费用字段、鉴权头）全部未验证 |
| 3 | 取消语义全局硬编码 | 404/405/409 在不同 Provider/中转下含义可能不同，可能误判 `already_finished` / `unsupported` |
| 4 | 无视频费用归一化钩子 | 即使上游返回费用，也只会落 `charge_unknown` → 全量 Review |
| 5 | 无账单 API 客户端 | 若费用只在账单侧，单任务结算只能人工导出 |
| 6 | 本地库未初始化模型/价格 | 直接启动 5.3K 会在 `model_not_priced` / `model_not_registered` 处失败 |
| 7 | Review 详情缺补偿、手册过期 | 取证期间产生的 Review 处理效率低，且容易按旧口径误操作 |
| 8 | 无 Redis / 多实例 / PITR | 不阻断 5.3K，但阻断 5.5；需提前准备 |
| 9 | 本审计未执行任何真实请求 | 所有「支持/不支持」结论均为代码层面推断，必须由 5.3K 实测替换 |

---

## 14. 审计方法与只读证据

执行的检查（均为只读）：

- `git rev-parse` / `git status` / `git diff --stat`：分支、HEAD、120 条目；
- `robocopy /MIR`：仓库外完整备份（7192 文件）；
- 读取 `src/core/channel/types.ts`、`src/core/channel/providers/openai.ts`、`src/core/channel/providers/index.ts`、`src/modules/channels.ts`、`src/core/channel/secret-box.ts`、`src/core/worker-lease.ts`、`src/modules/admin.ts`（渠道/能力/规则/Review 段）、`src/env.ts`、`src/db.ts`、`docs/operations/usage-review-runbook.md`；
- 统计 `channels` / `models` / `generation_prices` / `provider_capability_verifications` / `provider_error_rules` / `usage_records(review)` 行数；
- 检查 `docker-compose.yml`、`docker-compose.pg-test.yml`、`package.json`；
- 未读取任何密钥明文；未向任何上游发起请求；未执行迁移。

> **再次声明**：本文件只是 5.3K 的前置准备审计，不构成 5.3K 完成或通过。5.3K 的状态仍为 **BLOCKED**，5.4 仍为 **BLOCKED**。
