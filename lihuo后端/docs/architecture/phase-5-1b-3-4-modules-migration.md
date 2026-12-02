# Phase 5.1B-3 / 5.1B-4：认证、渠道、模型、BYOK 与其余业务模块异步化

分支 `feature/p1-unified-channels`，基线 `6514e1b` + 5.1B-1/5.1B-2 工作区改动。

## 1. 迁移清单

### B-3 认证与用户

| 文件 | 同步调用（迁移前） | 关键点 |
|---|---|---|
| `src/modules/auth.ts` | 17 | 注册/登录/找回密码/邮箱验证/会话/账户自助 |
| `src/core/session.ts` | 6 | 会话解析、签发、吊销、滑动续期 |
| `src/http/context.ts` | 0（调用同步函数） | `attachUser` 异步化，`requireUser`/`requireAdmin` 语义不变 |

### B-3 渠道与模型

| 文件 | 同步调用 | 关键点 |
|---|---|---|
| `src/core/registry.ts` | 7 | 模型目录、价格、上架校验 |
| `src/modules/models.ts` | 2 | 模型列表/管理端 |
| `src/modules/channels.ts` | 12 | 渠道 CRUD、密钥轮换、绑定、健康检查入口 |
| `src/core/channel/router.ts` | 0（getAll/getOne 已导入） | 选路：`selectChannel` 异步化，排序逻辑保持纯函数 |
| `src/core/channel/executor.ts` | 4 | 路由决策落库、渠道健康标记、流量用量 |
| `src/core/channel/usage.ts` | 1 | 渠道 × 模型日用量 |
| `src/core/channel/migrate.ts` | 3 | P0 单网关 → 默认渠道迁移 |

### B-5 BYOK

| 文件 | 同步调用 | 关键点 |
|---|---|---|
| `src/core/byok/keys.ts` | 19 | 密钥 CRUD、默认 Key、模型映射、旧 Key 补齐 |
| `src/core/byok/models.ts` | 3 | 用户自定义逻辑模型 |
| `src/core/byok/model-map.ts` | 0 | 只调用上述异步函数 |
| `src/core/byok/executor.ts` | 1 | BYOK 路由决策、用量记录 |
| `src/core/byok/usage.ts` | 1 | BYOK 用量（cost 恒 0） |
| `src/core/byok/quota/plans.ts` | 10 | 配额计划、用户有效限额 |
| `src/core/byok/quota/service.ts` | 6 | 准入、账本、日用量镜像、清理 |
| `src/modules/byok.ts` | 0（大量同步调用） | 渠道/密钥/自定义模型 API |
| `src/modules/byok-quota.ts` | 1 | 配额管理 API |

### B-4 其余业务模块

| 文件 | 同步调用 | 关键点 |
|---|---|---|
| `src/modules/projects.ts` | 6 | 项目快照、revision 冲突、导入 |
| `src/modules/versions.ts` | 4 | 历史版本节流留档、恢复前备份 |
| `src/modules/assets.ts` | 5 | 素材 CRUD |
| `src/modules/media.ts` | 5 | 上传意图、commit、签名下载 |
| `src/modules/points.ts` | 3 | 积分流水（唯一入账口） |
| `src/modules/point-shop.ts` | 13 | 套餐、订单、支付确认、退款 |
| `src/modules/admin.ts` | 4 | 用户管理、调额度、统计、审计 |
| `src/modules/channel-health.ts` | 4 | 健康检查与保留清理 |
| `src/seed.ts` | 3 | 启动引导（管理员/套餐/演示模型） |
| `src/index.ts` | 1（`db()`） | 改为 `rawDb()`，仅初始化 |

## 2. 关键语义保持

### 2.1 权限与用户隔离

- `attachUser` 由同步改为 `await`，`onRequest` 钩子本身是异步函数，Fastify 会等待；
- `requireUser` / `requireAdmin` 仍只读 `req.user`，不引入二次查询，**不会出现「异步检查未等待」导致越权**；
- BYOK 每条查询仍带 `user_id`，跨用户按 404 处理；`byok.ts` 全部写操作前先 `await getUserKey(userId, id)`。

### 2.2 一次性令牌

`auth.ts` 新增两个事务（见总报告事务边界表）：

- `reset-password`：`SELECT ... used_at IS NULL` + `UPDATE ... AND used_at IS NULL` + 改密，同一事务；
- `verify-email`：同样在事务内「读取未用令牌 → 置用 → 更新用户」。

原因：同步实现中「读取未用令牌 → 改密 → 置为已用」之间没有 `await`，在 Node 单线程下天然原子；异步化后这些 `await` 会成为交错点，若不包事务，同一令牌可能被并发消费两次。这是为**保持**原有一次性语义而必须引入的事务，不是业务规则变更。

`UPDATE ... AND used_at IS NULL` + `affectedRows === 0 → 409/400` 作为第二道闸。

### 2.3 注册唯一性

注册的「用户名/邮箱查重 + INSERT」放入同一事务，避免两个并发注册都通过查重、最终把唯一索引冲突暴露成 500（原来同步执行时不会发生）。

### 2.4 渠道与模型关系

- `channel_models` 结构、`UNIQUE(channel_id, provider_model)`、能力位来源（渠道并集 vs 模型声明）未改；
- `selectChannel` 的过滤顺序、优先级分层、同层加权随机、pinned 语义逐行保留，仅把两次查询改为 `await`；
- `rankCandidates` 仍是纯函数，单测（`channel-unit-test` 43 项）不受影响。

### 2.5 渠道健康写入的竞态

`runHealthCheck` 的状态更新增加了一个**乐观条件**：

```sql
UPDATE channels SET ... WHERE id = ? AND (last_health_check_at IS NULL OR last_health_check_at <= ?)
```

异步化后，健康检查（15 分钟一轮）可能与流量路径的 `markChannelFailure` / `markChannelSuccess` 交错。加上「本次检查时间不早于已记录时间」的条件后，迟到的旧检查结果不会覆盖更新的状态；同秒内的两次检查仍然都会写入（保持原有行为）。

### 2.6 BYOK 与平台隔离

- 平台渠道密钥与用户密钥仍使用不同主密钥、不同 AAD 命名空间（`channel:id:vN` / `byok:id:vN`）；
- BYOK 调用仍写 `usage_records` 且 `reserved_cents = cost_cents = upstream_cost_micros = 0`，不写 `channel_model_usage_daily`；
- BYOK 视频仍在路由入口以 400 `byok_video_unsupported` 拒绝；
- 配额 Redis 逻辑（Lua 原子准入、账本 WAL、绝对值镜像）未改，只把其中的 SQLite 访问换成异步接口。

### 2.7 关键写入未降级为 fire-and-forget

以下写入全部 `await`，失败向上传播或按原逻辑吞掉并记录：

| 写入 | 失败处理 |
|---|---|
| 计费 reserve/settle/refund/credit | 抛出（原样） |
| 积分流水 `point_transactions` | 抛出（含唯一冲突 → 409） |
| 订单状态、退款 | 抛出 |
| BYOK 配额账本 `byok_quota_admissions` | 抛出 → 503（不接受请求） |
| 渠道密钥轮换、绑定变更 | 抛出 |
| `audit_logs` | 吞掉（原逻辑），但已 `await`，不会在响应后才写 |
| `channel_model_usage_daily`、`route_decisions` | 吞掉（原逻辑：统计不影响主链路） |
| `byok_quota_events` | 吞掉（原逻辑） |

## 3. 测试

| 套件 | 覆盖 | 结果 |
|---|---|---|
| `scripts/phase-5-1-e2e.mjs` | 认证、项目/版本、素材、媒体、积分/订单、管理端、渠道/模型、平台计费、BYOK、任务、路由决策、登出 | 69 / 0 |
| `scripts/channel-test.mjs` | 渠道 CRUD、密钥轮换与掩码、绑定、健康检查、删除保护 | 69 / 0 |
| `scripts/channel-unify-test.mjs` | 配置→渠道统一、BYOK 渠道化、旧 Key 补齐 | 44 / 0 |
| `scripts/byok-test.mjs` | 密钥隔离、脱敏、换钥失效、加密存储、用量 | 65 / 0 |
| `scripts/byok-custom-model-test.mjs` | 自定义模型命名空间、绑定、并发计费 | 50 / 0 |
| `scripts/byok-quota-test.mjs` | QPS/Burst、日配额、并发、幂等、镜像、计划管理 | 36 / 0 |
| `scripts/security-test.mjs` | 越权、CSRF、上传校验、计费幂等 | 49 / 0 |
| `scripts/channel-unit-test.mjs` | 选路、适配器、参数映射 | 43 / 0 |
| `scripts/byok-unit-test.mjs` | Provider/协议映射 | 20 / 0 |
| `scripts/smoke.mjs` | 全链路冒烟 | 46 / 0 |

## 4. 遗留问题（迁移前既有）

1. `admin.ts` 中 `if (changed.status === "banned" || changed.passwordReset) await revokeAllSessions(id)`：`changed.status` 实际存的是 `{ from, to }` 对象，该分支永不成立。迁移时保留原表达式（避免顺手改业务），仅在代码中加注释说明；封禁用户仍会在下一次请求被 `resolveSession` 拒绝。
2. `PUT /api/media/raw` 对 `content-type: text/plain` 会命中 Fastify 内置文本解析器，body 变成字符串 → 400 `empty_body`。属接口既有边界，E2E 改用 `application/pdf` 覆盖同一路径。
