# P1-5 BYOK 用户资源配额 · 验收报告

- 分支：`feature/p1-unified-channels`
- 基线：`782f145`（P1-5 设计稿提交）
- 范围：BYOK 用户级资源配额；不做 PostgreSQL 迁移、不做 Agent、不做视频 BYOK
- 状态：**已实施并通过测试，未部署、未推送**

---

## 1. 结论

| 项目 | 结果 |
|---|---|
| 默认计划 V2（QPS 5 / Burst 10 / 并发 10 / 日 2000 / 图片 100 / 音频 200 / 流 5，UTC） | 已落地，全部配置化 |
| Redis 原子准入（用户 + 全局同一脚本） | 已实现，真实 Redis 验证通过 |
| 失败请求计数规则 | 已实现（受理即计数；认证/参数/拒绝不计） |
| 幂等（Idempotency-Key） | Redis + DB 双重去重，跨实例生效 |
| 日用量账本 + 异步镜像 + 丢失恢复 | 已实现，FLUSHDB 后不清零 |
| Redis 故障 | BYOK 503，平台渠道不受影响 |
| 并发/流式释放 | 正常结束、异常断开、超时均释放 |
| 计划管理 API + 409 保护 + 审计 | 已实现 |
| 用户配额卡片 + 管理端计划页 | 已实现并构建通过 |
| 平台计费 | 未改动，回归通过 |

测试合计 **488 项断言通过**；另有真实 Redis 端到端 36/36、双实例并发与故障注入验证。

---

## 2. 数据结构

### 2.1 新增表

```sql
byok_quota_plans(
  id, name, description, enabled, is_default, version,
  qps, burst, max_concurrent, daily_requests,
  image_daily, image_concurrent, audio_daily, audio_concurrent,
  stream_concurrent, stream_idle_timeout_ms, stream_max_duration_ms,
  request_timeout_ms, max_chat_request_bytes, max_image_request_bytes,
  max_audio_request_bytes, max_response_bytes,
  created_at, updated_at
)

byok_quota_admissions(          -- 准入账本（持久化 WAL）
  id, request_id UNIQUE, user_id, day, category,
  idempotency_key_hash, counted, created_at, mirrored_at
)
-- 唯一索引 (user_id, idempotency_key_hash) WHERE hash IS NOT NULL
-- 索引 (user_id, day, category)、(mirrored_at) WHERE mirrored_at IS NULL

byok_quota_usage_daily(         -- 异步绝对值镜像（报表/恢复兜底）
  user_id, day, requests, chat_requests, image_requests,
  audio_requests, stream_requests, rejected, updated_at,
  PRIMARY KEY(user_id, day)
)

byok_quota_events(              -- 拒绝/超时元数据，不含任何密钥或请求内容
  id, request_id, user_id, dimension, outcome,
  limit_value, observed, endpoint, model_id, model_source,
  retry_after, created_at
)
```

### 2.2 用户表新增列

- `users.byok_quota_plan_id TEXT`：为空表示使用默认计划
- `users.byok_quota_overrides TEXT`：JSON，按字段覆盖计划值

### 2.3 默认计划 seed

仅在 `byok-default` 不存在时由环境变量写入，之后管理员修改不会被覆盖。
`LIHUO_BYOK_DEFAULT_*` 与 `LIHUO_BYOK_GLOBAL_*` 全部有默认值，不写死在业务代码。

---

## 3. Redis Key 设计

前缀 `LIHUO_REDIS_KEY_PREFIX`（默认 `lihuo`）+ `:{byok}`（hash tag，便于集群同槽）。

| Key | 类型 | 说明 | TTL |
|---|---|---|---|
| `tb:u:{userId}` | Hash | 用户令牌桶 `tokens` / `ts` | 1h |
| `tb:g` | Hash | 全局令牌桶 | 1h |
| `day:u:{userId}:{YYYYMMDD}` | Hash | 用户日计数 `total/chat/image/audio/stream` | 2d |
| `day:g:{YYYYMMDD}` | Hash | 全局日计数 | 2d |
| `lease:u:{userId}:all` | ZSet | 用户总并发租约 | 成员分数=过期时间 |
| `lease:u:{userId}:{category}` | ZSet | 用户分类并发租约 | 同上 |
| `lease:g:all` / `lease:g:{category}` | ZSet | 全局并发租约 | 同上 |
| `idem:u:{userId}:{sha256}` | String | 幂等标记 | 24h |
| `day:init:u:{userId}:{day}` | String | 日计数恢复初始化锁 | 10s |

**配额主体只有 `userId`**，不包含模型、渠道、Key 或请求体。

---

## 4. 原子准入与释放

### 4.1 准入（单 Lua）

顺序：清理过期租约 → 幂等检查 → 用户令牌桶 → 全局令牌桶 → 用户日总量/分类 → 全局日总量/分类 → 用户总/分类并发 → 全局总/分类并发 → **全部通过后一次性提交**（令牌、日计数、4 个租约、幂等标记）。

任何维度失败只返回拒绝信息，不产生半计数；`retryAfter` 单位为秒。

### 4.2 释放

`ZREM` 四个租约键；`release()` 带幂等标记，`finally` 与连接 `close` 双路径调用不会重复释放。

### 4.3 心跳

流式每 60s 续租；租约 TTL = `max(streamMaxDurationMs, requestTimeoutMs) + 60s`，进程崩溃后自动过期，不会永久占用并发。

### 4.4 无限制语义

计划字段允许 `-1` 表示不限制；存储层统一归一化为 `Number.MAX_SAFE_INTEGER` 再执行，避免 Lua 中 `count >= -1` 恒真导致一律拒绝。`qps`/`burst` 为 0 会被校验拒绝。

---

## 5. 日用量持久化与恢复

1. 准入通过后**同步**写 `byok_quota_admissions`（WAL）；写失败则释放租约并返回 503，不接受无法恢复的请求。
2. 后台 worker 每 5s 取一批未镜像账本，按 `(user_id, day)` 重算各分类总量，**绝对值 upsert** 到 `byok_quota_usage_daily`，成功后标记 `mirrored_at`；失败保留，下一轮重试。重复执行不重复入账。
3. Redis 日 key 丢失时：
   - `ensureDay` 抢 `day:init` 锁（`SET NX EX 10`）；
   - 从账本按 `user_id/day/category` 汇总回填；账本不可用时退回日镜像；
   - 未抢到锁的实例等待 key 出现，不会各自从 0 开始。
4. 读接口 `/api/me/byok-quota` 也先 `ensureDay`，Redis 重启后不会显示为 0。
5. 账本与事件保留 30 天，由镜像 worker 每小时清理一次；日聚合长期保留。

**实测**：写入 3 次后 `FLUSHDB`，`/api/me/byok-quota` 仍返回 3，第 4 次请求仍返回 `429 daily_requests`。

---

## 6. 中间件接入位置

| 入口 | 接入点 | 分类 |
|---|---|---|
| `POST /api/chat` | `byokChat` 解析密钥后、调用上游前 | `chat` |
| `POST /api/chat/stream` | `byokChatStream` 建连前 | `stream` |
| `POST /api/generate/image-generations` | BYOK 分支 | `image` |
| `POST /api/generate/audio-speech` | BYOK 分支 | `audio` |
| 平台分支 | **不接入**，保持 `reserve → settle` | — |

同时修正了 `generate.ts` 原先把 `acquireSlot` 放在 BYOK 分支之前的问题：进程内并发只作用于平台路径，避免与新的用户配额重复计数、提前截断。

BYOK 请求超时、响应体上限、流空闲/总时长由计划值注入 `channel-fetch`；`maxResponseBytes` 超限返回 502，超时返回 504。

---

## 7. API

### 用户

- `GET /api/me/byok-quota`：计划、有效限额、今日用量、并发、`resetAt`

### 管理端（全部 `requireAdmin` + 审计）

- `GET /api/admin/byok-quota/plans`
- `POST /api/admin/byok-quota/plans`
- `PATCH /api/admin/byok-quota/plans/:id`
- `DELETE /api/admin/byok-quota/plans/:id`（有用户引用 409 `quota_plan_in_use`；默认计划 400 `default_plan_undeletable`）
- `GET /api/admin/users/:id/byok-quota`
- `PUT /api/admin/users/:id/byok-quota`（未传 `overrides` 时保留原覆盖，显式 `{}` 才清空）
- `GET /api/admin/byok-quota/usage`（按用户/日期区间）

### 错误码

| HTTP | code | 场景 |
|---|---|---|
| 429 | `byok_quota_exceeded` | `details.dimension`：`qps` / `daily_requests` / `image_daily` / `audio_daily` / `concurrent` / `*_concurrent` / `global_*` |
| 409 | `duplicate_request` | 重复 Idempotency-Key |
| 413 | `byok_payload_too_large` | 请求体超过计划上限 |
| 502 | `byok_response_too_large` | 上游响应超过计划上限 |
| 504 | `byok_timeout` | 上游超时 |
| 503 | `byok_quota_unavailable` | Redis/账本不可用（仅 BYOK） |

---

## 8. 前端

| 文件 | 改动 |
|---|---|
| `src/services/api/byok.ts` | 配额类型与 `byokApi.quota()` |
| `src/components/layout/byok-channels.tsx` | 配置→渠道页新增「资源配额」卡片：计划、QPS/Burst、并发、今日请求、图片/音频、流式、重置时间 |
| `src/services/api/lihuo-server.ts` | `AdminQuotaPlan`、`AdminQuotaUser` 与计划/分配/用量方法 |
| `src/pages/admin/quotas.tsx` | 新增管理页：计划列表、新建/编辑、分配用户、删除 409 提示 |
| `src/router.tsx` | `/admin/quotas` 路由 |
| `src/layouts/admin-layout.tsx` | 侧栏「BYOK 配额」入口 |

未修改 Studio/Drama、画布主流程、渠道管理界面。

---

## 9. 测试结果

### 9.1 配额专项

| 测试 | 结果 |
|---|---|
| `byok-quota-test.mjs`（内存驱动，最终代码） | **36 / 36** |
| `byok-quota-test.mjs`（真实 Redis，最终代码） | **36 / 36** |
| `byok-quota-unit-test.mjs` | **21 / 21** |

覆盖：默认 V2 值、UTC `resetAt`、Burst 10、QPS 429、跨用户隔离、令牌恢复、幂等 409、日配额、参数失败不计数、上游失败计数、图片/音频专项与总量、并发上限、流并发与正常/异常释放、计划 409、镜像与账本一致、`-1` 无限制、`qps=0` 拒绝、全局上限校验、账本清理。

### 9.2 故障与多实例

| 场景 | 结果 |
|---|---|
| Redis 不可用（`redis://127.0.0.1:6399`） | BYOK `503 byok_quota_unavailable`；平台 `200 cost=2` |
| Redis 数据丢失（FLUSHDB） | 用量从 3 恢复到 3，继续 `429 daily_requests` |
| 双实例共享 Redis + 同库，12 并发 | 10×200 + 2×429；两实例均读到 `requests=10` |
| 跨实例同一 Idempotency-Key | 首条 200，第二条 409；仅计 1 次 |
| 换渠道（同用户第二个 BYOK 渠道） | 仍 429 `daily_requests`，无法绕过 |

### 9.3 全量回归

| 测试 | 结果 |
|---|---|
| 冒烟 | 46 / 46 |
| 安全 | 49 / 49 |
| 平台渠道 | 73 / 73 |
| BYOK 端到端 | 72 / 72 |
| 自定义模型 | 53 / 53 |
| 渠道整合 | 46 / 46 |
| 渠道单元 | 43 / 43 |
| BYOK 单元 | 20 / 20 |
| 重定向 / 迁移 / 结构迁移 / 请求 ID | 14 / 14、4 / 4、5 / 5、6 / 6 |

合计 **488 项断言通过**；前后端 `tsc`、`vite build` 通过。

---

## 10. 实际修改文件

### 后端（已提交）

```
修改：.env.example  README.md  package.json  package-lock.json
      src/app.ts  src/index.ts  src/db.ts  src/env.ts  src/seed.ts
      src/core/byok/executor.ts  src/core/channel/types.ts  src/core/channel/channel-fetch.ts
      src/modules/chat.ts  src/modules/generate.ts
      scripts/byok-custom-model-test.mjs
新增：src/core/byok/quota/{plans,lua,store,service}.ts
      src/modules/byok-quota.ts
      scripts/byok-quota-test.mjs  scripts/byok-quota-unit-test.mjs
      docs/P1-byok-quota-audit.md  docs/P1-byok-quota-acceptance.md
      docs/P1-byok-custom-models-review.md
```

### 前端（未提交，仓库存在其他会话 WIP）

```
修改：src/router.tsx  src/layouts/admin-layout.tsx  src/services/api/lihuo-server.ts
新增/累计：src/services/api/byok.ts  src/components/layout/byok-channels.tsx
           src/pages/admin/quotas.tsx
```

---

## 11. 已知限制与风险

1. **真实 Redis 仅单节点验证**：使用 `redis-memory-server`（与生产 Redis 同协议），未覆盖 Cluster / Sentinel / ACL / TLS。hash tag 已按集群同槽设计。
2. **PostgreSQL 未迁移**：本期按要求不改造数据层。双实例验证时两个进程共用 SQLite 可运行，但 SQLite 仍只支持单实例；生产多实例必须先完成 Phase 5。
3. **全局硬上限只来自环境变量**：没有管理接口与 UI；调整需改配置并重启。
4. **请求体预检依赖 `Content-Length`**：chunked 无长度时跳过计划预检，仍受 Fastify `bodyLimit`（1MB）与上游响应上限约束；图片 multipart 还受 `maxUploadBytes` 限制。
5. **`byok_quota_usage_daily.rejected` 恒为 0**：拒绝明细在 `byok_quota_events`，未做聚合。
6. **计划变更后令牌桶按新速率回填**，不会瞬间充满；刚升级计划的用户可能短暂仍受旧令牌限制（最长 `burst/qps` 秒）。
7. **BYOK 视频仍不支持**，返回 `byok_video_unsupported`；自定义模型与本地渠道行为不变。
8. **日切固定 UTC**：`LIHUO_BYOK_QUOTA_DAY_TZ` 非 UTC 时生产校验直接拒绝启动。
9. **镜像 worker 在每个实例都会运行**：绝对值 upsert 保证幂等，但多实例会重复计算；迁移 PostgreSQL 后可改为单实例选主。
10. **Redis 故障时读接口回退 DB**：`/api/me/byok-quota` 仍可展示历史用量，但准入一律 503。

---

## 12. 下一阶段建议

1. **Phase 5：PostgreSQL 迁移**（表、索引、事务边界、任务 worker 原子 claim）。
2. 全局硬上限入库 + 管理端只读展示，减少改配置重启。
3. `rejected` 聚合与配额拒绝报表，便于运营判断是否需要调计划。
4. 计划变更时可选重置令牌桶（当前为按速率回填）。
5. 视频 BYOK 与配额（需先解决密钥生命周期与任务轮询绑定）。
