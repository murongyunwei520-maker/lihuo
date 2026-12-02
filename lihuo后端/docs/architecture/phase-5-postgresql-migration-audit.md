# Phase 5：PostgreSQL 迁移前审计

- 分支：`feature/p1-unified-channels`
- 基线：`f099ac6`（P1-5 验收）
- 审计范围：`lihuo后端` 全部 SQLite 数据访问、后台 Worker、计费与配额持久化
- 本阶段状态：**仅审计与设计；未修改任何源码、数据库或部署配置**
- 前端仓库存在其他会话的 123 个未提交改动，本轮未触碰

---

## 0. 结论摘要

| 项目 | 结果 |
|---|---|
| 数据表 | 32 张，38 个索引 |
| 数据库调用点 | 约 364 处（`getOne` 168 / `getAll` 63 / `run` 133），分布在 31 个文件 |
| 事务边界 | 16 个 `tx()` 块 |
| 后台 Worker | 3 个（任务轮询、渠道健康、BYOK 日用量镜像） |
| SQLite 专属语法 | 6 类，其中 4 类必须改写才能上 PG |
| 多实例并发风险 | 26 项：P0 8 项、P1 12 项、P2 6 项 |
| 是否具备进入 Phase 5.1 | **具备**，前置条件见第 13 节；最大阻塞是同步 DAL 的异步化 |

**一句话判断**：Schema 本身迁移不难，真正的成本在**数据访问层的同步语义**——`node:sqlite` 是同步 API，全部业务代码按同步方式书写；换成 `pg` 必须把 364 个调用点和 3 个 Worker 改成异步，并重新定义事务边界。这一步不做，任何"批量替换 SQL"都会失败。

---

## 1. 当前数据库架构

### 1.1 组件与调用链

```mermaid
flowchart TD
  subgraph API["Fastify 路由层（26 个模块）"]
    A1["认证 / 会话"]
    A2["账户 / 计费 / 积分 / 充值"]
    A3["渠道 / 模型目录 / 路由决策"]
    A4["BYOK 密钥 / 自定义模型 / 配额"]
    A5["任务 / 媒体 / 项目 / 素材"]
    A6["管理端 / 审计"]
  end

  subgraph CORE["核心逻辑"]
    C1["billing.ts<br/>reserve / settle / refund / credit"]
    C2["tasks.ts Worker<br/>claim / poll / settle / refund"]
    C3["channel/usage.ts<br/>日用量 upsert"]
    C4["byok/quota/service.ts<br/>准入账本 + 镜像 Worker"]
    C5["byok/keys.ts<br/>密钥 / 默认 Key / 模型映射"]
    C6["channel-health.ts Worker"]
  end

  subgraph DAL["数据访问层 src/db.ts"]
    D1["db() 单连接"]
    D2["tx() BEGIN IMMEDIATE<br/>全局 depth 计数"]
    D3["getOne / getAll / run<br/>同步 + ? 占位符"]
    D4["migrate()<br/>建表 + PRAGMA 补列"]
  end

  subgraph STORE["存储"]
    S1[("SQLite 文件<br/>WAL / foreign_keys=ON<br/>busy_timeout=5000")]
    S2[("Redis<br/>BYOK QPS/并发/日计数")]
    S3[("对象存储 / 本地磁盘<br/>媒体本体")]
  end

  API --> CORE --> DAL --> S1
  C4 --> S2
  A5 --> S3
```

### 1.2 关键事实

1. **单一连接**：`src/db.ts:19-29` 进程内只创建一个 `DatabaseSync`，所有查询串行。
2. **同步 API**：`DatabaseSync.prepare().get()/all()/run()` 全部同步返回，业务代码没有 `await`。
3. **事务是全局状态**：`tx()` 用模块级 `depth` 计数（`src/db.ts:32-48`），依赖"同一时刻只有一个逻辑事务"这个前提；该前提仅在同步单连接下成立。
4. **迁移内嵌在建表函数里**：`migrate()` 先 `CREATE TABLE IF NOT EXISTS`，再用 `PRAGMA table_info` 判断并 `ALTER TABLE` 补列（`src/db.ts:619-719`）。没有版本表。
5. **后台 Worker 与 API 同进程**：任务轮询、渠道健康、配额镜像都由 `setInterval` 驱动（`src/index.ts` 启动），每个实例都会各跑一份。
6. **Redis 已是外部状态**：BYOK 配额实时计数在 Redis，SQLite 只存账本与镜像，这部分本来就为多实例设计。

---

## 2. 数据表及字段清单

共 **32 张表 / 38 个索引**。以下按业务域分组；`PK` 主键、`FK` 外键、`UQ` 唯一。

### 2.1 身份、会话与审计（6 张）

| 表 | 字段 | 约束/索引 |
|---|---|---|
| `users` | `id` PK 自增、`username`、`password_hash`、`role`、`status`、`quota_cents`、`points`、`email`、`email_verified_at`、`display_name`、`avatar_media_key`、`last_login_at`、`deleted_at`、`created_at`、`updated_at`、`byok_quota_plan_id`、`byok_quota_overrides` | `username` UQ；`idx_users_email(email) WHERE email IS NOT NULL` UQ |
| `sessions` | `id` PK、`user_id` FK→users CASCADE、`token_hash`、`created_at`、`expires_at`、`last_seen_at`、`ip`、`user_agent` | `token_hash` UQ；`idx_sessions_user`、`idx_sessions_exp` |
| `login_attempts` | `id` PK、`username`、`ip`、`ok`、`created_at` | `idx_attempts(username, created_at)` |
| `email_verifications` | `id` PK、`user_id` FK CASCADE、`email`、`token_hash`、`expires_at`、`used_at`、`created_at` | `token_hash` UQ；`idx_email_verifications` |
| `password_resets` | `id` PK、`user_id` FK CASCADE、`token_hash`、`expires_at`、`used_at`、`ip`、`created_at` | `token_hash` UQ；`idx_resets_user` |
| `audit_logs` | `id` PK、`user_id`、`username`、`action`、`target`、`detail`、`ip`、`created_at` | `idx_audit_time` |

### 2.2 资金、积分与消费（5 张）

| 表 | 字段 | 约束/索引 |
|---|---|---|
| `credit_transactions` | `id` PK、`user_id` FK、`kind`、`amount_cents`、`balance_after`、`operator_id`、`reason`、`ref_id`、`created_at` | `idx_credit_user`；`idx_credit_ref(ref_id) WHERE NOT NULL` UQ |
| `point_packages` | `id` PK TEXT、`name`、`subtitle`、`price_cents`、`points`、`bonus_points`、`badge`、`highlights`(JSON TEXT)、`recommended`、`enabled`、`sort_order`、`created_at`、`updated_at` | — |
| `point_orders` | `id` PK TEXT、`user_id` FK、`package_id`、`package_name`、`price_cents`、`points`、`currency`、`status`、`payment_method`、`paid_at`、`confirmed_by`、`transaction_id`、`remark`、`created_at`、`updated_at` | `idx_orders_user`、`idx_orders_status` |
| `point_transactions` | `id` PK、`user_id` FK、`kind`、`amount`、`balance_after`、`operator_id`、`reason`、`ref_id`、`created_at` | `idx_points_user`；`idx_points_ref(ref_id) WHERE NOT NULL` UQ |
| `usage_records` | `id` PK、`user_id` FK、`model`、`endpoint`、`status`、`reserved_cents`、`cost_cents`、`prompt_tokens`、`completion_tokens`、`gateway_quota`、`gateway_request_id`、`channel_id`、`provider_model`、`upstream_cost_micros`、`route_reason`、`key_source`、`byok_key_id`、`idempotency_key`、`error`、`created_at`、`settled_at` | `idx_usage_user(user_id,id)`；`idx_usage_idem(user_id,idempotency_key) WHERE NOT NULL` UQ |

### 2.3 模型与平台渠道（8 张）

| 表 | 字段 | 约束/索引 |
|---|---|---|
| `models` | `model_id` PK TEXT、`display_name`、`provider`、`description`、`capability`、`supported_parameters`(JSON)、`default_parameters`(JSON)、`streaming`、`context_length`、`max_output_tokens`、`supports_vision`、`supports_tools`、`supports_video`、`enabled`、`created_at`、`updated_at` | — |
| `model_prices` | `model` PK、`in_cents_per_1k`、`out_cents_per_1k`、`enabled`、`updated_at` | — |
| `generation_prices` | `model` PK、`cents_per_call`、`enabled`、`updated_at` | — |
| `channels` | `id` PK TEXT、`name`、`provider_type`、`base_url`、`api_key_cipher`、`api_key_hint`、`api_key_version`、`api_key_updated_at`、`status`、`priority`、`weight`、`max_concurrency`、`timeout_ms`、`connect_timeout_ms`、`extra_headers`(JSON)、`provider_options`(JSON)、`health_status`、`consecutive_failures`、`last_health_check_at`、`last_error`、`source`、`created_at`、`updated_at` | `idx_channels_status(status, priority DESC)` |
| `channel_models` | `id` PK、`channel_id` FK→channels CASCADE、`model_id`、`provider_model`、`enabled`、`context_length`、`max_output_tokens`、`supports_streaming/vision/tools/video`、`upstream_in_micros_per_1k`、`upstream_out_micros_per_1k`、`upstream_call_micros`、`params_override`(JSON)、`created_at`、`updated_at` | `UNIQUE(channel_id, provider_model)`；`idx_channel_models_model`、`idx_channel_models_channel` |
| `route_decisions` | `id` PK、`request_id`、`user_id`、`endpoint`、`model_id`、`channel_id`、`provider_model`、`attempt`、`reason`、`candidates`(JSON)、`status`、`error_code`、`key_source`、`byok_key_id`、`latency_ms`、`created_at` | `idx_route_created`、`idx_route_channel` |
| `channel_model_usage_daily` | `channel_id`、`day`、`model_id`、`requests`、`success`、`failed`、`prompt_tokens`、`completion_tokens`、`upstream_cost_micros`、`sales_cents`、`latency_sum_ms`、`latency_samples` | PK `(channel_id, day, model_id)`；`idx_channel_usage_day` |
| `channel_health_checks` | `id` PK、`channel_id` FK CASCADE、`ok`、`status_code`、`latency_ms`、`error`、`checked_at` | `idx_health_channel` |

### 2.4 BYOK 密钥与自定义模型（3 张）

| 表 | 字段 | 约束/索引 |
|---|---|---|
| `user_api_keys` | `id` PK TEXT、`user_id` FK CASCADE、`name`、`provider_type`、`base_url`、`api_key_cipher`、`api_key_hint`、`api_key_version`、`is_default`、`last_test_at`、`last_test_ok`、`last_error`、`last_used_at`、`last_call_status`、`call_count`、`fail_count`、`models_migrated_at`、`deleted_at`、`created_at`、`updated_at` | `idx_byok_user`；`idx_byok_default(user_id) WHERE is_default=1 AND deleted_at IS NULL` UQ |
| `user_key_models` | `id` PK、`key_id` FK CASCADE、`model_id`、`provider_model`、`model_source`、`enabled`、`created_at`、`updated_at` | `UNIQUE(key_id, model_id)`；`idx_key_models_key` |
| `user_models` | `id` PK TEXT、`user_id` FK CASCADE、`name`、`provider_type`、`capability`、`supports_streaming/vision/tools`、`context_length`、`max_output_tokens`、`supported_parameters`(JSON)、`created_at`、`updated_at`、`deleted_at` | `idx_user_models_user`；`idx_user_models_name(user_id,name) WHERE deleted_at IS NULL` UQ |

### 2.5 BYOK 资源配额（4 张）

| 表 | 字段 | 约束/索引 |
|---|---|---|
| `byok_quota_plans` | `id` PK TEXT、`name`、`description`、`enabled`、`is_default`、`version`、15 个配额字段、`created_at`、`updated_at` | `idx_byok_quota_plan_default(is_default) WHERE is_default=1` UQ |
| `byok_quota_usage_daily` | `user_id`、`day`、`requests`、`chat_requests`、`image_requests`、`audio_requests`、`stream_requests`、`rejected`、`updated_at` | PK `(user_id, day)` |
| `byok_quota_admissions` | `id` PK、`request_id` UQ、`user_id`、`day`、`category`、`idempotency_key_hash`、`counted`、`created_at`、`mirrored_at` | `idx_byok_quota_admissions_idem(user_id,hash) WHERE NOT NULL` UQ；`(user_id,day,category)`；`(mirrored_at) WHERE IS NULL` |
| `byok_quota_events` | `id` PK、`request_id`、`user_id`、`dimension`、`outcome`、`limit_value`、`observed`、`endpoint`、`model_id`、`model_source`、`retry_after`、`created_at` | `idx_byok_quota_events_user` |

### 2.6 任务、媒体与项目（6 张）

| 表 | 字段 | 约束/索引 |
|---|---|---|
| `tasks` | `id` PK TEXT、`user_id` FK、`project_id`、`node_id`、`type`、`model`、`status`、`provider_task_id`、`provider_request_id`、`channel_id`、`provider_model`、`request`(JSON)、`result`(JSON)、`error_code`、`attempts`、`lease_until`、`usage_record_id`、`created_at`、`started_at`、`finished_at` | `idx_tasks_user`、`idx_tasks_status(status, lease_until)` |
| `media` | `key` PK TEXT、`user_id` FK、`sha256`、`bytes`、`mime`、`width`、`height`、`duration_ms`、`created_at`、`confirmed_at` | `idx_media_user` |
| `media_uploads` | `key` PK、`user_id` FK、`mime`、`declared_bytes`、`status`、`expires_at`、`created_at`、`consumed_at`、`media_key` | `idx_uploads_user` |
| `assets` | `user_id` FK、`id`、`kind`、`title`、`cover_media_key`、`tags`(JSON)、`source`、`note`、`metadata`(JSON)、`created_at`、`updated_at` | PK `(user_id, id)` |
| `projects` | `user_id` FK、`id`、`title`、`revision`、`schema_version`、`payload`(JSON)、`node_count`、`connection_count`、`cover_media_key`、`created_at`、`updated_at`、`deleted_at` | PK `(user_id,id)`；`idx_projects_list` |
| `project_versions` | `id` PK、`user_id` FK、`project_id`、`revision`、`title`、`payload`(JSON)、`node_count`、`connection_count`、`label`、`created_at` | `idx_versions_project` |

---

## 3. SQLite 专属语法清单

| # | 语法/特性 | 位置 | 数量 | PostgreSQL 处理 | 风险 |
|---|---|---|---|---|---|
| 1 | `?` 位置占位符 | 全部 SQL | ~364 处 | 改为 `$1..$n`；建议在 DAL 里做安全转换（跳过字符串字面量） | 中：手改易错，转换器需测试 |
| 2 | `INTEGER PRIMARY KEY AUTOINCREMENT` | 14 张表 | 14 | `BIGINT GENERATED BY DEFAULT AS IDENTITY` | 中：`pg` 返回 int8 为字符串，需 `setTypeParser(20, Number)` |
| 3 | `lastInsertRowid` | `db.ts:743`、admin/auth/billing/points/channels | 6 处语句 | `INSERT ... RETURNING id` | 中：需新增 `insertReturningId()` 或让 `run()` 识别 INSERT |
| 4 | `PRAGMA table_info()` 补列 | `db.ts:620-718` | 11 组 | 版本化迁移 + `information_schema.columns` 查询 | 低：整体替换为迁移系统 |
| 5 | `INSERT OR IGNORE` | `quota/service.ts:115`（准入账本） | 1 | `INSERT ... ON CONFLICT DO NOTHING` | 低 |
| 6 | `PRAGMA journal_mode/busy_timeout/foreign_keys` | `db.ts:23-25` | 3 | PG 无需；连接池参数替代 | 低 |
| 7 | `BEGIN IMMEDIATE` | `db.ts:36` | 1 | `BEGIN`（默认 READ COMMITTED） | 高：并发语义变化，见第 7 节 |
| 8 | `ON CONFLICT ... DO UPDATE` | registry/usage/media/keys/service | 6 | PG 同名语法兼容 | 低（`excluded` 语义一致） |
| 9 | 部分索引 `WHERE ...` | users/credit/points/usage/byok | 7 | PG 支持 | 低 |
| 10 | 动态 `IN (${placeholders})` | `quota/service.ts:346` | 1 | 生成 `$n` 列表 | 低 |
| 11 | `changes` 影响行数 | 条件更新判断 | 20+ | `pg` 的 `rowCount` | 低 |
| 12 | 布尔用 `INTEGER 0/1` | 全表 | 30+ 列 | 建议保留 `SMALLINT`，避免 `1` 写入 BOOLEAN 报错 | 中：若改 BOOLEAN，需统一改读写 |
| 13 | 整数时间戳（unix 秒） | 全表 | 20+ 列 | 保留 `BIGINT` 秒；可选增加 `timestamptz` 生成列 | 低 |
| 14 | 金额整数「分」/上游成本「微分」 | 资金相关 | 10+ 列 | 保留 `BIGINT`，禁止 `NUMERIC`/浮点 | 低 |

**未使用**（已确认，无需处理）：`json_extract`/`json_each`、`GLOB`、`REGEXP`、`WITHOUT ROWID`、`COLLATE NOCASE`、`strftime`/`datetime`、`IIF`、触发器、视图、存储过程。

---

## 4. 数据访问层文件清单

共 31 个文件直接依赖 `src/db.ts`。按调用量排序：

| 文件 | 调用数 | 职责 | 迁移关注点 |
|---|---:|---|---|
| `src/modules/point-shop.ts` | 35 | 套餐、下单、支付、退款 | 支付/退款事务、条件更新 |
| `src/modules/channels.ts` | 34 | 渠道 CRUD、绑定、探活、用量 | 删除保护竞态 |
| `src/modules/billing.ts` | 33 | 预扣/结算/退款/入账 | **核心事务边界** |
| `src/core/byok/keys.ts` | 30 | 密钥 CRUD、默认 Key、模型映射 | 唯一默认 Key 并发 |
| `src/modules/auth.ts` | 29 | 注册/登录/会话/找回 | `lastInsertRowid`、登录限流 |
| `src/modules/tasks.ts` | 17 | 任务创建/轮询/取消 | **Worker 原子 Claim** |
| `src/core/byok/quota/plans.ts` | 17 | 配额计划与用户覆盖 | 默认计划唯一索引 |
| `src/modules/media.ts` | 15 | 上传意图与确认 | 两段写入未合并事务 |
| `src/modules/projects.ts` | 14 | 项目保存/导入 | 最后写入覆盖 |
| `src/modules/admin.ts` | 13 | 用户管理、统计 | 余额只走 credit |
| `src/core/registry.ts` | 13 | 模型目录与价格 | 删除保护、两段删除 |
| `src/modules/versions.ts` | 12 | 版本留档与清理 | 事务内子查询 |
| `src/modules/assets.ts` | 11 | 素材 CRUD | 简单 |
| `src/core/byok/quota/service.ts` | 11 | 准入账本、镜像、清理 | **多实例幂等** |
| `src/core/session.ts` | 10 | 会话解析与撤销 | 每请求 2–3 次查询 |
| `src/core/byok/models.ts` | 9 | 用户自定义模型 | 软删除唯一名 |
| `src/modules/points.ts` | 8 | 积分余额与流水 | 读改写丢更新 |
| `src/modules/channel-health.ts` | 8 | 健康检查与清理 | 连续失败计数丢更新 |
| `src/core/channel/migrate.ts` | 8 | 旧配置迁移为默认渠道 | 启动期并发 |
| `src/seed.ts` | 6 | 管理员/套餐/演示数据 | 启动期并发 |
| `src/core/channel/router.ts` | 5 | 选路读模型/渠道 | 只读 |
| `src/db.ts` | 4 | 连接、事务、工具 | **全部重写** |
| `src/core/channel/usage.ts` | 4 | 渠道日用量 upsert | 原子 upsert（已兼容） |
| `src/core/channel/executor.ts` | 4 | 路由决策落库 | 异步 fire-and-forget |
| `src/modules/models.ts` | 3 | 管理端模型接口 | 简单 |
| `src/modules/generate.ts` | 2 | 同步生成计费 | 预扣/结算 |
| `src/modules/chat.ts` | 2 | 对话计费 | 预扣/结算/中断退款 |
| `src/modules/byok-quota.ts` | 2 | 配额管理接口 | 简单 |
| `src/core/byok/usage.ts` | 1 | BYOK 用量记录 | 统计型写入 |
| `src/core/byok/executor.ts` | 1 | BYOK 路由决策 | 统计型写入 |

**直接依赖 SQLite 的测试/工具（8 个）**：

`migration-test.mjs`、`byok-schema-migration-test.mjs`（PRAGMA 断言）、`byok-test.mjs`、`byok-custom-model-test.mjs`、`byok-quota-test.mjs`、`channel-test.mjs`、`channel-unify-test.mjs`、`provider-request-id-test.mjs`（直接 `new DatabaseSync(DB_PATH)` 校验密文、账本、镜像）。

---

## 5. 多实例并发风险清单

严重度：P0 = 会导致错误计费/重复执行/数据错乱；P1 = 特定并发下行为不一致；P2 = 运维或性能问题。

### 5.1 P0（8 项）

| ID | 问题 | 位置 | 现状 | 多实例后果 |
|---|---|---|---|---|
| C-01 | DAL 全同步，无法接 PG | `src/db.ts` + 31 文件 | `DatabaseSync` 同步 API | 直接阻塞迁移，不是并发问题但列在此处作为总闸门 |
| C-02 | `tx()` 用进程级 `depth` 计数 | `db.ts:32-48` | 依赖同步单连接 | 异步化后两个请求会共享同一 depth，事务相互串扰/提前提交 |
| C-03 | 任务领取是 SELECT → UPDATE，无所有权 | `tasks.ts:100-108` | 两个 Worker 都能读到同一批 due | 同一任务被多个实例同时轮询，重复拉取产物、重复结算 |
| C-04 | 任务成功：状态迁移与结算分离 | `tasks.ts:205-248` | 先改状态，再 `settle` | 中间崩溃 → 任务成功但预扣未结算；或两个实例都取到产物写两份 media |
| C-05 | 任务失败：状态迁移与退款分离 | `tasks.ts:256-268` | 先改状态，再 `refund` | 中间崩溃 → 任务失败但钱未退 |
| C-06 | 取消：状态迁移与退款分离 | `tasks.ts:410-415` | 先 canceled，再 refund | 同上 |
| C-07 | `credit()` / `awardPoints()` 读改写余额 | `billing.ts:245-277`、`points.ts:29-61` | 读余额 → 算新值 → 写绝对值 | PG 并发下丢失更新，余额与流水不一致 |
| C-08 | 没有孤儿预扣回收 | 全项目 | `reserved` 只在请求内 settle/refund | 进程崩溃后预扣永久占用用户余额 |

### 5.2 P1（12 项）

| ID | 问题 | 位置 | 说明 |
|---|---|---|---|
| C-09 | 日消费上限是"先查后插" | `billing.ts:94` | 并发请求可同时通过上限检查 |
| C-10 | 渠道连续失败计数读改写 | `channel-health.ts:54-70` | 多实例同时探活会丢计数 |
| C-11 | 健康 Worker 每实例各跑一份 | `channel-health.ts:92-137` | 重复探活、重复写历史；非致命 |
| C-12 | 启动 seed 是 check-then-insert | `seed.ts:18-25`、`migrate.ts:19-20` | 多实例同时启动可能重复建管理员/渠道，唯一约束会让其中一个实例启动失败 |
| C-13 | 默认 Key 提升无并发保护 | `keys.ts:111-118` | 同一用户并发创建两个 Key，部分唯一索引冲突 |
| C-14 | 订单支付未检查条件更新结果 | `point-shop.ts:114-137` | 依赖 `refId` 唯一索引兜底；失败信息不精确 |
| C-15 | 重复退款返回 409 而非幂等成功 | `point-shop.ts:386-417` | 重试语义不友好 |
| C-16 | 媒体确认：插入 media 与消费 upload 分离 | `media.ts:165-186` | 中间崩溃留下"已上传但意图未消费"，可重试，影响小 |
| C-17 | `deleteModel` 两条 DELETE 未合并事务 | `registry.ts:328-342` | 中间崩溃留下无价格的模型 |
| C-18 | 渠道删除 check-then-delete | `channels.ts:386-395` | 并发删除第二个返回成功但删 0 行 |
| C-19 | `usage_records` 缺 `(user_id, created_at)` 索引 | schema | 日/月汇总随数据增长变慢 |
| C-20 | 项目保存无 revision 乐观锁 | `projects.ts` 保存逻辑 | 多设备并发保存，后写覆盖先写 |

### 5.3 P2（6 项）

| ID | 问题 | 说明 |
|---|---|---|
| C-21 | 配额镜像/清理在每个实例运行 | 绝对值 upsert 幂等，仅重复计算 |
| C-22 | 路由日志/健康历史清理每实例运行 | `DELETE` 幂等，锁竞争轻微 |
| C-23 | 会话解析每请求 2–3 次查询 | PG 下建议合并为一次 JOIN |
| C-24 | 无连接池/语句超时配置 | 迁移时必须补齐 |
| C-25 | 无数据库迁移版本表 | 迁移系统要新建 |
| C-26 | 无备份/PITR 流程 | 运维方案缺口 |

---

## 6. Worker 原子 Claim 设计

### 6.1 现有状态机

```
queued ──(worker 领取)──> running ──(上游成功)──> succeeded
   │                        │
   │                        ├──(上游失败/超时/404)──> failed + refund
   │                        └──(用户取消)──> cancel_requested ──> canceled + refund
   └──(创建即 running，当前实现没有 queued)
```

当前实现要点：
- `lease_until` 同时充当"下次轮询时间"和"崩溃恢复租约"，5 秒。
- `attempts` 每次领取 +1，达到 5 次判失败。
- 终态迁移都用条件 UPDATE（`WHERE status='running'` / `IN (...)`），**终态之间不会互相覆盖**。
- 领取（`UPDATE lease_until`）**没有条件、没有 owner**，这是重复轮询的根因。

### 6.2 PostgreSQL 原子 Claim

推荐 `FOR UPDATE SKIP LOCKED`，与现有模型**完全适配**：任务是行级实体、领取即短租约、无跨行依赖。

```sql
WITH due AS (
  SELECT id
  FROM tasks
  WHERE status = 'running'
    AND (lease_until IS NULL OR lease_until <= $1)
  ORDER BY created_at
  LIMIT $2
  FOR UPDATE SKIP LOCKED
)
UPDATE tasks t
   SET lease_until = $1 + $3,
       attempts    = attempts + 1
  FROM due
 WHERE t.id = due.id
RETURNING t.*;
```

要点：
1. `SKIP LOCKED` 保证同一行不会被两个 Worker 同时领取；不同 Worker 并行处理不同任务。
2. `RETURNING *` 直接拿到领取后的快照，省掉一次 SELECT。
3. 建议加 `lease_owner TEXT`（实例 ID/进程 ID）便于诊断；不参与正确性。
4. 领取后仍需**心跳**：长轮询（>5s）时 `UPDATE tasks SET lease_until = now()+30 WHERE id=$1 AND status='running'`；否则租约过期会被其他 Worker 重新领取。
5. 崩溃恢复：租约自然过期即可，无需额外清理；`attempts` 达到上限后走失败 + 退款。
6. 超时任务：
   ```sql
   UPDATE tasks
      SET status='failed', error_code='timeout', finished_at=$1, lease_until=NULL
    WHERE status='running' AND created_at < $2
   RETURNING id, usage_record_id;
   ```
   退款必须在同一事务内完成（见 7.4）。

### 6.3 终态竞争处理

| 竞争 | 现有条件更新 | PG 下是否足够 |
|---|---|---|
| 成功 vs 取消 | `WHERE status='running'` | 足够；取消先到则成功更新 0 行，丢弃产物并退款 |
| 失败 vs 成功 | 两者都要求 `running` | 足够，只有一个能迁移 |
| 取消 vs 取消 | `cancel_requested` 占位 | 足够 |
| 超时 vs 成功 | 超时要求 `running` | 足够 |

结论：**终态迁移本身已经原子**，缺的是"状态迁移 + 资金动作"的同事务。

---

## 7. 计费与事务边界分析

### 7.1 现状

| 操作 | 事务 | 关键语句 | 幂等机制 |
|---|---|---|---|
| `reserve` 预扣 | ✅ `tx` | 条件扣款 `WHERE quota_cents >= ?` + 插流水 | `(user_id, idempotency_key)` 唯一索引，捕获 UNIQUE |
| `settle` 结算 | ✅ `tx` | `UPDATE ... WHERE status='reserved'` + 多退少补 | 条件更新，重复调用直接返回余额 |
| `refund` 退款 | ✅ `tx` | `UPDATE ... WHERE status='reserved'` + 加回余额 | 条件更新 |
| `credit` 入账 | ✅ `tx` | 读余额 → 写绝对值 → 插流水 | `ref_id` 唯一索引 |
| `awardPoints` | ✅ `tx` | 同上（积分） | `ref_id` 唯一索引 |
| 订单支付 | ✅ `tx` | 条件更新订单 + 发积分 + 回写 transaction_id | `order:<id>` 唯一 |
| 订单退款 | ✅ `tx` | 反向积分 + 改状态 | `refund:<id>` 唯一 |
| 任务成功 | ❌ | 改状态 → `settle` → 渠道统计 | 条件更新 |
| 任务失败/取消 | ❌ | 改状态 → `refund` | 条件更新 |

### 7.2 并发扣费

`reserve` 的条件更新 `UPDATE users SET quota_cents = quota_cents - $2 WHERE id=$1 AND quota_cents >= $2` 在 PG 下**本身就是安全的**：行锁 + 条件判断，不会扣成负数。问题在前置的 `SELECT` 只用于报错文案与余额返回，不参与正确性。

`spentTodayCents` 的上限检查是软约束：两个并发请求可能都通过。若要求硬上限，需要：
- 单行计数器（`users.daily_spent_cents` + `daily_spent_day`），在同一事务内原子加；或
- `SELECT ... FOR UPDATE` 锁用户行后再统计。

建议：**保持软上限**（与现状一致），在文档中明确；如需硬上限另开任务。

### 7.3 `credit` / `awardPoints` 必须改原子更新

现状：
```ts
const user = getOne(`SELECT quota_cents FROM users WHERE id=?`);
const after = user.quota_cents + amount;      // 读改写
run(`UPDATE users SET quota_cents = ? WHERE id=?`, after);
run(`INSERT INTO credit_transactions (..., balance_after) VALUES (...)`);
```
PG 两个并发 credit 会丢一次。改为：

```sql
UPDATE users
   SET quota_cents = quota_cents + $2, updated_at = $3
 WHERE id = $1
   AND quota_cents + $2 >= 0
RETURNING quota_cents;
```
0 行 → 余额不足或用户不存在。拿到 `balance_after` 后再插流水，仍在同一事务。积分同理。

### 7.4 任务与资金必须同事务

推荐把"终态迁移 + 资金动作"合并：

```sql
BEGIN;
UPDATE tasks
   SET status='succeeded', result=$2, finished_at=$3, lease_until=NULL
 WHERE id=$1 AND status='running'
RETURNING usage_record_id;
-- 0 行：已被取消/超时，ROLLBACK 并清理产物
UPDATE usage_records
   SET status='settled', cost_cents=$4, ...
 WHERE id=$5 AND status='reserved';
UPDATE users SET quota_cents = quota_cents + $6 WHERE id=$7;  -- 多退少补
INSERT INTO channel_model_usage_daily ... ON CONFLICT ...;
COMMIT;
```

失败/取消同理：`UPDATE tasks ... RETURNING usage_record_id` + `UPDATE usage_records ... WHERE status='reserved'` + 加回余额。

注意：**产物落盘（对象存储）不能进数据库事务**。现有顺序（先写对象存储与 media，再迁移状态）应保留；状态迁移失败时删除产物（已实现）。只需把状态迁移之后的 DB 动作收进同一事务。

### 7.5 隔离级别

- 默认 `READ COMMITTED` 足够：所有关键写都是条件 UPDATE + 唯一约束。
- 不需要 `SERIALIZABLE`；若引入，需处理序列化失败重试，收益不大。
- 事务尽量短：不要把上游 HTTP 调用放进事务（当前没有，保持）。

### 7.6 孤儿预扣回收（新增）

建议增加低频 Worker（每 5 分钟）：

```sql
SELECT id, user_id, reserved_cents
FROM usage_records
WHERE status='reserved' AND created_at < $1   -- 例如 30 分钟前
LIMIT 100;
```
逐条 `refund(id, 'stale_reserved')`（本身幂等）。注意排除仍在进行的视频任务：`NOT EXISTS (SELECT 1 FROM tasks WHERE usage_record_id = usage_records.id AND status IN ('running','cancel_requested'))`。

---

## 8. BYOK 配额持久化方案（不变更 Redis 权威）

### 8.1 现状回顾

```
请求 → admitByok
      ├─ 请求体检查（Content-Length）
      ├─ 幂等查询 byok_quota_admissions
      ├─ Redis ensureDay（缺失时从账本回填）
      ├─ Redis Lua 原子准入（用户 + 全局）
      ├─ 写 byok_quota_admissions（WAL，失败→503 + 释放租约）
      └─ 返回 lease，finally 释放

每 5s：flushQuotaMirror
      ├─ 取 mirrored_at IS NULL 的账本
      ├─ 按 (user_id, day) 从账本重算绝对值
      ├─ upsert byok_quota_usage_daily（绝对值）
      └─ 标记 mirrored_at
每小时：pruneQuotaLedger（30 天）
```

### 8.2 PostgreSQL 映射

| 对象 | PG 类型 | 说明 |
|---|---|---|
| `byok_quota_admissions.id` | `BIGINT IDENTITY` | 仅内部排序 |
| `request_id` | `TEXT UNIQUE` | 服务端生成，带随机后缀 |
| `idempotency_key_hash` | `TEXT` | 部分唯一索引 `(user_id, hash) WHERE hash IS NOT NULL` |
| `mirrored_at` | `BIGINT` | NULL 表示未镜像；部分索引 `WHERE mirrored_at IS NULL` |
| `byok_quota_usage_daily` | 复合 PK | `INSERT ... ON CONFLICT (user_id, day) DO UPDATE SET ... = EXCLUDED....` 绝对值 |

### 8.3 多实例下的一致性

- **镜像幂等**：绝对值 upsert，两个实例同时处理同一批账本结果相同；`mirrored_at` 更新带 `AND mirrored_at IS NULL`，只有一个实例计数。
- **不会丢账**：镜像失败保留 `mirrored_at=NULL`，下一轮重试；账本是事实源。
- **不会重复入账**：`usage_daily` 是快照不是累加。
- **Redis 丢失**：`ensureDay` 抢 `day:init` 锁后从账本 `GROUP BY category` 回填；账本不可用才退回 `usage_daily`。
- **建议增强（可选）**：镜像 Worker 用 `pg_try_advisory_lock(hashtext('lihuo:quota-mirror'))` 选主，避免 N 个实例重复计算；不选主也正确。

### 8.4 需要保持的约束

1. Redis 仍是实时权威；PG 不参与每次准入。
2. 账本写入必须在返回 2xx 之前完成（现状如此）。
3. 账本/事件的清理只删 30 天前；日聚合长期保留。
4. 不允许把 `byok_quota_events` 当作计费依据。

---

## 9. PostgreSQL 目标架构

### 9.1 表结构映射规则

| SQLite | PostgreSQL | 说明 |
|---|---|---|
| `INTEGER PRIMARY KEY AUTOINCREMENT` | `BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY` | 允许显式导入旧 ID（`OVERRIDING SYSTEM VALUE` 或 BY DEFAULT） |
| `TEXT PRIMARY KEY` | `TEXT PRIMARY KEY` | 随机 ID，无需变更 |
| 复合主键 | 同名复合主键 | `projects(user_id,id)`、`assets`、`channel_model_usage_daily`、`byok_quota_usage_daily` |
| `INTEGER`（布尔语义） | `SMALLINT NOT NULL DEFAULT 0 CHECK (col IN (0,1))` | 保持读写不变 |
| `INTEGER`（时间戳） | `BIGINT` | unix 秒；不用 `TIMESTAMPTZ`，避免全量改代码 |
| `INTEGER`（金额/微分为单位） | `BIGINT` | 禁止 `NUMERIC`/浮点；`SUM()` 返回 numeric → 统一 `Number()` |
| `INTEGER`（计数/天数/毫秒） | `INTEGER` | `day`（YYYYMMDD 或 epoch day）、`latency_ms` |
| `TEXT`（JSON） | `TEXT` | 保留 `JSON.parse`/`JSON.stringify`；本期不改 `JSONB` |
| `TEXT` 枚举 | `TEXT` + 可选 `CHECK` | 校验仍在应用层；`CHECK` 只防脏数据 |

### 9.2 ID 策略

- 保留现有：用户/流水用自增 BIGINT；业务实体用随机 TEXT（`newId()`）。
- 不建议改 UUID：会波及 URL、前端、测试与日志。
- `pg` 默认把 `int8` 解析为字符串，必须：
  ```ts
  import pg from "pg";
  pg.types.setTypeParser(20, (v) => Number(v));   // int8
  pg.types.setTypeParser(1700, (v) => Number(v)); // numeric（SUM）
  ```
  否则 `quota_cents + amount` 会变成字符串拼接。
- 迁移后必须 `setval(pg_get_serial_sequence(...), MAX(id))`，否则自增冲突。

### 9.3 时间策略

- 全部保留 `BIGINT` unix 秒，应用层 `now()` 不变。
- 可选的运维友好增强（不影响业务）：
  ```sql
  ALTER TABLE usage_records
    ADD COLUMN created_at_ts timestamptz
    GENERATED ALWAYS AS (to_timestamp(created_at)) STORED;
  ```
  仅用于报表与人工排查，不替换原列。
- 时区：日切继续 UTC（`quotaDay`、`todayStart`、`dayOf` 已按 UTC）。

### 9.4 金额与精度

- 人民币：整数「分」→ `BIGINT`。
- 上游成本：整数「微分」→ `BIGINT`；售价与成本永不同表换算。
- 禁止在 SQL 里做浮点除法；毛利率在应用层用整数计算（现状如此）。
- 汇总查询返回 `numeric`，DAL 统一 `Number()`，并在测试中断言类型。

### 9.5 JSON 字段

保持 `TEXT`，原因：
1. 全部读写都走 `parseJson()`/`JSON.stringify()`，改 `JSONB` 会返回对象，`parseJson` 会误判。
2. 现有查询没有任何 JSON 路径检索。
3. 后续如需检索，可加生成列 + GIN 索引，不必改存储类型。

涉及字段：`models.supported_parameters/default_parameters`、`point_packages.highlights`、`projects.payload`、`project_versions.payload`、`assets.tags/metadata`、`channels.extra_headers/provider_options`、`channel_models.params_override`、`route_decisions.candidates`、`tasks.request/result`、`users.byok_quota_overrides`。

### 9.6 外键与唯一约束

- 保留全部现有 FK 与 `ON DELETE CASCADE`。
- 建议补充：
  - `usage_records.user_id` 已有 FK；`tasks.usage_record_id` 建议加 FK（`ON DELETE SET NULL`）——当前无 FK。
  - `channel_models.model_id`、`user_key_models.model_id` 不建议加 FK 到 `models`：BYOK 自定义模型不是平台模型，且平台模型允许被删除后由应用层保护。
  - `byok_quota_plans` 默认唯一索引保留。
- 唯一约束是幂等基石，迁移时必须逐条核对（见 2.x 表清单 UQ 列）。

### 9.7 索引设计

保留 38 个现有索引，新增建议：

| 索引 | 用途 |
|---|---|
| `usage_records(user_id, created_at)` | 今日/本月消费汇总（当前只有 `(user_id,id)`） |
| `usage_records(status, created_at) WHERE status='reserved'` | 孤儿预扣回收 |
| `tasks(status, created_at) WHERE status='running'` | 超时扫描 |
| `tasks(status, lease_until) WHERE status='running'` | 原子 Claim（可复用现有 `idx_tasks_status`） |
| `route_decisions(created_at)` 已有 | 30 天清理 |
| `byok_quota_events(created_at)` | 30 天清理 |

### 9.8 事务边界

| 边界 | 内容 |
|---|---|
| T1 预扣 | `SELECT 余额（FOR UPDATE 可选）` → 条件扣款 → 插 usage |
| T2 结算 | 条件改 usage → 多退少补 → 返回余额 |
| T3 退款 | 条件改 usage → 加回余额 |
| T4 入账/积分 | 原子 UPDATE ... RETURNING → 插流水 |
| T5 订单支付 | 条件改订单 → 发积分 → 回写 transaction_id |
| T6 订单退款 | 反向积分 → 改订单 |
| T7 任务成功 | 条件改任务 → 结算 → （渠道统计可异步） |
| T8 任务失败/取消 | 条件改任务 → 退款 |
| T9 项目导入 | 循环 upsert（保持单事务，限制 200 条） |
| T10 版本留档 | 插版本 + 裁剪旧版 |

**不在事务内**：上游 HTTP、对象存储、审计日志、路由决策、渠道统计、Redis。

### 9.9 连接池

```ts
new Pool({
  host, port, database, user, password,
  max: env.db.poolMax,                 // 建议 10（单实例），按实例数调整
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 30_000,
  query_timeout: 30_000,
  application_name: "lihuo-api",
});
```
- 总连接数 = 实例数 × `poolMax` + Worker 余量，必须小于 PG `max_connections`（或走 PgBouncer）。
- 事务模式 PgBouncer 下不能用会话级 advisory lock；迁移锁用事务级 `pg_advisory_xact_lock`。
- 健康检查：`SELECT 1`；`/health` 增加 DB 探测（带 1s 超时）。

### 9.10 迁移版本管理

```
db/migrations/
  0001_baseline.sql        -- 32 张表 + 38 索引（由现有 schema 生成）
  0002_indexes.sql         -- 新增索引
  0003_constraints.sql     -- 可选 CHECK / FK 补充
```
- `schema_migrations(version TEXT PRIMARY KEY, checksum TEXT, applied_at TIMESTAMPTZ)`。
- 启动时：
  ```sql
  SELECT pg_advisory_xact_lock(829173645);
  -- 读取已应用版本，按序执行未应用文件
  ```
- 禁止在业务代码里再写 `PRAGMA table_info` 式补列；新变更一律新增迁移文件。
- 每个迁移文件必须幂等或包在事务内（DDL 在 PG 可事务）。

### 9.11 多实例 Worker 竞争控制

| Worker | 方案 |
|---|---|
| 任务轮询 | `FOR UPDATE SKIP LOCKED` + 租约 + 心跳（第 6 节） |
| 渠道健康 | `pg_try_advisory_lock` 选主，或按渠道行 `FOR UPDATE SKIP LOCKED` 领取 |
| 配额镜像 | 绝对值 upsert 已幂等；可选 advisory lock 减少重复 |
| 孤儿预扣回收 | 单实例选主 + 条件更新 |
| 启动 seed | `pg_advisory_xact_lock` 包裹 `bootstrapAdmin` / 默认渠道 / 默认计划 |

### 9.12 备份与恢复

- 每日 `pg_dump -Fc` 全量 + WAL 归档（PITR），保留 14–30 天。
- 恢复演练每季度一次，验证：全量恢复 + 指定时间点恢复。
- 迁移前额外做一次 SQLite 文件冷备（`VACUUM INTO` 或直接复制 WAL 检查点后的文件）。
- 对象存储与数据库备份分离；数据库只存 key，恢复后对象仍在。

---

## 10. 分阶段迁移计划

> **路线图状态（2026-11-25 更新）**
>
> 本节 5.1–5.3 为历史计划，均已完成并通过验收，原有记录与结论保留不动。
> 5.4 之后的最新阶段划分（新增 5.3K 前置、5.4 进入条件、5.5 生产验证范围、Phase 5 之后建设顺序）
> 以 `docs/architecture/phase-5-roadmap.md` 为准；本节 5.4 / 5.5 表格保留作为原始设计依据，
> 不再作为执行入口。旧文中的「32 张表 / 38 个索引」基线已过时（当前 37 表 / 47 索引），
> 5.4 实施时必须按执行时的 `schema_migrations` 重新生成基线。

> 原则：先改访问层（不改行为），再换驱动；先单实例，再多实例。每阶段都可独立回滚。

### Phase 5.1 数据库访问层适配（最大工作量）

| 项目 | 内容 |
|---|---|
| 修改文件 | `src/db.ts` 重写为异步门面；31 个数据访问文件补 `await`；`src/http/context.ts` 的 `attachUser`/`requireUser` 改异步；`src/core/audit.ts`、`core/channel/usage.ts`、`core/byok/usage.ts`、`core/channel/executor.ts` 的统计写入改为 `void ...catch()` |
| 具体内容 | 定义 `query/queryOne/execute/tx` 异步接口；SQLite 实现用 `Promise.resolve()` 包装同步调用，行为零变化；`tx` 改为 `AsyncLocalStorage<Client>`，嵌套复用；去掉全局 `depth`；`run()` 增加 `insertReturningId()` |
| 数据风险 | 无 Schema 变更；风险在漏 `await` 导致顺序错乱（结算先于预扣等） |
| 兼容性 | 对外 API 不变；内部函数变 Promise；测试脚本不受影响（仍用 HTTP） |
| 测试方法 | 全量 488 项断言；`tsc` 必须零错误；对 `reserve/settle/refund` 增加调用顺序单测 |
| 验收标准 | 同一 SQLite 库上行为与基线一致；无未处理 Promise rejection；`tx` 嵌套测试通过 |
| 回滚 | 纯代码回滚；数据库文件不动 |

**关键点**：本阶段**不引入 `pg`**。先把同步改异步、把事务语义改成请求级，确保测试全绿，再进入 5.2。这样任何回归都能确定是"异步化"引入的。

### Phase 5.2 PostgreSQL Schema 与迁移系统

| 项目 | 内容 |
|---|---|
| 修改文件 | 新增 `db/migrations/*.sql`、`src/db/migrator.ts`、`src/db/pg.ts`；`src/env.ts` 增加 `LIHUO_DB_DRIVER`、`LIHUO_PG_*`、`LIHUO_DB_POOL_MAX`；`package.json` 增加 `pg` |
| 具体内容 | 生成 baseline DDL；实现版本表 + advisory lock；实现 `?`→`$n` 转换（跳过引号内内容）；int8/numeric 类型解析；保留 SQLite 驱动作为 dev/test 默认 |
| 数据风险 | 仅新建空库；不触碰现有 SQLite |
| 兼容性 | `LIHUO_DB_DRIVER=sqlite` 时行为完全不变 |
| 测试方法 | 空库迁移 → 表/索引/约束数量比对（32/38）；重复执行幂等；并发启动只应用一次 |
| 验收标准 | `\d+` 与表清单一致；`schema_migrations` 正确；SQLite 模式回归全绿 |
| 回滚 | 删除新建 PG 库；代码回滚；SQLite 不受影响 |

### Phase 5.3 核心业务事务与并发控制

| 项目 | 内容 |
|---|---|
| 修改文件 | `billing.ts`、`points.ts`、`point-shop.ts`、`tasks.ts`、`channel-health.ts`、`seed.ts`、`core/channel/migrate.ts`、`core/registry.ts`、`modules/media.ts` |
| 具体内容 | `credit/awardPoints` 改原子 UPDATE…RETURNING；任务 Claim 改 SKIP LOCKED + `lease_owner` + 心跳；任务终态与 settle/refund 合并事务；超时/失败/取消统一；订单支付检查条件更新结果；退款幂等；seed 加 advisory lock；删除模型合并事务；新增孤儿预扣回收 Worker |
| 数据风险 | 事务边界变化会改变失败时的部分提交行为；需重点回归金额 |
| 兼容性 | API 响应不变；错误码可能新增（如 `order_already_paid`） |
| 测试方法 | 双进程并发用例：12 并发领取 1 个任务只轮询一次；并发 credit 余额等于流水累计；并发退款只退一次；kill -9 后租约过期可重领；孤儿预扣被回收 |
| 验收标准 | 所有并发用例通过；账实一致（余额 = 流水推导）；无重复结算/退款 |
| 回滚 | 代码回滚（Schema 未变）；数据无需修复（事务更严格） |

### Phase 5.4 历史数据迁移与一致性校验

| 项目 | 内容 |
|---|---|
| 修改文件 | 新增 `scripts/migrate-sqlite-to-pg.mjs`、`scripts/verify-migration.mjs`；不修改业务代码 |
| 具体内容 | 按 FK 顺序复制 32 张表；`OVERRIDING SYSTEM VALUE` 保留旧 ID；`setval` 重置序列；分批（1000 行/批）；失败可重跑（`ON CONFLICT DO NOTHING`）；生成校验报告 |
| 数据风险 | 大表（`usage_records`、`route_decisions`、`audit_logs`）迁移耗时；迁移期间必须停写 |
| 兼容性 | 迁移脚本只读 SQLite |
| 测试方法 | 行数比对；金额/积分总和比对；`usage_records` 按状态分组计数；抽样 100 条逐字段比对；外键孤儿检查；迁移后跑全量 E2E |
| 验收标准 | 32 张表行数一致；金额合计一致；无孤儿；E2E 全绿；校验报告归档 |
| 回滚 | 丢弃 PG 库，继续用 SQLite 文件（迁移期间 SQLite 只读，未产生新写入） |

### Phase 5.5 多实例测试、故障恢复与切换

| 项目 | 内容 |
|---|---|
| 修改文件 | 部署配置（compose/环境变量）、`README`、运维脚本；业务代码仅修 5.3/5.4 暴露的问题 |
| 具体内容 | 2–3 实例 + PgBouncer（可选）+ Redis；任务/健康/镜像 Worker 选主验证；滚动重启；数据库故障注入；备份恢复演练 |
| 数据风险 | 切换窗口内的写入 |
| 兼容性 | 需要一次短维护窗口（推荐 5–15 分钟） |
| 测试方法 | 双实例跑全量 E2E；并发任务/计费；杀掉一个实例观察租约恢复；PG 重启后连接池自愈；PITR 恢复到演练库 |
| 验收标准 | 双实例无重复执行/重复扣费；故障后 1 分钟内恢复；恢复点目标 RPO ≤ 5 分钟、RTO ≤ 30 分钟 |
| 回滚 | 维护窗口内切回 SQLite（需保留切换前的 SQLite 快照）；窗口外回滚会丢写入，必须禁止 |

---

## 11. 测试及验收标准

### 11.1 测试分层

| 层 | 内容 | 运行方式 |
|---|---|---|
| DAL 契约测试 | `query/queryOne/execute/tx` 在 SQLite 与 PG 上行为一致（类型、行数、事务回滚、嵌套） | 两套驱动各跑一遍 |
| 单元测试 | 计费/积分/配额纯逻辑（现有 21 + 20 项） | 不变 |
| 集成/E2E | 现有 488 项断言，改为通过 HTTP；数据库断言改走 `scripts/lib/db-inspector.mjs`（按驱动选择 SQLite/PG） | 两套驱动 |
| 并发测试 | 多 Worker 领取、并发扣费、并发退款、并发下单、并发额度调整 | PG + 多进程 |
| 故障测试 | kill -9 Worker、PG 连接中断、Redis 中断、对象存储失败 | PG + 容器 |
| 性能测试 | 10 万条 `usage_records` 下日/月汇总 p95；连接池饱和 | PG |
| 迁移测试 | 全量复制 + 校验脚本 | 一次性 |

### 11.2 并发用例清单（必须新增）

1. 2 个 Worker、20 个任务：每个任务只被轮询一次，结算一次。
2. Worker 领取后 kill -9：租约过期后被另一实例接管，最终成功/失败且只结算/退款一次。
3. 20 并发 `credit(+10)`：最终余额 = 初始 + 200，流水 20 条且 `balance_after` 单调一致。
4. 10 并发 `refund` 同一 `usage_record`：只退一次。
5. 10 并发 `settle` 同一记录：只结算一次。
6. 同一 `Idempotency-Key` 并发 10 次：只产生一条 usage，其余 409。
7. 订单并发支付：只发一次积分。
8. 订单并发退款：只扣回一次。
9. 任务取消与成功竞争：只有一个终态，资金动作与终态一致。
10. 配额镜像双实例同时运行：`usage_daily` 与账本一致，无重复。
11. 双实例启动 seed：只创建一个管理员、一个默认渠道、一个默认计划。
12. 渠道健康双实例：连续失败计数不丢（或选主后只有一个写）。

### 11.3 验收标准（整体）

- 现有 488 项断言在 PG 上全绿（断言本身不降级）。
- 新增并发/故障用例全绿。
- 账实一致：`users.quota_cents` = 初始 + 流水净额；`points` 同理。
- 任务：无重复结算、无重复退款、无永久 `reserved`（超时回收生效）。
- 迁移校验：32 表行数、金额合计、积分合计、状态分布全部一致。
- 性能：常用查询 p95 在预算内（建议 < 50ms，汇总类 < 200ms）。
- 回滚演练通过：维护窗口内可切回 SQLite 并跑通冒烟。

---

## 12. 回滚方案

| 阶段 | 回滚动作 | 数据影响 | 可逆性 |
|---|---|---|---|
| 5.1 异步化 | 代码回滚到 `f099ac6` | 无（SQLite 未变） | 完全可逆 |
| 5.2 Schema/迁移系统 | 代码回滚；删除 PG 库 | 无（未接生产流量） | 完全可逆 |
| 5.3 事务与并发 | 代码回滚；PG 中已提交数据保留 | 事务更严格，回滚后旧代码可读 | 可逆 |
| 5.4 数据迁移 | 丢弃 PG 库，继续 SQLite | SQLite 迁移期间只读，无新写入 | 可逆（窗口内） |
| 5.5 切换 | 环境变量切回 `LIHUO_DB_DRIVER=sqlite` + 恢复切换前 SQLite 快照 | **切换后的新写入会丢失** | 仅维护窗口内可逆 |

**强制约束**：
1. 5.5 切换必须在维护窗口内完成；窗口内先停写、做最终增量校验、再切流量。
2. 切换前必须保留：SQLite 冷备 + PG 全量备份 + 迁移校验报告。
3. 切换后至少观察 24 小时再删除 SQLite 快照。
4. 若采用"双写"方案（本期不推荐），需额外设计冲突解决与回放，成本显著高于维护窗口。

---

## 13. 当前无法确认或需要人工决策的事项

| # | 事项 | 影响 | 建议 |
|---|---|---|---|
| 1 | 是否接受一次 5–15 分钟维护窗口 | 决定 5.5 能否用"停写切换"，否则要做双写 | 接受维护窗口 |
| 2 | 时间字段保留 `BIGINT` 秒，还是改 `TIMESTAMPTZ` | 改类型会波及 20+ 列与全部读写 | 保留 BIGINT，另加生成列 |
| 3 | 布尔字段保留 `SMALLINT`，还是 `BOOLEAN` | 改布尔需统一改 30+ 列读写 | 保留 SMALLINT + CHECK |
| 4 | JSON 是否本期改 `JSONB` | 改后 `parseJson` 需适配对象 | 本期不改 |
| 5 | 主键是否保留自增 BIGINT | 改 UUID 波及 URL/前端/测试 | 保留 BIGINT |
| 6 | 是否引入 PgBouncer | 影响 advisory lock 与连接数规划 | 实例少时直连，多实例再上 |
| 7 | PG 托管方式（云托管/自建） | 决定备份、PITR、连接数上限 | 需运维确认 |
| 8 | Worker 选主方式（advisory lock / SKIP LOCKED / 独立进程） | 影响健康检查与镜像 Worker | 任务用 SKIP LOCKED；其余 advisory lock |
| 9 | 测试环境是否允许 PG 容器 | 影响并发/迁移测试自动化 | 需要 |
| 10 | 孤儿预扣回收阈值（30 分钟？）与是否自动退款 | 涉及资金，需产品确认 | 30 分钟 + 自动退款，留审计 |
| 11 | 日消费硬上限是否要改为强一致 | 现状是软上限 | 本期保持软上限 |
| 12 | 数据保留策略（`route_decisions` 30 天、`audit_logs` 永久？） | 影响 PG 容量与清理任务 | 需运营确认 |

---

## 14. 附录：典型 SQL 改写示例

### 14.1 占位符

```ts
// 现在
getOne(`SELECT * FROM users WHERE id = ? AND deleted_at IS NULL`, id)
// PG
queryOne(`SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL`, [id])
```
DAL 内部转换器需跳过单引号字符串（如 `'{}'`、`'running'`），并对 `IN (?, ?, ?)` 生成 `$1,$2,$3`。

### 14.2 插入并取 ID

```sql
-- SQLite
INSERT INTO usage_records (...) VALUES (...);
SELECT last_insert_rowid();
-- PG
INSERT INTO usage_records (...) VALUES (...) RETURNING id;
```

### 14.3 UPSERT

```sql
-- SQLite / PG 通用
INSERT INTO channel_model_usage_daily (...) VALUES (...)
ON CONFLICT (channel_id, day, model_id) DO UPDATE SET
  requests = channel_model_usage_daily.requests + 1,
  success  = channel_model_usage_daily.success + EXCLUDED.success;
```
注意 PG 中 `requests` 无限定可能歧义，建议显式表名。

### 14.4 条件状态迁移

```sql
UPDATE tasks
   SET status='succeeded', result=$2, finished_at=$3, lease_until=NULL
 WHERE id=$1 AND status='running'
RETURNING usage_record_id;
```
`rowCount === 0` 表示竞争失败，按"已被取消/超时"处理。

### 14.5 迁移补列 → 版本化迁移

```sql
-- 不再使用 PRAGMA table_info + ALTER
-- db/migrations/0004_add_usage_index.sql
CREATE INDEX IF NOT EXISTS idx_usage_user_created
  ON usage_records(user_id, created_at);
```

---

## 15. 审计覆盖范围与结论

**覆盖范围**
- `src/db.ts` 全部 755 行（连接、32 表、38 索引、11 组补列、工具函数）
- 31 个直接访问数据库的文件，约 364 个调用点
- 3 个后台 Worker（任务、健康、配额镜像）
- 8 个直接打开 SQLite 文件做断言的测试脚本
- 部署形态（Dockerfile 使用 `--experimental-sqlite`、compose 单实例 + 数据卷）

**问题统计**
- P0：8 项（同步 DAL、全局事务计数、任务重复领取、任务/资金不同事务 ×3、余额读改写、孤儿预扣）
- P1：12 项（软上限竞态、健康计数、启动 seed、默认 Key、订单幂等语义、媒体/模型删除事务、索引缺失、项目覆盖写等）
- P2：6 项（Worker 重复、清理重复、会话查询、连接池、迁移版本、备份）

**结论**
具备进入 Phase 5.1 的条件。Phase 5.1 只做"同步 → 异步"的等价改造，不引入 PostgreSQL，风险可控且可完全回滚；真正的数据库切换要等到 5.2 之后。需要先确认第 13 节的 1–5 项（尤其时间/布尔/JSON 的类型策略），因为它们决定 5.1 的 DAL 接口签名。
