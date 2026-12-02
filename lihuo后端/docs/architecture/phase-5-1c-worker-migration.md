# Phase 5.1C：后台 Worker 异步化

分支 `feature/p1-unified-channels`。三个 Worker 全部改为异步 DAL，并统一加固生命周期。

## 1. 任务轮询 Worker（`src/modules/tasks.ts`）

| 项 | 迁移前 | 迁移后 |
|---|---|---|
| 每轮取到期任务 | `getAll`（同步） | `await queryAll` |
| 续租 | `run`（同步） | `await execute` |
| 超时任务扫描 | `getAll` | `await queryAll` |
| 失败迁移 | `run` + `changes` | `await execute` + `affectedRows` |
| 异常兜底 | `void tick().finally(...)`（可能 unhandledRejection） | `.catch(log.error).finally(...)` |
| 重叠保护 | `if (running) return` | 保留 |
| 停止 | `clearInterval` | `clearInterval` + `running = false` |

频率与业务常量不变：`POLL_INTERVAL_MS = 2000`、`LEASE_SECONDS = 5`、`MAX_ATTEMPTS = 5`、`TASK_TTL_SECONDS = 900`。

**同一任务不会被两个 Worker 同时处理**的依据：

1. 单进程内 `running` 标志阻止 tick 重入；
2. 跨进程/崩溃恢复依赖 `lease_until`：只有 `status='running' AND (lease_until IS NULL OR lease_until <= now)` 的任务会被取到，取到后立刻续租；
3. 终态迁移用条件 UPDATE（`AND status='running'` / `AND status IN (...)`），`affectedRows === 0` 即放弃，只有一条路径能写终态。

## 2. 渠道健康检查 Worker（`src/modules/channel-health.ts`）

| 项 | 迁移前 | 迁移后 |
|---|---|---|
| 读取渠道/绑定 | `getOne` | `await queryOne` |
| 写健康状态 | `run` 无条件 | `await execute` + **乐观条件** |
| 写检查历史 | `run` | `await execute` |
| 保留清理（7 天 / 30 天） | `run` ×2 | `await execute` ×2 |
| 异常兜底 | `void tick().finally(...)` | `.catch(log.warn).finally(...)` |
| 重叠保护 / 首轮延迟 | 保留 | 保留（启动后 30s，每轮最多 5 个渠道） |

乐观条件：

```sql
UPDATE channels SET health_status = ?, consecutive_failures = ?, last_health_check_at = ?, ...
WHERE id = ? AND (last_health_check_at IS NULL OR last_health_check_at <= ?)
```

作用：健康检查的 HTTP 探测耗时数百毫秒到 8 秒，等待期间流量路径可能已经把渠道标记为 `unhealthy`。没有这个条件时，一次「探测时还正常」的旧结果会在写回时把新状态覆盖成 `healthy`。加上条件后，只有「不早于已记录时间」的结果才落库；同一秒内的并发检查仍然都写入，与原有行为一致。

## 3. BYOK 日用量镜像 Worker（`src/core/byok/quota/service.ts`）

| 项 | 迁移前 | 迁移后 |
|---|---|---|
| 读未镜像账本 | `getAll` | `await queryAll` |
| 重算日计数 | `getAll` / `getOne` | `await queryAll` / `await queryOne` |
| 绝对值 upsert 镜像 | `run` | `await execute` |
| 标记已镜像 | `run` + `changes` | `await execute` + `affectedRows` |
| 账本清理 | `run` ×2 | `await execute` ×2 |
| 异常兜底 | tick 内 try/catch | 保留 + 外层 `.catch` |
| 停止 | `clearInterval` | `+ mirrorRunning = false`（允许重启） |

**Redis 仍是实时配额权威**：镜像只做「从账本绝对值 upsert」（`ON CONFLICT DO UPDATE SET requests = excluded.requests`），方向永远是 DB ← 账本，不会反向覆盖 Redis。`store.ensureDay()` 在 Redis 缺失时用账本/镜像回填，方向仍是 DB → Redis，且只发生在「当天键不存在」时。

写入分级（与设计一致，本次未改）：

| 类型 | 数据 | 失败处理 |
|---|---|---|
| 不允许丢失 | `byok_quota_admissions`（准入账本） | 抛出 → 拒绝请求（503） |
| 可重试 | 日用量镜像 `byok_quota_usage_daily`、`mirrored_at` | 记录警告，下一轮重试（5s 间隔） |
| 允许延迟 | `byok_quota_events`、`route_decisions`、`channel_model_usage_daily` | 吞掉，不影响主链路 |

## 4. Worker 测试

`scripts/tasks-async-test.mjs`：

- `[5]` 手动把 `lease_until` 置为过去、`attempts` 归零 → 3 秒内被重新认领并跑到 `succeeded`（崩溃恢复）；
- `[6]` 单任务两次采样之间 `attempts` 增幅 ≤ 3（不重叠轮询）；
- 全程服务端日志无 `async_tx_conflict` / `unhandledRejection`。

`scripts/phase-5-1-e2e.mjs`：

- 三个 Worker 与 HTTP 共存运行 60+ 秒，无未捕获异常；
- SIGTERM 后进程正常退出（`stop*Worker` + `app.close()` + `closeDb()`）。

`scripts/byok-quota-test.mjs` 的 `[8] 日用量镜像` 验证镜像 worker 能把账本重算进 `byok_quota_usage_daily`：36 / 0 通过。

## 5. 已知限制

1. 三个 Worker 仍是**单进程内定时器**：多实例部署时每个实例都会跑，任务轮询靠 `lease_until` + 条件更新保证不重复处理，健康检查与镜像属幂等操作，可接受；真正上多实例时应改为抢占式调度（Phase 5.3 的 `FOR UPDATE SKIP LOCKED`）。
2. 镜像 worker 的 5 秒周期与 200 条批量是原值，未调优。
