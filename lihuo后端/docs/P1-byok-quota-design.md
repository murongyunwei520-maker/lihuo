# P1-5 BYOK 资源配额体系 · 正式实施设计

分支：`feature/p1-unified-channels`
基线：`8d42eb8`（P1-4，431 项断言通过）
状态：**已按本设计实施（见 `docs/P1-byok-quota-acceptance.md`）。**

已确认约束：

- 生产多实例：Redis + PostgreSQL；SQLite 仅单实例开发/测试。
- Redis：分布式 QPS、并发、流连接、资源配额。
- PostgreSQL：配额计划、用户分配、日用量、管理配置持久化。
- 默认计划：QPS=5、Burst=10、最大并发=10、每日 2000、图片 100/日、音频 200/日、图片/音频并发=3、流式并发=5、UTC 日切。
- 图片/音频：同步请求配额，不引入异步队列；同时计入每日总量和专项配额；视频 BYOK 继续禁止。
- 计数：通过认证、参数校验、配额检查并正式受理后计入；上游失败/超时/上游限流仍计入；认证/参数/未受理/配额拒绝不计入；原子计数。
- Redis 故障：BYOK 返回 503，禁止降级为无限制本地计数；平台渠道不受影响。
- 保留现有 IP 全局限流；新增 userId 级闸门；不能通过换模型/渠道/Key/重复请求绕过；流式连接必须在建立、结束、异常断开时释放。

---

## 1. 总体架构

```
                     ┌──────────────────────────────┐
                     │  IP 全局限流（保留，外层）     │
                     └──────────────┬───────────────┘
                                    │
                             认证 / CSRF / 参数校验
                                    │
                     ┌──────────────▼───────────────┐
                     │  BYOK 准入闸门（userId）       │
                     │  Redis Lua 原子执行            │
                     │  QPS / 日次数 / 并发 / 流 /    │
                     │  图片 / 音频 / 请求体          │
                     └──────────────┬───────────────┘
                                    │ 允许：返回 lease
                                    ▼
                     ┌──────────────────────────────┐
                     │  Provider Adapter / 上游       │
                     │  按计划注入超时/响应体上限     │
                     └──────────────┬───────────────┘
                                    │ 成功/失败/超时/断开
                                    ▼
                     ┌──────────────────────────────┐
                     │ 释放租约                       │
                     │ usage_records(cost=0)          │
                     │ quota_events（仅元数据）       │
                     └──────────────────────────────┘
```

平台路径（`keySource=platform`）不经过 BYOK 闸门，继续 `reserve → executor → settle/refund`，计费逻辑不改。

---

## 2. 数据模型（PostgreSQL 目标；SQLite dev 用兼容类型）

> SQLite 开发库映射：`BIGINT/BIGSERIAL` → `INTEGER PRIMARY KEY AUTOINCREMENT`，`BOOLEAN` → `INTEGER 0/1`，`JSONB` → `TEXT`，时间仍存 Unix 秒。PostgreSQL 是生产事实源。

### 2.1 `byok_quota_plans`

```sql
CREATE TABLE byok_quota_plans (
  id                       TEXT PRIMARY KEY,
  name                     TEXT NOT NULL,
  description              TEXT NOT NULL DEFAULT '',
  enabled                  BOOLEAN NOT NULL DEFAULT TRUE,
  is_default               BOOLEAN NOT NULL DEFAULT FALSE,
  version                  INTEGER NOT NULL DEFAULT 1,

  qps                      INTEGER NOT NULL,
  burst                    INTEGER NOT NULL,
  max_concurrent           INTEGER NOT NULL,
  daily_requests           INTEGER NOT NULL,

  image_daily              INTEGER NOT NULL,
  image_concurrent         INTEGER NOT NULL,
  audio_daily              INTEGER NOT NULL,
  audio_concurrent         INTEGER NOT NULL,

  stream_concurrent        INTEGER NOT NULL,
  stream_idle_timeout_ms   INTEGER NOT NULL,
  stream_max_duration_ms   INTEGER NOT NULL,

  request_timeout_ms       INTEGER NOT NULL,
  max_chat_request_bytes   INTEGER NOT NULL,
  max_image_request_bytes  INTEGER NOT NULL,
  max_audio_request_bytes  INTEGER NOT NULL,
  max_response_bytes       INTEGER NOT NULL,

  created_at               BIGINT NOT NULL,
  updated_at               BIGINT NOT NULL
);

CREATE UNIQUE INDEX byok_quota_plans_one_default
  ON byok_quota_plans(is_default) WHERE is_default = TRUE;
```

说明：

- 所有数值都存表，不写死在业务代码；默认计划由环境变量 seed，管理员后续可改。
- `0` = 禁止该维度；`-1` = 不限制（仅管理员可设）；其余必须为正整数。
- `burst` 默认等于 `qps`（默认计划 QPS=5、burst=10，可调）；如需瞬时突发，管理员可调大，但平均值仍受 QPS 约束。
- 请求体按端点拆分：聊天、图片、音频分别有上限，避免图片上传被聊天 1MB 限制误伤。
- 计划修改 `version+1`，用于缓存失效和审计。

### 2.2 用户计划分配

```sql
ALTER TABLE users ADD COLUMN byok_quota_plan_id TEXT;
ALTER TABLE users ADD COLUMN byok_quota_overrides JSONB NOT NULL DEFAULT '{}';
```

- `byok_quota_plan_id` 为空时使用 `is_default=TRUE` 的计划；不为存量用户回填。
- `byok_quota_overrides` 只允许白名单字段（qps、daily_requests、image_daily、audio_daily、stream_concurrent 等）；管理员保存时校验并受全局硬上限约束。
- 计划变更/用户覆盖写 `audit_logs`（旧值、新值、操作人、原因）。
- 如需完整历史，可增加 `byok_quota_assignments`；本期用 users 字段 + 审计，保持简单。

### 2.3 日用量镜像

```sql
CREATE TABLE byok_quota_usage_daily (
  user_id          BIGINT NOT NULL,
  day              INTEGER NOT NULL,        -- UTC YYYYMMDD
  requests         INTEGER NOT NULL DEFAULT 0,
  chat_requests    INTEGER NOT NULL DEFAULT 0,
  image_requests   INTEGER NOT NULL DEFAULT 0,
  audio_requests   INTEGER NOT NULL DEFAULT 0,
  stream_requests  INTEGER NOT NULL DEFAULT 0,
  rejected         INTEGER NOT NULL DEFAULT 0,
  updated_at       BIGINT NOT NULL,
  PRIMARY KEY (user_id, day)
);
```

- **Redis 是请求路径的权威计数**；该表用于报表、审计、Redis 丢失后的日计数重建。
- 写入可以异步/批量（每 N 次或每秒 flush），不能阻塞上游请求；Redis 成功即视为已受理。
- `requests` 是总受理量；`image_requests`/`audio_requests` 同时已包含在 `requests` 中。

### 2.4 配额事件（建议实现）

```sql
CREATE TABLE byok_quota_events (
  id            BIGSERIAL PRIMARY KEY,
  request_id    TEXT,
  user_id       BIGINT NOT NULL,
  dimension     TEXT NOT NULL,       -- qps|concurrent|daily_requests|image_daily|audio_daily|stream_concurrent|global_*|body|response|timeout
  outcome       TEXT NOT NULL,       -- rejected|allowed|timeout|released
  limit_value   INTEGER,
  observed      INTEGER,
  endpoint      TEXT NOT NULL,
  model_id      TEXT,
  model_source  TEXT,                -- platform|user
  retry_after   INTEGER,
  created_at    BIGINT NOT NULL
);
CREATE INDEX byok_quota_events_user_time
  ON byok_quota_events(user_id, created_at DESC);
```

只记录元数据，**禁止**写 Key、Prompt、请求体、响应体、Authorization。建议至少记录拒绝/超时；允许事件可按采样记录，避免写放大。

### 2.5 准入账本（幂等与恢复）

```sql
CREATE TABLE byok_quota_admissions (
  id                    BIGSERIAL PRIMARY KEY,
  request_id            TEXT NOT NULL UNIQUE,   -- 服务端 req.id
  user_id               BIGINT NOT NULL,
  day                   INTEGER NOT NULL,        -- UTC YYYYMMDD
  category              TEXT NOT NULL,           -- chat|stream|image|audio
  idempotency_key_hash  TEXT,                    -- SHA-256(Idempotency-Key)
  counted               BOOLEAN NOT NULL DEFAULT TRUE,
  created_at            BIGINT NOT NULL,
  mirrored_at           BIGINT
);
CREATE UNIQUE INDEX byok_quota_admissions_idem
  ON byok_quota_admissions(user_id, idempotency_key_hash)
  WHERE idempotency_key_hash IS NOT NULL;
CREATE INDEX byok_quota_admissions_user_day
  ON byok_quota_admissions(user_id, day, category);
CREATE INDEX byok_quota_admissions_unmirrored
  ON byok_quota_admissions(mirrored_at) WHERE mirrored_at IS NULL;
```

- 只有“已受理且计入”的请求才写一行；拒绝/认证失败/参数失败不写。
- **同步追加**这一行作为持久化 WAL；日聚合 `byok_quota_usage_daily` 由后台异步批量镜像。
- `request_id` 由服务端生成（Fastify `req.id`），不接受客户端提交的 body 字段。
- `idempotency_key_hash` 用于重复提交去重；不存原始 Key（避免日志/泄漏面）。
- 写账本失败：释放租约并返回 503，不把“已计入但无法恢复”的状态留给用户。

### 2.6 不需要新建的表

- 不新增图片/音频任务表：本期同步请求，配额按“准入 + 租约”覆盖。
- 不修改 `tasks`（视频 BYOK 仍禁止）。
- 不修改 `point_packages`/`points`：积分是充值体系，不是资源配额；未来若套餐赠送配额，再加映射。
- 不修改 `model_prices`/`generation_prices`/`usage_records` 语义。

---

## 3. 默认计划与配置化

### 3.1 默认值

| 字段 | 默认值 | 来源 |
|---|---|---|
| qps | 5 | V2 已确认 |
| burst | 10 | V2 已确认 |
| max_concurrent | 10 | V2 已确认 |
| daily_requests | 2000 | V2 已确认 |
| image_daily | 100 | V2 已确认 |
| image_concurrent | 3 | V2 已确认 |
| audio_daily | 200 | V2 已确认 |
| audio_concurrent | 3 | V2 已确认 |
| stream_concurrent | 5 | V2 已确认 |
| stream_idle_timeout_ms | 60000 | 建议（沿用现有上游 120s 内的合理空闲值） |
| stream_max_duration_ms | 300000 | 建议（5 分钟硬上限） |
| request_timeout_ms | 120000 | 沿用现有 BYOK 超时 |
| max_chat_request_bytes | 1048576 | 沿用 Fastify 默认 1MB |
| max_image_request_bytes | 209715200 | 沿用现有生成路由 200MB |
| max_audio_request_bytes | 10485760 | 建议 10MB |
| max_response_bytes | 33554432 | 沿用现有 32MB |

> 未在决策中明确的行是**计划默认值**，全部存在 `byok_quota_plans`，管理员可改；不是业务代码常量。

### 3.2 环境变量（仅用于 seed 与全局硬上限）

```text
LIHUO_BYOK_QUOTA_DRIVER=redis|memory
LIHUO_REDIS_URL=redis://...
LIHUO_REDIS_KEY_PREFIX=lihuo
LIHUO_INSTANCE_COUNT=1
LIHUO_BYOK_QUOTA_ENFORCE=false
LIHUO_BYOK_QUOTA_DAY_TZ=UTC

# 默认计划 seed（仅当 byok-default 不存在时使用）
LIHUO_BYOK_DEFAULT_QPS=5
LIHUO_BYOK_DEFAULT_BURST=10
LIHUO_BYOK_DEFAULT_MAX_CONCURRENT=10
LIHUO_BYOK_DEFAULT_DAILY_REQUESTS=2000
LIHUO_BYOK_DEFAULT_IMAGE_DAILY=100
LIHUO_BYOK_DEFAULT_IMAGE_CONCURRENT=3
LIHUO_BYOK_DEFAULT_AUDIO_DAILY=200
LIHUO_BYOK_DEFAULT_AUDIO_CONCURRENT=3
LIHUO_BYOK_DEFAULT_STREAM_CONCURRENT=5
LIHUO_BYOK_DEFAULT_STREAM_IDLE_TIMEOUT_MS=60000
LIHUO_BYOK_DEFAULT_STREAM_MAX_DURATION_MS=300000
LIHUO_BYOK_DEFAULT_REQUEST_TIMEOUT_MS=120000
LIHUO_BYOK_DEFAULT_MAX_CHAT_REQUEST_BYTES=1048576
LIHUO_BYOK_DEFAULT_MAX_IMAGE_REQUEST_BYTES=209715200
LIHUO_BYOK_DEFAULT_MAX_AUDIO_REQUEST_BYTES=10485760
LIHUO_BYOK_DEFAULT_MAX_RESPONSE_BYTES=33554432

# 全局硬上限（所有用户共享）
LIHUO_BYOK_GLOBAL_QPS=100
LIHUO_BYOK_GLOBAL_MAX_CONCURRENT=200
LIHUO_BYOK_GLOBAL_DAILY_REQUESTS=50000
LIHUO_BYOK_GLOBAL_IMAGE_DAILY=2000
LIHUO_BYOK_GLOBAL_AUDIO_DAILY=5000
LIHUO_BYOK_GLOBAL_STREAM_CONCURRENT=50
```

- 生产 `LIHUO_INSTANCE_COUNT>1` 且未配置 Redis → 启动失败，不允许静默使用本地计数。
- `LIHUO_BYOK_QUOTA_DRIVER=memory` 仅允许单实例开发/测试；生产拒绝。
- 默认计划只 seed 一次；管理员后续修改不会被启动覆盖。

---

## 4. Redis Key 设计

前缀：`${LIHUO_REDIS_KEY_PREFIX}:byok`。所有配额 key 使用同一 hash tag `{byok}`，确保 Lua 多 key 在 Redis Cluster 同 slot（早期用单主更简单）。

| Key | 类型 | 内容 | TTL |
|---|---|---|---|
| `{byok}:tb:u:{userId}` | Hash | `tokens`, `ts` | 1h |
| `{byok}:tb:g` | Hash | 全局令牌桶 | 1h |
| `{byok}:day:u:{userId}:{day}` | Hash | `total/chat/image/audio/stream` | 2d |
| `{byok}:day:g:{day}` | Hash | `total/image/audio/stream` | 2d |
| `{byok}:lease:u:{userId}:all` | ZSET | `leaseId -> expireAt` | 按租约 |
| `{byok}:lease:u:{userId}:image` | ZSET | 图片并发 | 按租约 |
| `{byok}:lease:u:{userId}:audio` | ZSET | 音频并发 | 按租约 |
| `{byok}:lease:u:{userId}:stream` | ZSET | 流式并发 | 按租约 |
| `{byok}:lease:g:all` | ZSET | 全局总并发 | 按租约 |
| `{byok}:lease:g:image` | ZSET | 全局图片并发 | 按租约 |
| `{byok}:lease:g:audio` | ZSET | 全局音频并发 | 按租约 |
| `{byok}:lease:g:stream` | ZSET | 全局流并发 | 按租约 |
| `{byok}:plan:u:{userId}` | String | 计划/覆盖缓存（JSON） | 60s |
| `{byok}:idem:u:{userId}:{hash}` | String | Idempotency-Key 去重 | 24h |
| `{byok}:day:init:u:{userId}:{day}` | String | 日计数恢复初始化锁 | 10s |

- `day = UTC YYYYMMDD`；日键 TTL 2 天，跨日自动重建。
- 日切时间由 `LIHUO_BYOK_QUOTA_DAY_TZ=UTC` 固定；如果未来改北京时间，所有 key、resetAt、报表必须一起改。
- 计划缓存变更：管理员保存后 `DEL {byok}:plan:u:{userId}`；多实例都读 Redis，立即生效。
- 不在 Redis 存 Key、Prompt、请求体、响应体。

---

## 5. 原子准入方案

### 5.1 Lua 输入/输出

一次 Lua 同时检查用户和全局，避免“用户通过、全局失败”时已扣用户计数。

KEYS：

```
1 userTb
2 globalTb
3 userDay
4 globalDay
5 userLeaseAll
6 userLeaseCat
7 globalLeaseAll
8 globalLeaseCat
```

ARGV：

```
userId, category(chat|stream|image|audio), day,
qps, burst, maxConcurrent, dailyTotal, categoryDaily,
streamConcurrent, now, leaseId, leaseTtl,
maxGlobalQps, maxGlobalConcurrent, maxGlobalDaily, maxGlobalCategory,
globalLeaseTtl
```

返回：

```
{1, leaseId, resetAt}
{0, dimension, limit, observed, retryAfter}
```

### 5.2 伪代码

```lua
-- ARGV:
--  1 userId, 2 category(chat|stream|image|audio), 3 day
--  4 qps, 5 burst, 6 maxConcurrent, 7 dailyTotal, 8 categoryDaily
--  9 streamConcurrent, 10 leaseId, 11 leaseTtl
-- 12 globalQps, 13 globalBurst, 14 globalMaxConcurrent
-- 15 globalDailyTotal, 16 globalCategoryDaily, 17 globalCategoryConcurrent
-- 18 globalLeaseTtl

local function utcResetSeconds(now)
  return 86400 - (now % 86400)
end

local t = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000

-- 1. 清理过期租约
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[6], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[7], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[8], '-inf', now)

-- 2. 用户令牌桶（先算不提交）
local tokens = tonumber(redis.call('HGET', KEYS[1], 'tokens'))
local last = tonumber(redis.call('HGET', KEYS[1], 'ts'))
if not tokens then tokens = tonumber(ARGV[5]) end
if not last then last = now end
tokens = math.min(tonumber(ARGV[5]), tokens + (now - last) * tonumber(ARGV[4]))
if tokens < 1 then
  local retry = math.ceil((1 - tokens) / tonumber(ARGV[4]) * 1000)
  return {0, 'qps', ARGV[4], 0, retry}
end

-- 3. 全局令牌桶
local gtokens = tonumber(redis.call('HGET', KEYS[2], 'tokens'))
local glast = tonumber(redis.call('HGET', KEYS[2], 'ts'))
if not gtokens then gtokens = tonumber(ARGV[13]) end
if not glast then glast = now end
gtokens = math.min(tonumber(ARGV[13]), gtokens + (now - glast) * tonumber(ARGV[12]))
if gtokens < 1 then
  local retry = math.ceil((1 - gtokens) / tonumber(ARGV[12]) * 1000)
  return {0, 'global_qps', ARGV[12], 0, retry}
end

-- 4. 用户日总量 / 分类
local total = tonumber(redis.call('HGET', KEYS[3], 'total')) or 0
if total >= tonumber(ARGV[7]) then
  return {0, 'daily_requests', ARGV[7], total, utcResetSeconds(now)}
end
local categoryCount = tonumber(redis.call('HGET', KEYS[3], ARGV[2])) or 0
if categoryCount >= tonumber(ARGV[8]) then
  return {0, ARGV[2] .. '_daily', ARGV[8], categoryCount, utcResetSeconds(now)}
end

-- 5. 全局日总量 / 分类
local gtotal = tonumber(redis.call('HGET', KEYS[4], 'total')) or 0
if gtotal >= tonumber(ARGV[15]) then
  return {0, 'global_daily', ARGV[15], gtotal, utcResetSeconds(now)}
end
local gcategory = tonumber(redis.call('HGET', KEYS[4], ARGV[2])) or 0
if gcategory >= tonumber(ARGV[16]) then
  return {0, 'global_' .. ARGV[2] .. '_daily', ARGV[16], gcategory, utcResetSeconds(now)}
end

-- 6. 用户并发：总并发 + 分类并发
if redis.call('ZCARD', KEYS[5]) >= tonumber(ARGV[6]) then
  return {0, 'concurrent', ARGV[6], redis.call('ZCARD', KEYS[5]), 1}
end
if redis.call('ZCARD', KEYS[6]) >= tonumber(ARGV[9]) then
  return {0, ARGV[2] .. '_concurrent', ARGV[9], redis.call('ZCARD', KEYS[6]), 1}
end

-- 7. 全局并发：总并发 + 分类并发
if redis.call('ZCARD', KEYS[7]) >= tonumber(ARGV[14]) then
  return {0, 'global_concurrent', ARGV[14], redis.call('ZCARD', KEYS[7]), 1}
end
if redis.call('ZCARD', KEYS[8]) >= tonumber(ARGV[17]) then
  return {0, 'global_' .. ARGV[2] .. '_concurrent', ARGV[17], redis.call('ZCARD', KEYS[8]), 1}
end

-- 8. 全部通过后才提交
redis.call('HSET', KEYS[1], 'tokens', tokens - 1, 'ts', now)
redis.call('HSET', KEYS[2], 'tokens', gtokens - 1, 'ts', now)
redis.call('HINCRBY', KEYS[3], 'total', 1)
redis.call('HINCRBY', KEYS[3], ARGV[2], 1)
redis.call('HINCRBY', KEYS[4], 'total', 1)
redis.call('HINCRBY', KEYS[4], ARGV[2], 1)
redis.call('ZADD', KEYS[5], now + tonumber(ARGV[11]), ARGV[10])
redis.call('ZADD', KEYS[6], now + tonumber(ARGV[11]), ARGV[10])
redis.call('ZADD', KEYS[7], now + tonumber(ARGV[18]), ARGV[10])
redis.call('ZADD', KEYS[8], now + tonumber(ARGV[18]), ARGV[10])
redis.call('EXPIRE', KEYS[3], 172800)
redis.call('EXPIRE', KEYS[4], 172800)
redis.call('EXPIRE', KEYS[1], 3600)
redis.call('EXPIRE', KEYS[2], 3600)
return {1, ARGV[10], utcResetSeconds(now)}
```

> 分类并发上限：`image`/`audio` 用各自的 `imageConcurrent`/`audioConcurrent`；`stream` 用 `streamConcurrent`；`chat` 使用总并发（分类上限等于总并发）。全局分类同理。

关键保证：

- **先检查后提交**：任何维度失败都不写日计数/令牌。
- **全局失败不扣用户**：用户和全局在同一 Lua 内，顺序检查、统一提交。
- **配额拒绝不增加 total**：拒绝直接返回；如需记录拒绝，写 `quota_events` 或单独 `rejected` 字段，不能增加 `total`。
- **并发原子**：ZSET `ZCARD` + `ZADD` 在 Lua 内原子，不会超卖。
- **模型/渠道/Key 切换**：key 只含 `userId`，不含模型/渠道/Key。
- **重复请求**：每次准入都消耗 QPS/日配额；没有“换 Idempotency-Key 就重置”的路径。

### 5.3 释放与心跳

释放 Lua（幂等）：

```lua
redis.call('ZREM', userLeaseAll, leaseId)
redis.call('ZREM', userLeaseCat, leaseId)
redis.call('ZREM', globalLeaseAll, leaseId)
redis.call('ZREM', globalLeaseCat, leaseId)
return 1
```

- 成功、失败、超时、客户端断开、流式结束/异常都调用；`finally`/`close` 保证。
- 重复释放无副作用。
- 进程崩溃：ZSET 过期自动清理；下一次准入 `ZREMRANGEBYSCORE` 清理。
- 长请求/流式：每 `min(30s, ttl/3)` 心跳，更新 score；心跳失败按超时处理并释放。

### 5.4 计数语义

| 场景 | 是否计入日总量 | 是否占并发 | 说明 |
|---|---|---|---|
| 认证失败 | 否 | 否 | 未进入 BYOK 闸门 |
| 参数校验失败 | 否 | 否 | 解析/校验在闸门前 |
| 配额拒绝 | 否 | 否 | Lua 未提交；不增加 total |
| 正式受理（成功） | 是 | 是→释放 | 准入时 +1 |
| 上游失败/限流 | 是 | 是→释放 | 已受理，仍计 |
| 上游超时 | 是 | 是→释放 | 已受理，仍计 |
| 客户端断开 | 是 | 是→释放 | 已受理，仍计 |
| 图片/音频 | 是（total + image/audio） | 是→释放 | 两类配额同时检查 |
| 流式 | 是（total + stream） | stream 租约→释放 | 连接建立时占用 |
| 平台路径 | 不适用 | 原有逻辑 | 不调用 BYOK 闸门 |

### 5.5 幂等与日用量恢复

**幂等：**

- 客户端可带 `Idempotency-Key`；服务端哈希后作为 Redis key `{byok}:idem:u:{userId}:{hash}`，TTL 24h。
- Lua 在提交前检查该 key：已存在 → 返回 duplicate，不增加日计数、不占并发；路由返回 `409 duplicate_request`。
- 无 `Idempotency-Key` 时用服务端 `req.id` 作为账本 `request_id`，每次请求独立计数；客户端重试需带同一个 Key 才视为同一逻辑请求。
- DB 账本对 `(user_id, idempotency_key_hash)` 有唯一索引，作为 Redis 丢失后的幂等兜底；重复插入忽略。
- 注意：当前前端聊天/流式默认未发送 `Idempotency-Key`，需要前端在重试层补上；未带 Key 的重复请求按新请求计数（这是预期行为，不能靠模型/渠道 ID 去重）。

**日用量恢复：**

- 准入账本 `byok_quota_admissions` 是持久化事实；`byok_quota_usage_daily` 是异步聚合快照。
- 日镜像 worker 每 2–5 秒取一批 `mirrored_at IS NULL` 的账本，按 `(user_id, day)` 重新计算各分类总数，**绝对值 upsert**（不是累加），成功后将对应行标记 `mirrored_at`；失败保留未标记，下一轮重试。绝对值 upsert 保证重复执行不重复入账。
- Redis 日 key 丢失/重启后，首次准入前执行 `ensureDay`：
  1. 若 `{byok}:day:u:{userId}:{day}` 已存在，直接返回；
  2. `SET {byok}:day:init:u:{userId}:{day} 1 NX EX 10` 抢初始化锁；
  3. 从 `byok_quota_admissions` 按 user_id/day/category 汇总（若账本不可用则退回 `byok_quota_usage_daily`）；
  4. `HSET` 日 hash、设置 2 天 TTL、释放锁；
  5. 未抢到锁的实例短暂等待 key 出现，不得自行从 0 开始。
- 因此 Redis 数据丢失**不会把日配额清零**：最坏情况是账本中尚未写入的极小窗口（账本写失败会直接 503，不接受该请求），已受理请求都能恢复。
- 日镜像延迟不影响准入；准入以 Redis 实时计数 + 账本为准。报表可能短暂落后，恢复时以账本重算。
- 账本保留 30 天，日镜像长期保留；清理只删除过期账本，不删除日聚合。

### 5.6 请求体/响应体/超时

- 请求体：
  - 解析前检查 `content-length`；超过计划 `max_*_request_bytes` → 413 `byok_payload_too_large`，不进入闸门、不计数。
  - 无 `content-length` 时用计数 Transform 在解析阶段中断；不能只信任客户端头。
  - 全局 Fastify/多部分硬上限保留；计划上限 ≤ 全局上限。
- 响应体：
  - `byokBuffered` / `byokStream` 使用计划 `max_response_bytes`；超限 abort 上游、释放租约，返回 502 `byok_response_too_large`。
- 超时：
  - `request_timeout_ms` 为总时长，使用 `AbortController`；`connect_timeout_ms` 可沿用现有 10s。
  - 流式：`stream_idle_timeout_ms` 空闲断开、`stream_max_duration_ms` 总时长硬上限；两者都触发 abort + release。
  - 超时返回 504 `byok_timeout`；上游已产生的调用仍按“已受理”计入日配额。

---

## 6. 服务接口与内部集成

### 6.1 内部服务

```ts
interface ByokAdmission {
  leaseId: string;
  category: "chat" | "stream" | "image" | "audio";
  timeoutMs: number;
  maxResponseBytes: number;
  resetAt: number;
  release(): Promise<void>;
  heartbeat(): Promise<void>;
}

admitByok(input: {
  userId: number;
  category: ...;
  endpoint: string;
  modelId: string;
  modelSource: "platform" | "user";
  contentLength: number | null;
}): Promise<ByokAdmission>;

// 失败抛 ApiError（429/413/503）
```

集成点：

| 入口 | 位置 | 插入点 |
|---|---|---|
| 对话 | `chat.ts` `byokChat` | 解析/校验、取 Key 后，调用 `admitByok(category=chat)`；`finally release` |
| 流式 | `chat.ts` `byokChatStream` | 同上，`category=stream`；`raw.on("close")`/结束/异常 release |
| 图片 | `generate.ts` BYOK 分支 | 解析/校验、取 Key 后，`category=image`；`finally release` |
| 音频 | `generate.ts` BYOK 分支 | `category=audio`；`finally release` |
| 平台分支 | 不调用 | 保持 `acquireSlot`/`reserve` 原逻辑 |

**注意（P1-14）**：当前 `generate.ts` 在分支前调用 `acquireSlot`（进程内，默认 3）。接入 BYOK 配额后，必须把 `acquireSlot` 移到平台分支，BYOK 只用新租约；否则默认并发 5 会被旧的 3 提前截断，且双计数。

### 6.2 用户接口

`GET /api/me/byok-quota`：

```json
{
  "plan": { "id": "byok-default", "name": "默认 BYOK 计划", "version": 1 },
  "limits": {
    "qps": 3,
    "burst": 3,
    "maxConcurrent": 5,
    "dailyRequests": 1000,
    "imageDaily": 50,
    "imageConcurrent": 2,
    "audioDaily": 100,
    "audioConcurrent": 2,
    "streamConcurrent": 3,
    "requestTimeoutMs": 120000,
    "maxChatRequestBytes": 1048576,
    "maxImageRequestBytes": 209715200,
    "maxAudioRequestBytes": 10485760,
    "maxResponseBytes": 33554432,
    "streamIdleTimeoutMs": 60000,
    "streamMaxDurationMs": 300000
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

可选 `GET /api/me/byok-quota/events?limit=50`：只返回维度、时间、结果；不含 Key/Prompt/请求体。

### 6.3 管理接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/byok-quota/plans` | 计划列表 |
| POST | `/api/admin/byok-quota/plans` | 新建；校验全局上限 |
| PATCH | `/api/admin/byok-quota/plans/:id` | 修改；version+1；清缓存 |
| DELETE | `/api/admin/byok-quota/plans/:id` | 有用户引用时 409；否则禁用 |
| GET | `/api/admin/users/:id/byok-quota` | 计划、覆盖、今日用量 |
| PUT | `/api/admin/users/:id/byok-quota` | 分配计划/覆盖；写审计、清缓存 |
| GET | `/api/admin/byok-quota/usage?userId=&from=&to=` | 日用量报表 |

### 6.4 错误码

| 场景 | HTTP | code | details |
|---|---|---|---|
| QPS/日/并发/图片/音频/流拒绝 | 429 | `byok_quota_exceeded` | `dimension`, `limit`, `observed`, `retryAfterSeconds`, `resetAt` |
| 请求体超限 | 413 | `byok_payload_too_large` | `limit`, `observed` |
| 响应体超限 | 502 | `byok_response_too_large` | `limit`, `observed` |
| 超时 | 504 | `byok_timeout` | `stage: connect|request|stream_idle|stream_duration` |
| Redis/配额服务不可用 | 503 | `byok_quota_unavailable` | `retryAfterSeconds` |
| 平台余额/日消费 | 保持现状 | `insufficient_balance` / `daily_cap_exceeded` | 不变 |

全局维度拒绝使用 `dimension=global_*`；普通用户可不返回全局具体 limit。

---

## 7. 迁移与上线计划

### 7.1 阶段

**Phase 0：设计确认（本轮）**
- 确认本设计、未指定默认值、全局上限、Postgres 切换范围。
- 不改代码。

**Phase 1：数据结构 + 默认计划**
- PostgreSQL/SQLite 兼容 DDL；`byok_quota_plans`、`users` 两列、`byok_quota_usage_daily`；可选 events。
- seed `byok-default`（仅不存在时），默认值来自 env。
- 不改请求路径；现有 431 项回归通过。

**Phase 2：Redis 配额核心**
- 引入 Redis 客户端与 Lua；`admitByok/release/heartbeat`；memory driver 仅 dev。
- 单元测试：Token bucket、ZSET 租约、日计数、失败不提交、并发原子。
- shadow 模式：只记录“将会拒绝”，不拦截；观察误伤。

**Phase 3：BYOK 入口接入**
- chat / stream / image / audio 接入；平台分支不动。
- 把 `generate.ts` 的 `acquireSlot` 移到平台分支；BYOK 只用新租约。
- 流式 `release` 从空实现改为真实释放；`close`/end/error 全部覆盖。
- 失败计数规则按第 5.4 节。
- 前端错误映射/配额卡片。

**Phase 4：管理端**
- 计划 CRUD、用户分配/覆盖、日用量报表、审计、缓存失效。
- 用户配额接口。

**Phase 5：PostgreSQL 切换 + 多实例**
- 现有 SQLite 数据迁移到 Postgres；切换 DB 驱动/查询层；任务 worker 原子 claim。
- 两个 app 实例 + Redis + Postgres 做多实例验收。
- SQLite 只保留 dev/test。

**Phase 6：enforce + 验收**
- `LIHUO_BYOK_QUOTA_ENFORCE=true`；全量回归；压测；验收报告。

### 7.2 迁移规则

- 只加表/列，不改 `users.quota_cents`、`points`、`model_prices`、`generation_prices`、`usage_records`、`tasks` 语义。
- 存量用户不写 `byok_quota_plan_id`；解析时回退默认计划。
- 日计数从上线当天开始，不回溯；历史 usage 仍可查。
- Redis 无历史数据；日镜像从上线开始写入。
- 回滚：`LIHUO_BYOK_QUOTA_ENFORCE=false` 恢复当前行为；表/Redis key 保留，TTL 自动清理。
- Postgres 切换是独立迁移，不在 SQLite 上做双写；先导出/校验/切换，再开多实例。

---

## 8. 测试方案

### 8.1 单元

- Token bucket：3 次突发后第 4 次拒绝；按 1/3 秒恢复；`retryAfter` 正确。
- 日计数：同日累加、UTC 跨日重置；`resetAt` 正确。
- 租约：超过 5 拒绝；释放后可再入；重复释放无副作用；过期清理。
- 计划优先级：override > plan > default；非法/超全局值拒绝。
- 失败不提交：任一维度失败时 total/tokens/lease 都不变。
- 计数语义：认证/参数失败不计；上游失败/超时计；配额拒绝不计 total。

### 8.2 集成（单实例 + Redis）

| # | 用例 | 期望 |
|---|---|---|
| 1 | 同一用户 1 秒内第 4 个请求 | 第 4 个 429 `dimension=qps`；3 次成功 |
| 2 | 6 个并发慢请求 | 5 个进入上游，第 6 个 429 `concurrent` |
| 3 | 释放一个并发后重试 | 成功 |
| 4 | 第 1001 个日请求 | 429 `daily_requests`；UTC 次日恢复 |
| 5 | 图片第 51 个 / 音频第 101 个 | 分别 429 `image_daily` / `audio_daily`；总数也受限 |
| 6 | 4 条流式连接 | 第 4 条 429 `stream_concurrent`；断开后释放 |
| 7 | 流式客户端断开/上游异常 | 租约释放，其他请求可进入 |
| 8 | 换模型/渠道/API Key/重复请求 | 配额共享，不能绕过 |
| 9 | 上游 500/429/超时 | 日总量 +1；并发释放；无平台扣费 |
| 10 | 参数错误/未认证 | 不入闸门，日总量不变 |
| 11 | 配额拒绝 | total 不变；仅记录 rejected/event |
| 12 | 请求体/响应体超限 | 413/502；上游未调用或已 abort；租约释放 |
| 13 | 平台调用 | 不消耗 BYOK 配额；平台计费正常 |
| 14 | Redis 停止 | BYOK 503 `byok_quota_unavailable`；平台仍可用 |
| 15 | 管理员改计划 | 下一请求生效；审计记录；缓存失效 |
| 16 | 配额事件/日志 | 不含 Key/Prompt/请求体/响应体 |

### 8.3 多实例（Phase 5）

- 两个 app 实例 + Redis + Postgres：用户总并发 5、流 3、QPS 3 不超限。
- 杀死一个实例：其租约在 TTL 内过期，另一个实例可继续；无永久占用。
- 两个实例同时改计划/覆盖：缓存一致性；旧计划不会长期滞留。
- Redis 主从切换：短暂 503，恢复后自动恢复；平台不受影响。
- 任务 worker：两个实例不重复轮询同一任务（Postgres 原子 claim）。

### 8.4 回归与压测

- 现有 431 项断言全跑；平台渠道/本地渠道/BYOK 自定义模型不受影响。
- 压测：单用户 QPS 3/10 倍、全局接近上限、图片/音频混合；观察 P99、Redis CPU/内存、DB 写入、上游错误。
- 计费核对：BYOK `usage_records.cost_cents=0`、无渠道成本；平台账单不变。

---

## 9. 风险与待确认

### 9.1 风险

1. **PostgreSQL 是硬前置**：当前只有 SQLite；多实例必须换 DB，不只是加 Redis。
2. **Redis 单点**：故障时 BYOK 503；需监控/告警/AOF/主从。
3. **动态请求体**：Fastify `bodyLimit` 静态，需要 `preParsing`/计数流；multipart 与图片编辑要单独处理。
4. **流式计时**：Node `setTimeout` 是空闲超时，不是总时长；需显式 abort 定时器。
5. **IP 全局限流**：240/min 对 3 QPS 单人够用，但 NAT 多用户会共享；需保留但提高阈值/按用户键评估。
6. **旧并发 Map**：`generate.ts` 分支前 `acquireSlot` 会与 BYOK 新租约重复；接入时必须移到平台分支。
7. **日镜像写放大**：Redis 权威，DB 异步 flush；不能因 DB 失败阻断请求。
8. **全局容量公平性**：全局 QPS/并发可能被少数用户占满；需 per-user + global 双层。
9. **管理员缓存**：多实例必须 DEL 缓存；计划变更立即生效。
10. **日志合规**：quota_events 不能写 Key/Prompt/body；测试需扫描。

### 9.2 待确认

1. 未指定默认值是否采用第 3.1 节的建议（burst=3、图片/音频并发=2、流空闲 60s、流总时长 300s、请求体/响应体沿用现有上限）。
2. 全局上限是否采用第 3.2 节示例（QPS 30、并发 50、日 10000、图片 500、音频 1000、流 20）。
3. Postgres 切换是否作为 Phase 5 独立迁移，不在本期改 SQLite 数据层。
4. 日镜像是否允许异步批量写入（Redis 权威），还是要求每请求同步写 DB。
5. 图片/音频配额拒绝时，是否在 `byok_quota_events` 记录 `rejected`（不影响 total）。
6. 管理员计划删除策略：有用户引用时 409，还是自动回退默认计划。
7. 前端本期是否只做用户配额卡片 + 管理端计划页，还是连用户详情页一起做。

---

## 10. 明确不做

- 不修改平台模型计费、`reserve/settle`、渠道成本。
- 不开发 Agent、视频 BYOK。
- 不引入图片/音频异步队列。
- 不修改 Studio/Drama 或其他会话前端 WIP。
- 不自动部署、不推送远程。
- 不在 SQLite 上直接跑多实例。

本轮只输出设计，未改代码；确认第 9.2 节后按 Phase 1–6 分阶段实施，每阶段测试并出验收报告。
