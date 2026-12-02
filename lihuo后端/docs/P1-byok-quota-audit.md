# P1-5 专项审计：BYOK 用户资源配额体系

分支：`feature/p1-unified-channels`
基线：`8d42eb8`（P1-4 验收通过，431 项断言）
状态：**只读审计与设计，未修改源码、未迁移数据库、未部署、未推送。**

---

## 0. 结论摘要

当前系统对 BYOK 只有“认证 + 全局按 IP 限流 + 上游自身限制”，没有独立的用户资源配额：

- 全局限流：`@fastify/rate-limit`，默认按 IP、进程内计数、240 次/分钟；不是用户级，换 IP 即可绕过。
- 用户并发：只有同步生成接口的进程内 `Map<userId, count>`（默认 3）；对话、流式、BYOK 图片/音频没有用户并发控制。
- 渠道并发：`core/channel/concurrency.ts` 也是进程内计数，多实例不共享。
- Redis：**未接入**（无依赖、无配置、无共享 store）。
- 图片/音频：**同步请求**，没有任务队列、没有任务表，只有视频是异步任务。
- 配额：没有用户套餐/资源计划；`users.quota_cents` 是余额，`points` 是积分，`point_packages` 是充值套餐；`DAILY_COST_CAP_CENTS` 是全局环境变量且只作用于平台预扣。
- BYOK 日志：有 `usage_records(key_source=byok, cost=0)`、`route_decisions`、Key 调用计数；没有配额决策日志或日聚合。

目标方案的核心不是“再加一个进程内计数器”，而是：

> **所有 `keySource=byok` 请求，在进入上游 Provider 之前，统一经过一个以 `userId` 为键、Redis 原子执行的准入闸门；平台路径完全不变。**

---

## 1. 审计范围与基线

只读检查：

- 限流：`src/app.ts`、`src/modules/auth.ts`、`src/modules/media.ts`。
- 并发：`src/core/channel/concurrency.ts`、`src/modules/generate.ts`、`src/core/channel/executor.ts`、`src/modules/tasks.ts`。
- 上游边界：`src/core/channel/channel-fetch.ts`、`src/core/byok/executor.ts`、`src/env.ts`。
- 任务：`src/modules/tasks.ts`、`src/db.ts` 的 `tasks` 表。
- 计费/套餐：`src/modules/billing.ts`、`src/modules/admin.ts`、`src/modules/points.ts`、`src/modules/point-shop.ts`、`src/seed.ts`。
- BYOK 日志：`src/core/byok/usage.ts`、`src/core/byok/executor.ts`、`src/modules/byok.ts`。
- 部署：`package.json`、`README.md`、`src/db.ts`。

未执行任何写操作或迁移。

---

## 2. 当前资源控制架构

### 2.1 请求路径

```
客户端
  │
  ▼
Fastify 全局限流（@fastify/rate-limit，按 IP，进程内，240/min）
  │
  ▼
onRequest：CORS / 安全头 / attachUser
  │
  ▼
preHandler：CSRF + requireUser
  │
  ├─ /api/chat、/api/chat/stream
  │    └─ BYOK：resolveUserKey → decrypt → byokBuffered/byokStream → adapter → 上游
  │
  ├─ /api/generate/:endpoint（image-generations / image-edits / audio-speech / embeddings）
  │    ├─ acquireSlot(userId)：进程内 Map，默认 3
  │    ├─ BYOK：byokBuffered → adapter → 上游
  │    └─ PLATFORM：reserve → executor → settle
  │
  └─ /api/generate/video-generations
       ├─ activeTaskCount(userId)：DB 查询，默认 3
       ├─ PLATFORM：reserve → 创建上游任务 → tasks 表 → worker 轮询
       └─ BYOK：直接 400 byok_video_unsupported（本期不做）
```

### 2.2 关键控制点

| 控制点 | 位置 | 现状 | 是否共享 |
|---|---|---|---|
| 全局限流 | `app.ts:45` | 240/min，按 IP，`@fastify/rate-limit` 默认内存 store | 否，进程内 |
| 登录/注册/媒体签名限流 | `auth.ts:111/165/196/240/273`、`media.ts:81` | 路由级固定窗口 | 否，进程内 |
| 同步生成用户并发 | `generate.ts:41-55` | `Map<userId, number>`，默认 `MAX_CONCURRENT_PER_USER=3` | 否，进程内 |
| 平台渠道并发 | `channel/concurrency.ts` | `Map<channelId, number>` | 否，进程内 |
| 视频任务用户并发 | `tasks.ts:66-71` | `COUNT(*) tasks WHERE status IN (...)` | 是，DB（但 SQLite 单实例） |
| 上游总超时 | `channel-fetch.ts:142-143,239-242` | `timeoutMs` 默认 120s，建连 10s；socket 超时是**空闲超时** | — |
| 上游响应体 | `channel-fetch.ts:193-225` | 同步/流式都限制 `MAX_UPSTREAM_BYTES`（32MB） | — |
| 请求体 | `app.ts:38,41-53`、`generate.ts:85-88` | 全局 1MB；生成路由 200MB；multipart 200MB/6 文件 | — |
| 流式连接 | `chat.ts` / `byok/executor.ts` | 无连接数限制；`byokStream.release` 是 `() => undefined` | 否 |
| BYOK 超时 | `byok/executor.ts:91-92` | 固定 120s / 10s，无用户计划 | — |
| BYOK 响应体 | `byok/executor.ts:258` | 固定 32MB | — |

### 2.3 Redis / 多实例

- `package.json` 没有 Redis 客户端依赖；`env.ts` 没有 Redis 配置。
- `core/channel/concurrency.ts` 注释明确写着“单实例部署下足够；多实例时需要换成 Redis 计数器”。
- `db.ts` 注释明确：SQLite 单写锁，适合单实例；多实例按 `BACKEND_PLAN.md` D5 换 Postgres。
- 因此当前**不具备多实例共享限流/并发计数能力**。即使加 Redis，SQLite 本身也不适合多实例共享写。

---

## 3. 现有能力与缺失能力

| 能力 | 现状 | 结论 |
|---|---|---|
| 全局 QPS/分钟限流 | 有，按 IP，240/min | 只能防单 IP 粗暴刷，不是用户级 |
| 用户级 QPS | 无 | **缺失** |
| 用户级日请求次数 | 无 | **缺失** |
| 用户级总并发 | 仅同步生成 `Map`，默认 3 | 仅部分、仅单实例 |
| 渠道级并发 | 进程内 `Map` | 多实例失效 |
| 流式并发/连接数 | 无 | **缺失** |
| 图片日配额/并发 | 无 | **缺失** |
| 音频日配额/并发 | 无 | **缺失** |
| 单请求超时（按用户） | 固定 env | **缺失** |
| 最大请求体（按用户） | 全局/路由固定 | **缺失** |
| 最大响应体（按用户） | 固定 env | **缺失** |
| 配额拒绝统一错误码 | 无；全局限流落到 `bad_request` | **缺失** |
| 配额日志/日聚合 | 无；只有 usage/route 日志 | **缺失** |
| 用户套餐/资源计划 | 无；只有充值套餐 | **缺失** |
| 管理员调资源配额 | 无；只能调余额/积分 | **缺失** |
| Redis 共享计数 | 未接入 | **缺失** |
| 多实例任务租约 | 单进程 worker + SQLite lease | 不可靠，需改造 |
| BYOK 不扣平台额度 | 已实现 | 保持 |
| 平台计费不变 | 已实现 | 保持 |

---

## 4. 关键流程审计

### 4.1 全局限流不是用户限流

`app.ts` 的限流键默认是 IP。`attachUser` 在 `onRequest` 中执行，但 rate-limit 插件注册在它之前/独立执行；限流时用户身份通常还没进入键。结果是：

- 同一 NAT/公司出口的用户共享 240/min；
- 用户换 IP、换代理即可绕过；
- 拒绝由插件抛出，落到全局错误处理器的 `bad_request`（`app.ts` 对 4xx 非 ApiError 返回 `bad_request`），不是稳定的配额错误码。

### 4.2 并发控制是进程内 Map

`generate.ts`：

```ts
const inFlight = new Map<number, number>();
function acquireSlot(userId) {
  const current = inFlight.get(userId) ?? 0;
  if (current >= env.limits.maxConcurrentPerUser) throw ...
  inFlight.set(userId, current + 1);
}
```

问题：

- 只在同步生成接口调用；对话/流式/BYOK 语音没有；
- 进程重启归零；多实例各算各的；
- `acquireSlot` 在 BYOK 分支之前执行，未来接 BYOK 配额会与旧计数重复。

`core/channel/concurrency.ts` 同理，按渠道 ID 的进程内计数；多实例下每个实例都能各自放行到 `max_concurrency`。

### 4.3 Redis 未接入

- 无 Redis 依赖、无 `LIHUO_REDIS_URL`、无限流 store 配置。
- 当前 `@fastify/rate-limit` 使用默认内存 store；多进程/多容器不共享。
- 视频任务 `activeTaskCount` 查 DB，理论上跨实例可共享，但 SQLite 文件通常不共享；且 worker 的 lease 更新不是原子 claim，多实例可能重复轮询同一任务。

### 4.4 图片/音频流程

当前图片/音频是**同步**的：

- `generate.ts` 的 `SYNC_ENDPOINTS`：`image-generations`、`image-edits`、`audio-speech`、`embeddings`。
- 请求进入路由后：
  1. 校验模型/参数；
  2. `acquireSlot(userId)`（进程内，默认 3）；
  3. BYOK 分支 `byokBuffered` 或平台分支 `reserve/executor`；
  4. 直接返回 JSON/二进制；
  5. `finally releaseSlot`。
- 没有 `tasks` 行、没有排队、没有 worker、没有“任务状态”。

视频是唯一的异步任务：

- `tasks` 表状态 `queued → running → succeeded | failed | canceled`；
- 实际上创建即 `running`，`queued` 目前未使用；
- worker 每 2s 轮询，lease 5s，最多 5 次，15 分钟 TTL；
- 取消 `cancel_requested → canceled`，失败/取消退款；
- BYOK 视频当前明确拒绝。

因此“图片/音频任务配额”需要先定义语义：

- **方案 A（推荐本期）**：把它们当作“同步请求配额”，在准入时占用日配额/并发，响应/异常/超时/客户端断开时释放；不引入队列。
- **方案 B（后续）**：新增 `byok_jobs` 表与 worker，状态 `queued/running/succeeded/failed/canceled/timed_out`；配额覆盖创建、执行、失败、取消、超时。工作量明显更大，且当前产品没有图片/音频异步需求。

### 4.5 上游超时与响应体

`channel-fetch.ts`：

- `timeoutMs` 默认 120s，`connectTimeoutMs` 10s；
- `req.setTimeout(timeoutMs)` 是 socket **空闲**超时，不是总时长；流式持续有数据时不会触发；
- 同步响应最多 `maxUpstreamBytes`（32MB）；
- 流式响应用 Transform 统计总字节，超过 32MB 中断；
- 没有“最大流时长”“空闲断开”“最大流连接数”。

BYOK 执行器：

- `byokSyntheticChannel` 固定 `env.byok.requestTimeoutMs` / `connectTimeoutMs`；
- `byokBuffered` 固定 `env.limits.maxUpstreamBytes`；
- `byokStream` 的 `release` 是空实现，无法做连接租约。

### 4.6 用户套餐、额度、计费、管理员配置

- `users.quota_cents`：平台余额（分）；`users.points`：积分。
- `model_prices` / `generation_prices`：平台售价。
- `point_packages`：充值套餐（积分+赠送），不是资源套餐。
- `point_orders`：充值订单。
- `admin.ts`：`POST /api/admin/users/:id/credit` 调余额；`POST /api/admin/users/:id/points` 调积分；没有资源计划。
- `DAILY_COST_CAP_CENTS`：全局环境变量，只在 `reserve()` 里检查，只影响平台预扣；BYOK 不调用 `reserve`，所以不受它约束。
- 运行时没有“系统设置”表；管理端设置页只读展示。

### 4.7 BYOK 日志与用量

- `usage_records`：`key_source='byok'`、`byok_key_id`、`model`、`endpoint`、`status`、tokens、`error`、时间；`cost_cents=0`、`upstream_cost_micros=0`。
- `route_decisions`：`key_source='byok'`、`byok_key_id`、`reason='byok'`、`channel_id=NULL`、`candidates='[]'`。
- `user_api_keys`：`call_count`、`fail_count`、`last_*`。
- `audit_logs`：Key/渠道/自定义模型的写操作；不记录 Key 明文。
- 没有：配额决策日志、日聚合、QPS/并发拒绝记录。

---

## 5. 问题清单

### P0（必须先解决）

| ID | 问题 | 证据 | 影响 |
|---|---|---|---|
| P0-1 | BYOK 没有用户级 QPS/日配额 | 全局限流按 IP；BYOK 分支无准入 | 换 IP/换模型即可无限调用用户自己的 Key；平台资源被滥用 |
| P0-2 | BYOK 并发只靠进程内 Map 且只覆盖同步生成 | `generate.ts:41-55`；chat/stream 无 | 多实例失效；流式可无限开连接 |
| P0-3 | Redis 未接入 | `package.json`；`channel/concurrency.ts` 注释 | 无法做多实例共享计数 |
| P0-4 | 没有统一的配额拒绝错误码 | 全局限流落到 `bad_request` | 前端无法区分“限流/配额/上游错误” |
| P0-5 | 图片/音频没有任务/请求配额 | 同步路径只有进程内 slot | 用户可无限生成图片/语音，不占平台额度 |
| P0-6 | 流式连接无租约、`release` 为空 | `byok/executor.ts:406` | 流式连接数不可控，客户端断开不释放 |

### P1（设计必须覆盖）

| ID | 问题 | 证据 | 影响 |
|---|---|---|---|
| P1-7 | 请求体限制按路由固定，不能按用户计划 | `app.ts:38`、`generate.ts:85-88` | 免费用户可提交 200MB 图片请求 |
| P1-8 | 响应体/超时固定，不能按用户计划 | `byok/executor.ts:91-92,258` | 大响应/长请求占用资源 |
| P1-9 | 用户计划/资源套餐不存在 | `users`、`point_packages` | 无法做分级配额、管理员调整 |
| P1-10 | 配额无日志/日聚合 | `usage_records` 只有调用记录 | 无法审计拒绝、无法做用量看板 |
| P1-11 | 平台渠道并发也是进程内 | `channel/concurrency.ts` | 多实例下渠道超卖 |
| P1-12 | 任务 worker 非原子 claim | `tasks.ts:102-108` | 多实例可能重复轮询/重复结算 |
| P1-13 | 全局限流按 IP 与用户级配额冲突 | `app.ts:45` | NAT 用户互相影响；错误码不统一 |
| P1-14 | `acquireSlot` 在 BYOK 分支前执行 | `generate.ts:128` | 新 BYOK 配额会与旧并发重复计数 |

### P2（体验/运维）

| ID | 问题 | 影响 |
|---|---|---|
| P2-15 | 没有用户可见的配额/用量接口 | 用户不知道为什么被拒 |
| P2-16 | 没有管理员配额页面 | 只能改环境变量/重启 |
| P2-17 | Redis 故障策略未定义 | 可能 fail-open 被刷或 fail-closed 全站不可用 |
| P2-18 | 配额日志保留/清理未定义 | 长期增长 |
| P2-19 | 时区/日切未定义 | 跨时区用户日配额重置不一致 |
| P2-20 | 图片/音频“任务”语义未定义 | 无法判断是否需要队列 |

---

## 6. 目标架构原则

1. **只认 userId**：所有 BYOK 配额键以 `userId` 为主，不以 IP、模型、渠道、Key ID 为键；换模型/渠道/Key 不重置。
2. **先配额、后上游**：配额检查必须在上游 DNS/建连/请求之前完成；拒绝时不能产生上游调用。
3. **原子准入**：QPS、日次数、并发、图片/音频、流式租约一次性在 Redis Lua 中检查并提交；不能出现“扣了日配额但并发失败”的半状态。
4. **计费隔离**：BYOK 分支不调用 `reserve/settle`，不扣平台额度；平台分支完全沿用现有计费。
5. **多实例共享**：计数/租约在 Redis；生产多实例必须有 Redis；SQLite 不作为多实例共享存储。
6. **失败关闭**：Redis 不可用时 BYOK 返回 `503 byok_quota_unavailable`，平台渠道不受影响；避免 fail-open 被刷。
7. **可识别**：所有 BYOK 配额拒绝统一 `byok_quota_exceeded`，用 `details.dimension` 区分；请求体/响应体/超时用独立错误码。
8. **日志最小化**：配额日志只记录 userId、维度、limit、observed、endpoint、model_id、request_id；不记录 Key、请求体、响应体、Prompt。

---

## 7. 推荐数据结构

> 以下为建议 DDL，本轮不执行。金额/时间沿用现有约定：整数、Unix 秒。

### 7.1 配额计划

```sql
CREATE TABLE IF NOT EXISTS byok_quota_plans (
  id                         TEXT PRIMARY KEY,      -- byok-free / byok-pro
  name                       TEXT NOT NULL,
  description                TEXT NOT NULL DEFAULT '',
  enabled                    INTEGER NOT NULL DEFAULT 1,
  is_default                 INTEGER NOT NULL DEFAULT 0,

  qps                        INTEGER NOT NULL,      -- 每秒补充令牌数
  burst                      INTEGER NOT NULL,      -- 令牌桶容量
  max_concurrent             INTEGER NOT NULL,      -- 全部 BYOK 在途
  daily_requests             INTEGER NOT NULL,      -- 每日总请求
  request_timeout_ms         INTEGER NOT NULL,
  max_request_bytes          INTEGER NOT NULL,
  max_response_bytes         INTEGER NOT NULL,

  image_daily                INTEGER NOT NULL,
  image_concurrent           INTEGER NOT NULL,
  audio_daily                INTEGER NOT NULL,
  audio_concurrent           INTEGER NOT NULL,

  stream_concurrent          INTEGER NOT NULL,
  stream_max_duration_ms     INTEGER NOT NULL,
  stream_idle_timeout_ms     INTEGER NOT NULL,

  created_at                 INTEGER NOT NULL,
  updated_at                 INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_byok_plan_default
  ON byok_quota_plans(is_default) WHERE is_default = 1;
```

约束建议：

- `qps/burst/max_concurrent/daily_requests` 等必须为正整数；`-1` 表示不限（仅管理员可设）。
- `0` 表示禁止该维度（例如 `image_daily=0` 关闭图片）。
- `max_request_bytes` / `max_response_bytes` 不得超过全局硬上限。
- `stream_*` 必须小于等于总并发/总超时的合理值，应用层校验。

### 7.2 用户计划与覆盖

```sql
ALTER TABLE users ADD COLUMN byok_quota_plan_id TEXT;
ALTER TABLE users ADD COLUMN byok_quota_overrides TEXT NOT NULL DEFAULT '{}';
```

- `byok_quota_plan_id` 为空时使用 `is_default=1` 的计划；不需要给存量用户回填。
- `byok_quota_overrides` 是 JSON，只允许覆盖白名单字段；管理员设置时校验、审计。
- 如需保留历史，另建 `byok_quota_assignments`（user_id、plan_id、overrides、有效起止、operator、created_at）；本期不必。

### 7.3 日用量镜像

```sql
CREATE TABLE IF NOT EXISTS byok_quota_usage_daily (
  user_id          INTEGER NOT NULL,
  day              INTEGER NOT NULL,   -- YYYYMMDD（UTC）
  requests         INTEGER NOT NULL DEFAULT 0,
  chat_requests    INTEGER NOT NULL DEFAULT 0,
  image_requests   INTEGER NOT NULL DEFAULT 0,
  audio_requests   INTEGER NOT NULL DEFAULT 0,
  stream_requests  INTEGER NOT NULL DEFAULT 0,
  rejected         INTEGER NOT NULL DEFAULT 0,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);
```

用途：报表、审计、Redis 丢失后的日计数重建；**不作为请求路径的强一致计数**（Redis 是权威）。

### 7.4 配额事件（可选，建议只记拒绝）

```sql
CREATE TABLE IF NOT EXISTS byok_quota_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id    TEXT,
  user_id       INTEGER NOT NULL,
  dimension     TEXT NOT NULL,   -- qps|concurrent|daily|image|audio|stream|body|response|timeout
  outcome       TEXT NOT NULL,   -- allowed|rejected|released|timeout
  limit_value   INTEGER,
  observed      INTEGER,
  endpoint      TEXT NOT NULL,
  model_id      TEXT,
  model_source  TEXT,            -- platform|user
  retry_after   INTEGER,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_byok_quota_events_user
  ON byok_quota_events(user_id, created_at DESC);
```

只记元数据；禁止写 Key、Prompt、请求体、响应体、上游 Authorization。

### 7.5 图片/音频队列（可选，非本期）

如果产品要求“排队/取消/超时”语义，再建：

```sql
CREATE TABLE IF NOT EXISTS byok_jobs (
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL,
  type          TEXT NOT NULL,       -- image|audio
  status        TEXT NOT NULL,       -- queued|running|succeeded|failed|canceled|timed_out
  model_id      TEXT NOT NULL,
  endpoint      TEXT NOT NULL,
  request       TEXT,                -- 不含 Key；是否存 prompt 需单独确认
  lease_until   INTEGER,
  usage_record_id INTEGER,
  error_code    TEXT,
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  finished_at   INTEGER
);
```

本期建议不建：图片/音频仍是同步请求，配额按“准入 + 并发租约”即可覆盖创建/执行/成功/失败/超时/客户端断开；队列是另一阶段。

---

## 8. 配额计算与并发控制方案

### 8.1 维度与计数键

| 维度 | 计数键 | 说明 |
|---|---|---|
| 用户 QPS | `byok:tb:u:{userId}` | Token bucket：tokens、lastRefill |
| 全局 QPS | `byok:tb:g` | 保护上游/网关 |
| 用户日总次数 | `byok:day:u:{userId}:{day}` | Hash `total/chat/image/audio/stream` |
| 全局日次数 | `byok:day:g:{day}` | 保护整体容量 |
| 用户总并发 | `byok:lease:u:{userId}:all` | ZSET，member=leaseId，score=expireAt |
| 用户图片并发 | `byok:lease:u:{userId}:image` | 同上 |
| 用户音频并发 | `byok:lease:u:{userId}:audio` | 同上 |
| 用户流并发 | `byok:lease:u:{userId}:stream` | 同上 |
| 全局对应并发 | `byok:lease:g:{dimension}` | 同上 |
| 计划缓存 | `byok:plan:u:{userId}` | TTL 60s；管理员变更 DEL |

`day` 使用 UTC `YYYYMMDD`；`resetAt` 为下一个 UTC 零点。若产品要求北京时间日切，改为 `Asia/Shanghai`，但必须与 `spentTodayCents`/报表统一，不能混用。

全局保护与用户计划是两层，不是一套数值：

| 层级 | QPS | 并发 | 日次数 | 图片/音频 | 流并发 | 说明 |
|---|---|---|---|---|---|---|
| 用户级 | plan.qps / burst | plan.max_concurrent | plan.daily_requests | plan.image/audio_* | plan.stream_concurrent | 管理员可覆盖 |
| 全局级 | `GLOBAL_BYOK_QPS` | `GLOBAL_BYOK_CONCURRENT` | `GLOBAL_BYOK_DAILY` | `GLOBAL_BYOK_IMAGE/AUDIO_DAILY` | `GLOBAL_BYOK_STREAM` | 运维环境配置，所有用户共享 |

全局值是硬上限，用户 plan/override 不得超过全局值；校验在管理员保存计划时执行。全局拒绝返回同样的 `byok_quota_exceeded`，`details.dimension` 用 `global_*` 前缀；面向普通用户时可不返回全局 `limit` 具体数值，只给 `retryAfter`。

### 8.2 准入算法

```
admitByok(userId, endpoint, category, plan, contentLength):
  1. 检查请求体：
       contentLength > plan.maxRequestBytes → 413 byok_payload_too_large
  2. Redis Lua（一次原子执行）：
       now = redis TIME
       prune expired leases (user/global)
       check user token bucket (qps/burst)      → dimension=qps
       check global token bucket               → dimension=global_qps
       check user daily total + category        → dimension=daily/image/audio/stream
       check global daily total + category      → dimension=global_daily
       check user total concurrency             → dimension=concurrent
       check user category concurrency          → dimension=image/audio/stream
       check global total/category concurrency  → dimension=global_concurrent
       if any fail: return {allowed:false, dimension, limit, observed, retryAfter, resetAt}
       commit: refill/consume tokens, HINCRBY daily, ZADD lease(s)
       return {allowed:true, leaseId, timeoutMs, maxResponseBytes, resetAt}
  3. 执行业务：
       byokBuffered / byokStream with plan timeout + maxResponseBytes
  4. finally：
       release lease（Lua ZREM user/global；幂等）
       写 usage_records（原有）+ quota_events（拒绝/超时建议写）
```

关键点：

- **失败不产生半计数**：Lua 先检查后提交；任何维度失败都不增加日计数/令牌。
- **模型/渠道切换无效**：键只有 `userId`，不含 model/channel/key。
- **重复请求**：每次准入都消耗 QPS/日配额；即使同一个 `Idempotency-Key` 重复提交，也不会因为换 ID 绕过。当前 BYOK 没有幂等缓存，重复请求本来就会重新调用上游。
- **平台路径**：不调用 `admitByok`，继续 `reserve/settle`；`keySource=platform` 不能使用 BYOK 配额。

### 8.3 并发租约

使用 Redis ZSET，而不是简单 `INCR/DECR`：

- member = `leaseId`（UUID），score = `expireAt`；
- 准入时 `ZREMRANGEBYSCORE` 清理过期，`ZCARD` 检查上限，`ZADD`；
- 释放时 `ZREM`，重复释放无副作用；
- 长请求/流式每 `min(30s, ttl/3)` 心跳 `ZADD` 更新 score；
- 进程崩溃后租约自然过期，不会永久占位；
- 全局和用户各一份 ZSET；总并发/分类并发分别检查。

这样覆盖：

- 图片/音频同步请求：响应、异常、超时、客户端断开都 `finally` 释放；
- 流式：连接建立时租约，`raw.on("close")` / 上游结束 / 错误时释放；`byokStream` 必须返回真实 `release`（当前是空实现）；
- 未来队列任务：worker 领取时租约，状态迁移到终态时释放；`lease_until` 与 Redis 租约双保险。

状态与计数规则（同步图片/音频按“请求”映射，未来队列按“任务”映射）：

| 阶段 | 租约/并发 | 日计数 | 说明 |
|---|---|---|---|
| 准入 `admitted` | 获取 | +1（total + 分类） | 在调用上游之前完成 |
| 执行 `running` | 持有，心跳续期 | 不变 | 超时/断开仍释放 |
| 成功 `succeeded` | 释放 | 保留 | 不扣平台额度 |
| 失败 `failed` | 释放 | 保留 | 防止用失败请求刷配额 |
| 超时 `timed_out` | 释放 | 保留 | 504 `byok_timeout` |
| 客户端断开 `aborted` | 释放 | 保留 | `finally`/`close` 触发 |
| 取消 `canceled`（队列） | 释放 | 保留（可配置退回） | 需产品确认是否退回日计数 |
| 拒绝 `rejected` | 不获取 | 不增加 | Lua 未提交，无半状态 |

### 8.4 超时与响应体

- `request_timeout_ms`：总时长，不是 socket 空闲；用 `AbortController` + 定时器，超时主动 abort 上游请求。
- `stream_idle_timeout_ms`：收到数据就重置的空闲定时器；无数据超时断开。
- `stream_max_duration_ms`：从建连开始的总时长硬上限。
- `max_request_bytes`：`preParsing` 校验 `content-length`；无 content-length 时用计数 Transform 在解析阶段中断。Fastify 的 `bodyLimit` 是路由静态值，不能直接按用户动态改；全局硬上限保留，计划上限必须 ≤ 全局。
- `max_response_bytes`：传给 `fetchUpstream` / `streamUpstream` 的 `maxBytes`；流式超限 abort 并释放租约。
- 错误码：超时 `504 byok_timeout`；响应超限 `502 byok_response_too_large`；请求超限 `413 byok_payload_too_large`。

### 8.5 错误码

统一拒绝：

```json
HTTP 429
{
  "ok": false,
  "error": {
    "code": "byok_quota_exceeded",
    "message": "BYOK 资源配额已用完（每日请求次数）",
    "details": {
      "dimension": "daily_requests",
      "limit": 300,
      "observed": 300,
      "retryAfterSeconds": 3600,
      "resetAt": 1795094400
    },
    "request_id": "req-..."
  }
}
```

| 场景 | HTTP | code |
|---|---|---|
| QPS/日次数/并发/图片/音频/流并发 | 429 | `byok_quota_exceeded`（details.dimension 区分） |
| 请求体超限 | 413 | `byok_payload_too_large` |
| 响应体超限 | 502 | `byok_response_too_large` |
| 上游/总超时 | 504 | `byok_timeout` |
| Redis/配额服务不可用 | 503 | `byok_quota_unavailable` |
| 平台余额/日消费上限 | 保持现状 | `insufficient_balance` / `daily_cap_exceeded` |

平台路径的错误码不要改，避免影响现有前端和账单。

---

## 9. 多实例部署方案

### 9.1 推荐拓扑

```
负载均衡
  ├─ app-1 ─┐
  ├─ app-2 ─┼─ Redis（配额权威：Token Bucket / 日计数 / ZSET 租约）
  └─ app-N ─┘
        │
        └─ Postgres（用户、账单、用量、任务、配额配置）
```

**关键结论：只加 Redis 不能解决多实例问题。** 当前 SQLite 是本地文件、单写锁，多个容器不能安全共享。要让多实例成立，必须同时把主数据库切到 Postgres；Redis 只负责高频计数/租约。

### 9.2 Redis 要求

- 客户端：新增 `ioredis` 或 `redis`（推荐 `ioredis`，支持 Lua、Sentinel/Cluster）。
- 配置：`LIHUO_REDIS_URL`、`LIHUO_REDIS_KEY_PREFIX`、`LIHUO_INSTANCE_COUNT`。
- 持久化：AOF `everysec`；配额计数允许在极端故障后从 DB 日镜像重建。
- 单实例/开发：可用 `LIHUO_BYOK_QUOTA_DRIVER=memory` 回退；生产 `LIHUO_INSTANCE_COUNT>1` 时启动校验必须要求 Redis，否则拒绝启动。
- 故障策略：BYOK 配额 fail-closed（503），平台路径不受影响；不建议 fail-open。
- 时钟：Lua 内使用 Redis `TIME`，避免多实例系统时钟漂移；日键用 UTC。
- Key 过期：QPS 桶/租约短 TTL；日计数保留 2 天；计划缓存 60s。
- Redis Cluster：早期用单主；若上 Cluster，所有配额 key 使用同一 hash tag（如 `{byok}`）保证 Lua 单 slot，但会形成热点；更大规模再按 userId 分片并接受全局计数最终一致。**不要在 Cluster 中跨 slot 执行多 key Lua。**

### 9.3 数据库

- 多实例前先按 `BACKEND_PLAN.md` D5 迁移到 Postgres；`db.ts` 的 `DatabaseSync` 不是共享数据库抽象，需要换驱动/查询层。
- 任务 worker：当前 `UPDATE tasks SET lease_until = ... WHERE id = ?` 不是原子 claim；Postgres 用 `UPDATE ... WHERE status='running' AND lease_until <= now() ... RETURNING` 或 `SELECT ... FOR UPDATE SKIP LOCKED`，避免多实例重复轮询。
- 渠道并发：如果多实例继续使用 `channel.max_concurrency`，同样要迁到 Redis ZSET/租约；否则平台渠道会超卖。

### 9.4 单实例过渡

- 单实例可先接 Redis 但不强制；`driver=memory` 仅用于本地/测试，不能作为生产多实例方案。
- 上线顺序：先 Redis（shadow）→ 单实例 enforce → Postgres → 多实例。
- 不建议在 SQLite 上直接跑两个 app 容器共享同一 db 文件（网络文件系统锁不可靠）。

---

## 10. 管理员配置与用户套餐关联

### 10.1 解析优先级

```
用户 overrides > 用户 plan > 默认 plan > 全局硬上限
```

- 默认 plan：`is_default=1`，启动时 seed 一个 `byok-default`。
- 用户未分配 → 默认 plan；不需要回填所有用户。
- 管理员可给单个用户设置 plan/overrides；overrides 只允许白名单字段（qps、daily_requests、image_daily 等），并校验 ≤ 全局硬上限。
- 变更立即生效：更新 DB + `DEL byok:plan:u:{userId}`；其他实例下次读取缓存时拿到新值。
- 所有变更写 `audit_logs`（旧值/新值/操作人/原因）。

### 10.2 与充值套餐的关系

- `point_packages` 是积分充值，不是资源套餐；**不要**把积分余额当作 BYOK 配额。
- 如果未来要把“购买套餐”与 BYOK 计划绑定，可在 `point_packages` 增加 `byok_quota_plan_id`/`duration_days`，支付成功后写 `byok_quota_assignments`；本期只做管理员分配，不改充值链路。
- `users.quota_cents` 仍只影响平台模型计费；BYOK 配额独立，两者不能互相抵扣。

### 10.3 管理接口建议

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/byok-quota/plans` | 计划列表 |
| POST | `/api/admin/byok-quota/plans` | 新建计划 |
| PATCH | `/api/admin/byok-quota/plans/:id` | 修改（受全局上限约束） |
| DELETE | `/api/admin/byok-quota/plans/:id` | 禁用/删除（有用户引用时拒绝） |
| GET | `/api/admin/users/:id/byok-quota` | 当前计划、overrides、今日用量 |
| PUT | `/api/admin/users/:id/byok-quota` | 分配计划/覆盖，写审计 |
| GET | `/api/admin/byok-quota/usage?userId=&from=&to=` | 日用量报表 |

用户接口：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/me/byok-quota` | 计划、限额、今日用量、并发、resetAt |
| GET | `/api/me/byok-quota/events?limit=` | 最近拒绝/超时记录（可选，不含敏感内容） |

---

## 11. API 与前端建议

### 11.1 用户配额接口

```jsonc
GET /api/me/byok-quota
{
  "plan": { "id": "byok-default", "name": "基础 BYOK" },
  "limits": {
    "qps": 2,
    "burst": 4,
    "maxConcurrent": 2,
    "dailyRequests": 300,
    "requestTimeoutMs": 120000,
    "maxRequestBytes": 10485760,
    "maxResponseBytes": 33554432,
    "imageDaily": 30,
    "imageConcurrent": 1,
    "audioDaily": 30,
    "audioConcurrent": 1,
    "streamConcurrent": 1,
    "streamMaxDurationMs": 300000,
    "streamIdleTimeoutMs": 60000
  },
  "usage": {
    "day": 20261119,
    "requests": 12,
    "chat": 8,
    "image": 3,
    "audio": 1,
    "stream": 2,
    "concurrent": 1,
    "streams": 0
  },
  "resetAt": 1795132800
}
```

### 11.2 前端

- 配置 → 渠道 → BYOK 区增加“资源配额”卡片：计划名、今日请求/图片/音频、并发、重置时间；接近上限时提示。
- 调用失败时按 `byok_quota_exceeded.details.dimension` 显示具体原因（QPS/日次数/并发/图片/音频/流），不要只显示“请求失败”。
- 管理端：
  - 系统设置 → “BYOK 配额计划”表格（新建/编辑/启停）。
  - 用户管理 → 用户详情抽屉增加“BYOK 配额”页签（分配计划、覆盖字段、查看今日用量）。
- 不改 Studio/Drama；不改画布节点交互。

---

## 12. 数据迁移与兼容

### 12.1 迁移步骤

1. **加表/加列**（幂等）：
   - `byok_quota_plans`
   - `users.byok_quota_plan_id`、`users.byok_quota_overrides`
   - `byok_quota_usage_daily`
   - 可选 `byok_quota_events`、`byok_jobs`
2. **seed 默认计划**：启动时若不存在 `byok-default` 且无 default，则插入；已有用户不写 `byok_quota_plan_id`，解析时回退默认。
3. **shadow 模式**：`LIHUO_BYOK_QUOTA_ENFORCE=false`，只计算/记录“将会拒绝”的事件，不拦截；跑 1–2 天观察误伤。
4. **enforce**：置 true；默认计划生效；管理员可按用户覆盖。
5. **Redis 上线**：先单实例 enforce，再接 Postgres/多实例；生产多实例启动校验 Redis。

### 12.2 兼容性

- `users.quota_cents`、`points`、`model_prices`、`generation_prices`、`usage_records`、`tasks` 全部不改语义。
- 现有 BYOK 调用不需要迁移；`key_source`/`byok_key_id` 已存在。
- 现有平台渠道/本地渠道/自定义模型不改。
- 日计数从部署当天开始，不回溯历史；历史用量仍可从 `usage_records` 查询。
- Redis key 无历史数据，不需要迁移。
- 回滚：`LIHUO_BYOK_QUOTA_ENFORCE=false` 即可恢复当前行为；表和 Redis key 保留，不删除。

### 12.3 迁移风险

- SQLite `ALTER TABLE users ADD COLUMN ... DEFAULT '{}'` 对存量安全；`byok_quota_plan_id` 可空。
- 多实例前必须换 Postgres；否则 Redis 配额正确但 DB 账单/任务仍可能冲突。
- 默认计划值一旦上线会影响所有未分配用户；先 shadow，确认阈值后再 enforce。

---

## 13. 测试方案

### 13.1 单元测试

| 用例 | 断言 |
|---|---|
| Token bucket | 突发到 burst 后拒绝；按 qps 恢复；retryAfter 正确 |
| 日计数 | 同日累加；跨日重置；UTC 日键正确 |
| 计划优先级 | override > plan > default；非法 override 被拒 |
| 租约 | 超过 maxConcurrent 拒绝；释放后可再入；重复释放无副作用；过期自动清理 |
| 分类并发 | image/audio/stream 各自限制；总并发仍生效 |
| 错误映射 | 每个 dimension 返回 `byok_quota_exceeded` + 正确 details |
| 零/负值 | 0=禁止；-1=不限；负值/超大值校验 |

### 13.2 集成测试（单实例 + Redis）

| # | 场景 | 期望 |
|---|---|---|
| 1 | 用户连续突发超过 qps | 429 `byok_quota_exceeded` dimension=qps；等待后恢复 |
| 2 | 持有上游慢请求，超过 maxConcurrent | 第 N+1 个 429；释放后恢复 |
| 3 | 同一用户切换模型/渠道/Key 重复请求 | 共享同一配额，不能绕过 |
| 4 | 使用 `apiKeyId` 兼容别名 | 与 `byokChannelId` 共享配额 |
| 5 | 日总次数/图片/音频分别耗尽 | 对应 dimension 拒绝；其他维度不受影响 |
| 6 | 流式并发达到上限 | 新流 429；断开/结束后释放 |
| 7 | 流式空闲/总时长超时 | 504 `byok_timeout`；租约释放；上游 abort |
| 8 | 请求体超过计划上限 | 413，上游 mock 未被调用 |
| 9 | 响应体超过计划上限 | 502，租约释放，无平台扣费 |
| 10 | 图片/音频成功/失败/超时/客户端断开 | 日计数消耗、并发释放；不扣平台额度 |
| 11 | 平台调用 | 不消耗 BYOK 配额；正常 reserve/settle |
| 12 | BYOK 调用 | `cost=0`，无 `reserve`，usage `key_source=byok` |
| 13 | 管理员分配计划/覆盖 | 下一次请求生效；审计记录 |
| 14 | Redis 不可用 | BYOK 503 `byok_quota_unavailable`；平台仍可用 |
| 15 | 配额事件/日志 | 不含 Key、Prompt、请求体、响应体 |
| 16 | 跨用户 | A 的配额/用量不影响 B；B 看不到 A 的配额事件 |

### 13.3 多实例测试（需要 Redis + 两个 app 实例）

- 两个实例同时发请求，用户总并发/全局 QPS 不超限；
- 杀死一个实例，其租约在 TTL 后释放，另一个实例可继续；
- 管理员改计划，两个实例缓存都失效；
- Redis 主从切换/短暂不可用：BYOK 503，恢复后自动恢复；
- 任务 worker：两个实例不会重复轮询同一任务（Postgres 原子 claim）。

### 13.4 回归与压力

- 现有 431 项断言全跑（P1-4 已通过）。
- 压测：单用户 qps 2x/10x、全局接近上限；观察 P99、Redis CPU、DB 写入、上游错误。
- 重点验证：BYOK 拒绝不触发平台 `reserve`，平台账单不变；图片/音频拒绝不写入渠道成本表。

---

## 14. 风险与待确认决策

### 14.1 风险

1. **Redis 成为新单点**：必须监控、持久化、故障关闭；否则 BYOK 全不可用。
2. **SQLite 多实例**：仅加 Redis 不够；必须 Postgres；这是部署级前置条件。
3. **动态请求体限制**：Fastify `bodyLimit` 是静态的；需要 `preParsing`/计数流，multipart 还要兼顾 `@fastify/multipart` 全局限制，容易出现绕过或误伤。
4. **流式超时语义**：Node `setTimeout` 是空闲超时，不是总时长；必须显式 `AbortController` + 定时器。
5. **全局限流与用户配额冲突**：现有 IP 限流可能先于 BYOK 闸门返回 `bad_request`；需要提高/改造全局限流或自定义错误。
6. **计数器一致性**：Redis 与 `byok_quota_usage_daily` 可能短暂不一致；以 Redis 为权威，DB 只做报表。
7. **日切时区**：UTC 与北京时间不一致会导致用户困惑；必须统一。
8. **失败请求是否计日配额**：建议计（准入即消耗），否则可用失败请求绕过；需要产品确认。
9. **管理员缓存**：多实例下必须 DEL/发布失效；否则计划变更延迟。
10. **图片/音频“任务”语义**：当前是同步请求；若产品要求排队/取消，需另建 `byok_jobs`，工作量显著增加。
11. **全局配额公平性**：全局 QPS/并发可能被少数用户占满；需要 per-user 限流 + 全局保护双层。
12. **日志合规**：配额事件不能写 Key/Prompt/请求体；需要代码审查与日志脱敏测试。

### 14.2 需要确认的决策

1. **是否接受引入 Redis + Postgres 作为多实例前置条件？** 推荐：是；单实例可先 Redis shadow。
2. **默认计划的具体数值**：建议先给一个保守默认（例如 qps=2、并发=2、日请求=300、图片/音频各 30、流并发=1），上线前由产品确认。
3. **图片/音频是否需要真正异步队列？** 推荐本期按同步请求配额；不做队列。
4. **失败请求是否消耗日配额？** 推荐消耗（准入即计数），并发/流租约在终态释放。
5. **日切时区**：推荐 UTC（与现有 `spentTodayCents` 一致）；若要北京时间，需统一改报表。
6. **Redis 故障策略**：推荐 BYOK fail-closed 503，平台不受影响；是否接受？
7. **全局限流是否改造为按用户键？** 推荐保留 IP 限流做 DoS 外层，BYOK 闸门做用户级；提高 IP 阈值避免先拦截。

---

## 15. 明确不做（本轮）

- 不修改任何源码、数据库、部署配置。
- 不开发 Agent。
- 不开发视频 BYOK；视频仍明确拒绝。
- 不修改 Studio/Drama 或其他会话的前端 WIP。
- 不改变平台模型计费、`reserve/settle`、渠道成本口径。
- 不引入图片/音频异步队列（除非确认采用方案 B）。
- 不把 BYOK 配额与平台余额/积分混用。

---

## 16. 实施顺序建议（确认后）

1. 确认第 14.2 节 7 个决策与默认值。
2. 加表/加列 + 默认计划 seed（不影响现有调用）。
3. Redis 配额服务（Lua/TB/ZSET）+ 单元测试。
4. 接入 BYOK 入口（chat / stream / image / audio），先 shadow。
5. 管理端计划/用户配额接口与页面。
6. 用户配额展示与错误码映射。
7. 单实例 enforce → 回归 431 → Postgres/多实例压测。
8. 验收报告与暂停。

本轮审计到此，未修改代码，等待确认后再实施。
