# 离火后端（lihuo-backend）

离火无限画布的独立业务后端：账户、项目、素材、媒体、生成代理、计费与异步任务。
按 `lihuo/docs/ai-handover/BACKEND_PLAN.md` 的 P0 范围实现，Node 22 + TypeScript（无构建步骤）+ SQLite。

> 当前是**可独立运行的 v1**，尚未与前端联调。前端接入步骤见文末。

---

## 一、已实现 / 未实现

**已实现（并有端到端测试覆盖）**

| 模块 | 内容 |
| --- | --- |
| 账户 | 注册（邀请码）、登录/登出、邮箱验证与找回密码、改密码（保留当前会话）、设备列表与下线、注销（软删）、账户概览 |
| 额度 | `credit_transactions` 入账流水（含原因/单号幂等）、`usage_records` 消费流水、余额预检 |
| 充值 | `point_packages` 可显式配置虚拟积分和生成额度（分）；`point_orders` 在支付确认后以独立流水原子入账，退款时一并回收 |
| 项目 | 整包快照 CRUD、`revision` 乐观锁（409 回传当前版本）、软删、批量导入、内联 base64 拦截 |
| 素材 | text/image/video 三类 CRUD |
| 媒体 | 签名直传（local 落盘 / s3 预签名）、commit 核对真实大小、短期下载地址、所有权校验 |
| 生成 | `image-generations`、`image-edits`（multipart）、`audio-speech`、`embeddings` 同步代理；按次计费、失败退款、幂等键 |
| 对话 | `/api/chat` 与 `/api/chat/stream`（SSE），按 token 预扣后按真实用量结算 |
| 任务 | 视频异步任务（创建/轮询/取消）、租约恢复、超时退款、产物落媒体库 |
| 管理 | 用户搜索分页、额度调整（强制原因+流水）、模型注册与定价、统计、用量、审计 |
| 工程 | 统一错误码 + `request_id`、限流、结构化日志、健康检查、Docker 镜像与编排 |

**未实现（后续）**

- 项目版本历史与回收站、只读分享链接
- 前端接入：删掉浏览器侧 Key、把生成/保存切到本服务（P0-2 ~ P0-5）

---

## 二、快速开始

### 本地直接跑

```bash
npm install
cp .env.example .env      # 按需改；本地联调建议 LIHUO_MOCK_GATEWAY=true
npm start                 # http://127.0.0.1:3100
```

首次启动会自动创建管理员：优先用 `LIHUO_ADMIN_PASSWORD`，否则随机生成并写入 `data/.bootstrap-admin.txt`。

### Docker（本地验收用）

```bash
docker compose up -d --build
docker compose ps                      # 等到 healthy
curl http://127.0.0.1:3100/health
```

`.env.docker` 是本地验收配置（**不入库**）：管理员口令、存储密钥随机生成，邀请码 `docker-invite`，mock 网关，数据在 `lihuo-data` 卷。口令见该文件本身。

### 端到端自检

```bash
node scripts/smoke.mjs http://127.0.0.1:3100
# 容器：
ADMIN_PASS="$(grep '^LIHUO_ADMIN_PASSWORD=' .env.docker | cut -d= -f2)" INVITE_CODE=docker-invite node scripts/smoke.mjs http://localhost:3100
```

覆盖 46 项：健康、注册登录、邀请码、弱密码、项目乐观锁与冲突、内联图片拦截、越权隔离（404）、媒体直传/下载/越权、生图计费与余额、未知参数、视频任务全生命周期、额度流水与幂等、改密与设备、管理端权限。

---

## 三、接口

响应统一 `{ ok: true, data }` / `{ ok: false, error: { code, message, request_id } }`。
生成代理成功时**原样透传上游响应体**，账单在响应头 `X-Lihuo-Cost-Cents` / `X-Lihuo-Balance-Cents` / `X-Lihuo-Request-Id` / `X-Lihuo-Model`。

| 分组 | 路径 |
| --- | --- |
| 公开 | `GET /health`、`POST /api/auth/register`、`POST /api/auth/login`、`POST /api/auth/logout` |
| 账户 | `GET /api/me`、`PATCH /api/me`、`POST /api/me/password`、`GET/DELETE /api/me/sessions`、`DELETE /api/me/sessions/:id`、`DELETE /api/me`、`GET /api/me/summary`、`GET /api/me/ledger`、`GET /api/me/points`、`GET /api/me/point-ledger` |
| 项目 | `GET/POST /api/projects`、`GET/PUT/DELETE /api/projects/:id`、`POST /api/projects/import` |
| 素材 | `GET/POST /api/assets`、`GET/PATCH/DELETE /api/assets/:id` |
| 媒体 | `POST /api/media/sign`、`POST /api/media/commit`、`GET /api/media/:key/url`、`DELETE /api/media/:key`、（local）`PUT/GET /api/media/raw` |
| 模型 | `GET /api/models`、`GET /api/models/:modelId`、`GET /api/generation-prices` |
| 生成 | `POST /api/generate/:endpoint`（同步）、`POST /api/generate/video-generations`（异步） |
| 任务 | `GET /api/tasks`、`GET /api/tasks/:id`、`POST /api/tasks/:id/cancel` |
| 管理 | `/api/admin/users`（含 `:id/credit`、`:id/points`、`:id/point-ledger`）、`/api/admin/point-packages`、`/api/admin/point-orders`（确认到账/退款）、`/api/admin/models`、`/api/admin/generation-prices/:model`、`/api/admin/stats`、`/api/admin/usage`、`/api/admin/audit-logs`、`/api/admin/credit-transactions` |
| 渠道（P1） | `/api/admin/channels`（CRUD、`:id/key` 换钥、`:id/test`、`:id/health-check`、`:id/usage`）、`/api/admin/channel-models/:bindingId`、`/api/admin/channels/usage/overview`、`/api/admin/route-decisions` |

关键约定：

- 项目保存必须带 `revision`；不匹配返回 `409 revision_conflict`，`details.currentRevision` 是服务端版本
- 余额不足在**进入上游之前**返回 `402 insufficient_balance`
- 跨用户访问资源返回 **404**，不是 403（避免探测资源是否存在）
- 调整额度只能走 `POST /api/admin/users/:id/credit`；直接 `PATCH quotaCents` 会返回 400
- 调整积分只能走 `POST /api/admin/users/:id/points`；积分是虚拟点数，不参与生成计费
- 充值套餐与订单见 `/api/point-packages`、`/api/point-orders`；套餐的 `creditCents` 是实际可用于生成的余额（分），由管理员按售价显式设置，不与虚拟积分自动换算。支付确认后积分与额度分别按 `order:<id>:points`、`order:<id>:credit` 幂等入账。
- 模型没有绑定任何渠道时，调用继续走 `NEW_API_*` 单网关（legacy），协议不变；一旦绑定，按优先级/权重/健康/并发选路
- 渠道密钥只写不读：接口只返回末 4 位 `apiKeyHint`，换钥后版本 +1，旧密文立即被覆盖

`PAYMENT_DRIVER=manual` 用于人工核验积分充值。支付宝上线时设置 `PAYMENT_DRIVER=alipay`，为电脑网站支付和手机网站支付开通对应产品，并填写 `.env.example` 中的 `ALIPAY_*`。应用私钥使用 PKCS8，验签使用同环境的支付宝公钥。沙箱使用 `ALIPAY_SANDBOX=true` 和对应的商户配置。

将 `LIHUO_PUBLIC_ORIGIN` 设置为用户访问的 HTTPS 站点，确保其 `/api/payments/alipay/notify` 转发至业务后端。支付宝异步通知和服务端查单核对通过后才向会员或充值订单入账。

后台「支付渠道管理」通过 `/api/admin/commerce/alipay` 查看环境变量对应的配置状态并控制新收银台。`/check` 检查本地格式，`/test` 向当前环境的支付宝查一笔已有订单，`/sandbox-checkout` 为待支付沙箱订单生成测试收银台，`/callbacks` 查询脱敏通知记录。暂停售卖时，已发出的收银台仍可支付并入账。

后台「退款管理」处理整单原路退款。平台先回收订单对应的积分、可回收额度及当前权益，再调用支付宝。只有支付宝签名查单确认成功才标记已退款。等待确认时在原退款单查询或重试。支付宝沙箱、Mock 和环境未经核实的历史支付宝订单不进入正式现金收入。

邮件生产环境使用 `MAIL_DRIVER=webhook`，邮件服务接收 `from`、`to`、`subject`、`text` 四个字段。开放注册由 `LIHUO_ALLOW_REGISTER` 和 `LIHUO_INVITE_CODE` 控制，邮箱验证码与验证链接共用同一个一次性令牌。

---

## 三之二、渠道管理（P1）

详细设计见 [`docs/P1-channel-management.md`](docs/P1-channel-management.md)。

```
请求 → 选路（优先级/权重/健康/并发/能力）→ Provider Adapter → 安全建连（固定 IP）→ 归一化 → 计费
```

- **渠道 ≠ 模型**：`channels` 是上游连接，`models` 是售卖单元，`channel_models` 负责映射与上游成本。
- **Provider**：`openai` / `newapi` / `anthropic` / `gemini` / `custom` / `mock`。前四家各有独立适配器，不强行统一成 OpenAI 请求格式。
- **能力**：流式、图片输入、工具调用、视频生成按「启用渠道的并集」计算，`GET /api/models` 返回 `toolCalling/vision/supportsVideo/contextLength`。
- **故障切换**：对话/向量可换渠道重试；图片/语音/视频创建只在「确定未送达」的连接阶段失败时切换，超时/5xx 不重投。
- **成本**：`usage_records.upstream_cost_micros`（微分）与 `cost_cents`（售价，分）分开记账，渠道日报表见 `channel_model_usage_daily`。
- **密钥**：AES-256-GCM，主密钥 `LIHUO_CHANNEL_KEY_SECRET`（生产必填），AAD 绑定渠道 ID 与密钥版本。
- **SSRF**：写入时校验协议/凭据/字面量 IP；运行时解析后逐 IP 校验并用解析结果建连，不跟随 3xx。
- **迁移**：首次启动若 `channels` 为空，自动把 `NEW_API_*`（或 mock）迁移成默认渠道，旧环境变量保持不变。

自检：

```bash
node --experimental-strip-types --experimental-sqlite scripts/channel-unit-test.mjs
ADMIN_PASS=... DB_PATH=/data/lihuo.db node scripts/channel-test.mjs http://127.0.0.1:3100
```

---

## 三之三、BYOK 用户自带密钥与自定义模型（P1-2 / P1-4）

详细设计见 [`docs/P1-byok.md`](docs/P1-byok.md)、[`docs/P1-byok-custom-models-audit.md`](docs/P1-byok-custom-models-audit.md)。

- 统一入口：**配置 → 渠道**。云模式下分为「平台渠道（平台额度，只读）」与「我的渠道（BYOK）」；
  本地渠道仍作为第三种模式保留（浏览器直连、Key 只在内存）。
- 计费来源由模型编码决定：`lihuo-cloud::<modelId>` = 平台额度；`byok:<channelId>::<modelId>` = 用户 Key。
- 请求字段：`keySource = "platform" | "byok"` + `byokChannelId`（`apiKeyId` 保留为兼容别名），**禁止**在请求里提交真实 Key。
- BYOK 走用户自己的密钥：不扣平台额度、不写渠道成本表，只记录 `usage_records(key_source='byok')` 的调用量与状态。
- 密钥加密：独立主密钥 `LIHUO_BYOK_KEY_SECRET` + AES-256-GCM，AAD 为 `byok:<id>:v<version>`，与平台渠道密钥不可互换。
- 接口只返回末 4 位；没有管理员读取用户密钥的接口。
- 自定义模型：用户可在 `user_models` 里声明 `text/image/audio` 模型（Provider、能力、参数显式填写，
  禁止按名称推断）；`user_key_models.model_source` 区分 `catalog`（平台逻辑模型）与 `custom`。
  BYOK 不要求平台模型已上架或已配价；平台路径仍要求 `enabled + 价格`。
- 接口：`GET /api/me/channels`、`GET /api/me/channels/catalog`、`POST/PATCH/DELETE /api/me/channels/:id`、
  `PUT /api/me/channels/:id/key`、`POST /api/me/channels/:id/test`、`GET/PUT /api/me/channels/:id/models`；
  自定义模型 `GET/POST /api/me/models`、`GET/PATCH/DELETE /api/me/models/:id`。
  旧的 `/api/me/keys` 保留但已标记 deprecated。

自检：

```bash
node --experimental-strip-types --experimental-sqlite scripts/byok-unit-test.mjs
node --experimental-strip-types --experimental-sqlite scripts/byok-schema-migration-test.mjs
ADMIN_PASS=... DB_PATH=/data/lihuo.db node scripts/byok-test.mjs http://127.0.0.1:3100
ADMIN_PASS=... DB_PATH=/data/lihuo.db node scripts/byok-custom-model-test.mjs http://127.0.0.1:3100
```

---

## 三之四、BYOK 用户资源配额（P1-5）

- 默认计划 V2：QPS 5、Burst 10、总并发 10、每日 2000、图片 100/日、音频 200/日、图片/音频并发 3、流式并发 5；UTC 日切。
- 全部数值存 `byok_quota_plans`，默认计划由环境变量 seed（仅首次），管理员可改；用户可单独覆盖。
- 实时计数/并发/流租约由 Redis 原子 Lua 执行；生产多实例必须 Redis + PostgreSQL，SQLite 仅单实例开发/测试。
- 日用量：`byok_quota_admissions` 持久化准入账本，`byok_quota_usage_daily` 异步批量镜像；Redis 丢失时从账本恢复，避免日配额清零。
- BYOK 不扣平台额度；平台渠道继续 `reserve/settle`，不受 BYOK Redis 故障影响。
- 接口：`GET /api/me/byok-quota`；管理端 `GET/POST/PATCH/DELETE /api/admin/byok-quota/plans`、`GET/PUT /api/admin/users/:id/byok-quota`、`GET /api/admin/byok-quota/usage`。
- 错误：`429 byok_quota_exceeded`（`details.dimension`）、`413 byok_payload_too_large`、`502 byok_response_too_large`、`504 byok_timeout`、`503 byok_quota_unavailable`。

自检：

```bash
node --experimental-strip-types --experimental-sqlite scripts/byok-quota-unit-test.mjs
ADMIN_PASS=... DB_PATH=/data/lihuo.db node scripts/byok-quota-test.mjs http://127.0.0.1:3100
```

---

## 四、配置

完整清单见 `.env.example`。上线前必改：

| 变量 | 说明 |
| --- | --- |
| `LIHUO_PUBLIC_ORIGIN` | 对外域名，签名地址用它；HTTPS 时同时置 `LIHUO_COOKIE_SECURE=true` |
| `STORAGE_SECRET` | 直传签名密钥，换掉即让所有未过期地址失效 |
| `LIHUO_ADMIN_PASSWORD` | 首启管理员密码，登录后立即改 |
| `NEW_API_BASE_URL` / `NEW_API_KEY` | 上游网关；联调可用 `LIHUO_MOCK_GATEWAY=true` 跳过 |
| `LIHUO_CHANNEL_KEY_SECRET` | 渠道密钥加密主密钥；生产必填，至少 32 位随机串 |
| `LIHUO_ALLOW_REGISTER` / `LIHUO_INVITE_CODE` | 开放注册时必须有邀请码 |
| `DAILY_COST_CAP_CENTS` / `MAX_CONCURRENT_PER_USER` | 成本护栏，默认 0（不限）/ 3 |
| `LIHUO_SEED_DEMO` | 生产必须 `false`，演示模型仅供验收 |

存储切换：`STORAGE_DRIVER=s3` + `S3_ENDPOINT` / `S3_PUBLIC_ENDPOINT` / `S3_BUCKET` / 密钥。
`S3_PUBLIC_ENDPOINT` 是**浏览器可达**的地址（容器内 `minio:9000`，宿主机可能是 `localhost:9000`），签名必须用它。
S3 模式启动时会自动 `HeadBucket`，不存在则创建。

---

## 五、生产部署

> 安全基线（`NODE_ENV=production` 时由 `assertConfig()` 强制校验，不合规直接拒绝启动）：
>
> | 项 | 要求 |
> |---|---|
> | 对外地址 | `LIHUO_PUBLIC_ORIGIN` 必须是 `https://`，不能是 localhost |
> | Cookie | `LIHUO_COOKIE_SECURE=true`；会话 Cookie 为 HttpOnly，默认 SameSite=Lax |
> | 密钥 | `STORAGE_SECRET` ≥ 32 位随机值；管理员口令 ≥ 12 位，禁止默认值 |
> | 支付 | 禁止 `PAYMENT_DRIVER=mock`，只能 `manual`（管理员确认）或真实渠道 |
> | 邮件 | 禁止 `MAIL_DRIVER=console`（避免重置链接进日志），必须 webhook |
> | 网关 | 生产上游必须 HTTPS；私有 CA 通过 `NODE_EXTRA_CA_CERTS` 加入信任链。生产 PostgreSQL 使用 `PGSSL=verify-full` |
>
> 默认防护：写操作校验 Origin/Referer + `lihuo_csrf`/`x-csrf-token`（double-submit，前端已自动处理）；
> 上传签发意图 + magic bytes + 图片完整解码（尺寸/像素上限）；产物下载走 SSRF 防护（https-only、拒绝私网与云元数据、逐跳重定向校验）；
> 计费与任务状态用原子条件更新；容器默认只绑定 `127.0.0.1`。
>
> **S3 预签名注意**：新版 AWS SDK 默认给 PutObject 计算 CRC32 校验和，预签名会因此失效，代码已设置
> `requestChecksumCalculation: "WHEN_REQUIRED"`。若更换 SDK 或存储实现，请用 `scripts/s3-upload-test.mjs` 复测。
> 部分 S3 实现不强制签名中的 `Content-Type` / `Content-Length` / 过期时间，服务端 `commit` 会二次校验，不能只依赖存储。
>
> **安全测试**：`node scripts/security-test.mjs <baseUrl>`、`node --experimental-strip-types scripts/redirect-test.mjs`、
> `node --experimental-strip-types --experimental-sqlite scripts/migration-test.mjs`、
> `ADMIN_PASS=... node scripts/s3-upload-test.mjs <baseUrl>`、`ADMIN_PASS=... node scripts/csp-browser-test.mjs <url>`。

```txt
浏览器 ──HTTPS──> Caddy ──/api/*──> lihuo-backend:3100
                    └──静态产物（前端 dist）
```

1. 同域部署，前端与 `/api` 同一个域名（Cookie 才可靠；跨站会被 SameSite 拦掉）
2. 反代必须透传 `X-Forwarded-For`，并放宽 `client_max_body_size`（项目保存是 MB 级）
3. 参考 `Caddyfile`
4. 备份：`data/lihuo.db` 用 `VACUUM INTO` 每日快照；对象存储开版本化
5. 上 S3 后删掉 `STORAGE_DRIVER=local`，并确保 `/data/media` 不再被挂载

单实例 + SQLite 适用于起步阶段。出现第二个实例或写 QPS 上到几十时，按 `BACKEND_PLAN.md` D5 换 Postgres。

---

## 六、与前端对接（下一步）

1. 前端 `.env`：`VITE_LIHUO_SERVER_URL=`（留空走同源）
2. 生成请求改走 `/api/generate/*`，删除 `use-config-store` 的 `apiKey`/`channels[].apiKey`
3. 项目保存替换 `canvas_store` 的本地写：读 → 改 → 带 `revision` PUT，409 时提示并拉取最新
4. 媒体：`sign` → 直传 → `commit` → 节点里存 `mediaKey`（不再存 `dataUrl`）
5. 先用 `POST /api/projects/import` 做一次性本地数据上云

## 七、目录

```
src/
├── index.ts            启动：配置 → 建库 → 引导 → 监听 → worker
├── app.ts              Fastify 装配：Cookie / multipart / 限流 / 错误处理 / 路由
├── env.ts              全部配置来自环境变量
├── db.ts               SQLite 建表与查询小工具
├── seed.ts             管理员引导 + 演示模型
├── core/               password / session / registry / storage / gateway
├── http/context.ts     ApiError、鉴权守卫、入参校验
└── modules/            auth / projects / assets / media / models / generate / tasks / admin
```
