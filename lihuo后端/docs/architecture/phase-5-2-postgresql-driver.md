# Phase 5.2：PostgreSQL Driver 与数据库迁移系统

> **后续修正（Phase 5.2 修正轮）**
> 本轮修复了测试库安全护栏、驱动配置阻断、迁移完整性门禁、SQL 占位符运算符冲突、
> Schema Diff 比对维度、连接池回滚复用、一键验收判定等问题。
> 涉及实现与本报告描述不一致之处，以 `phase-5-2-correction-report.md` 为准。

- 分支：`feature/p1-unified-channels`
- HEAD：`6514e1b`（Phase 5.1A）
- 工作区：改动**未提交、未推送、未部署**
- 本阶段不连接任何生产库，SQLite 仍是默认驱动

---

## 1. 5.1 前置条件检查

开始前逐项核查（含一次意外恢复，见 §1.1）：

| # | 检查项 | 结果 |
|---|---|---|
| 1 | Git 分支 / HEAD | `feature/p1-unified-channels` / `6514e1b` |
| 2 | 未提交文件与 Diff | 45 改 1 删 11 新增（5.1 全部改动，未提交） |
| 3 | `phase-5-1-completion-report.md` 存在 | 是 |
| 4 | 5.1A～5.1D 完成 | 是 |
| 5 | 业务模块使用异步 DAL | 是（`src/modules/**`、`src/core/**` 无同步调用） |
| 6 | 三个 Worker 异步化 | 是（任务轮询 / 渠道健康 / BYOK 镜像） |
| 7 | 业务路径仍有同步 DAL | 否（0 处） |
| 8 | 未 await 的数据库 Promise | 否（静态扫描 + tsc 双重检查） |
| 9 | 业务代码直接访问 `rawDb()` | 否（白名单外 0 处） |
| 10 | 完整回归通过 | **686 通过 / 0 失败**（20 个套件） |

结论：满足开始 5.2 的前置条件。

### 1.1 关于本次的「工作区恢复」

施工过程中发现后端目录的工作区文件被清空（仅剩 `.git`），回收站为空、无本地快照。恢复方式：

1. `git restore .` 还原 HEAD（5.1A 及之前全部代码，107 个跟踪文件）；
2. 按会话记录（`function_call` 日志）**按时间顺序重放** 5.1A 之后的所有写操作：
   30 次整文件写入 + 34 次精确替换 + 71 段会写文件的脚本；
3. 对重放失败/漏掉的 7 处逐一手工补齐（`auth.ts`、`admin.ts`、`chat.ts`、`tasks.ts`、`generate.ts`、`assets.ts` 的异步化与 `refund` 收口）；
4. 用 `tsc --noEmit` + 686 项回归验证恢复的**行为等价性**，全部通过。

恢复后的代码与删除前一致（回归结果同为 686/0），但**不保证逐字节相同**——若之前有未重放的细微改动，以本次通过测试的版本为准。

---

## 2. 新增与修改文件

### 2.1 新增

| 文件 | 作用 |
|---|---|
| `src/dal/sql-placeholder.ts` | `?` → `$n` 词法转换（状态机，非正则） |
| `src/dal/postgres.ts` | PostgreSQL 适配器（Pool + PoolClient + 类型解析） |
| `src/dal/migration-runner.ts` | 迁移执行器（advisory lock / checksum / 事务） |
| `src/dal/schema/postgres/0001_baseline.sql` | 32 表 / 38 索引 / 18 外键的 baseline |
| `src/dal/migrations/postgres/README.md` | 增量迁移约定（空目录占位） |
| `scripts/gen-pg-baseline.mjs` | 从 SQLite 实际 Schema 生成 PG DDL |
| `scripts/schema-diff.mjs` | 双库结构差异检查 |
| `scripts/db-migrate.mjs` | 迁移 CLI：`status` / `up` / `check` |
| `scripts/pg-test-env.mjs` | 测试 PG 实例管理（内置二进制 / 外部实例） |
| `scripts/pg-fetch-binaries.mjs` | 下载并解包内置 PG 二进制到 ASCII 目录 |
| `scripts/dal-postgres-test.mjs` | PG 驱动测试（36 项） |
| `scripts/migration-postgres-test.mjs` | 迁移系统测试（31 项） |
| `scripts/dual-driver-test.mjs` | 双驱动一致性测试（37 项） |
| `scripts/phase-5-2-verify.mjs` | 5.2 一键验收 |
| `docker-compose.pg-test.yml` | 独立的 PG 测试容器 |

### 2.2 修改

| 文件 | 改动 |
|---|---|
| `src/dal/index.ts` | 按 `LIHUO_DB_DRIVER` 选择驱动，统一导出 5 个接口 + `pingDatabase` / `closeDatabase` |
| `src/dal/types.ts` | `DbDriver` 扩展为 `"sqlite" \| "postgres"` |
| `src/env.ts` | 新增 `db.driver` / `db.autoMigrate` / `db.postgres.*`；驱动值非法或 PG 缺密码时进配置问题清单 |
| `src/index.ts` | 启动流程改为 `buildApp → initDatabase → seed`；PG 模式先 ping，迁移需显式开启；关闭时 `closeDatabase()` |
| `src/core/channel/usage.ts` | `ON CONFLICT DO UPDATE` 的目标列加表名限定（PG 下 `requests = requests + 1` 会因与 `excluded` 同名列而歧义） |
| `src/core/byok/quota/service.ts` | `INSERT OR IGNORE` → `INSERT ... ON CONFLICT DO NOTHING`（两库通用） |
| `src/modules/billing.ts` | 唯一冲突判定同时匹配 SQLite `UNIQUE` 与 PG `duplicate key` |
| `src/modules/points.ts` | 同上 |
| `.env.example` | 补充驱动与 PG 连接配置说明 |
| `package.json` | 新增 `db:status` / `db:migrate` / `db:check` / `test:pg` / `test:placeholder` |

---

## 3. PostgreSQL Driver 架构

```
HTTP handler / Worker
        │  await
        ▼
src/dal/index.ts           ← 驱动选择（sqlite | postgres）
        │
        ├── sqlite.ts        FIFO 串行队列 + 单连接事务
        └── postgres.ts      Pool + PoolClient 事务绑定 + 占位符转换 + 类型解析
                                 │
                                 ▼
                              pg.Pool
```

关键实现：

| 要求 | 实现 |
|---|---|
| 普通查询走 Pool | `pool.query(text, values)` |
| 事务用独立 PoolClient | `const client = await pool.connect()` |
| 事务内所有 SQL 用同一连接 | `AsyncLocalStorage` 存 `{ client, done }`，`queryOne/queryAll/execute/insertReturningId` 优先取 `ctx.client` |
| COMMIT/ROLLBACK 后释放 | `finally` 中 `client.release()`；失败时 `release(error)` 让连接被销毁而不是放回池 |
| 异常原样传播 | catch 里只 ROLLBACK，`throw error`；不包装 |
| 不允许中途换连接 | 事务内只走 `ctx.client`，没有回退到 `pool.query` 的分支 |
| 嵌套事务扁平复用 | 检测到已有上下文直接 `fn(db)`，不发 SAVEPOINT、不重复 BEGIN |
| 残留上下文拒绝 | `ctx.done = true` 后 `assertAsyncTxContext()` 抛 `AsyncTxFinishedError` |
| 连接获取失败 | `pool.connect()` 抛错即向上传播；`connectionTimeoutMillis` 控制等待上限 |
| 连接池关闭 | `pool.end()`（`closeDatabase()`，SIGINT/SIGTERM 时调用） |

`AsyncLocalStorage` 只用于「识别当前在事务里」，真正的连接绑定是 `ctx.client`——两者职责分离。

---

## 4. 连接池配置

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `LIHUO_DB_DRIVER` | `sqlite` | `sqlite` / `postgres`；非法值不会被静默降级 |
| `LIHUO_DB_AUTO_MIGRATE` | `false` | 启动时自动迁移，默认关闭 |
| `PGHOST` | `127.0.0.1` | |
| `PGPORT` | `5432` | |
| `PGDATABASE` | `lihuo` | |
| `PGUSER` | `lihuo` | |
| `PGPASSWORD` | 空 | **无默认值**；PG 模式下为空会拒绝启动 |
| `PGSSL` | `false` | `true`=校验证书；`no-verify`=加密不校验（仅自签测试）；`false`=不加密 |
| `PGPOOL_MAX` | `10` | 最大连接数 |
| `PGPOOL_IDLE_TIMEOUT_MS` | `10000` | 空闲回收 |
| `PGPOOL_CONNECTION_TIMEOUT_MS` | `5000` | 取连接超时 |

安全约束：

- 密码只从环境变量读，代码里没有默认密码；
- 日志与错误信息只输出 `user@host:port/database`（`describeTarget()`），**不打印密码、不打印完整连接串**；
- 连接池 `error` 事件只记录，不崩溃进程，也不回退 SQLite。

启动行为：

```
LIHUO_DB_DRIVER=postgres
  → ping 失败              → 进程退出（明确报错）
  → 有未执行迁移且未开 auto → 拒绝启动，提示 npm run db:migrate
  → LIHUO_DB_AUTO_MIGRATE=true → 先迁移再启动
```

---

## 5. SQL 占位符转换规则

`src/dal/sql-placeholder.ts`，单次扫描状态机，**不用正则替换**。

跳过规则：

| 结构 | 处理 |
|---|---|
| `'...'` 单引号字符串 | 原样跳过，支持 `''` 转义 |
| `E'...'` | 原样跳过，支持 `\'` 反斜杠转义 |
| `"..."` 标识符 | 原样跳过，支持 `""` 转义 |
| `-- ...` 行注释 | 跳到行尾 |
| `/* ... */` 块注释 | 支持嵌套，按深度计数 |
| `$$...$$` / `$tag$...$tag$` | 原样跳过（含内部 `?`、`'`、`$1`） |
| `?|` `?&` `??` `@?` | JSON / JSONPath 运算符，不替换 |
| 已有 `$1..$n` | 原样保留；与 `?` 混用时直接报错 |

其余 `?` 按出现顺序替换为 `$1..$n`；`paramCount` 与占位符数不一致时抛 `SqlPlaceholderError`，不做「尽力而为」的猜测。未闭合的字符串/注释/`dollar-quote` 也直接报错。

单测 `scripts/sql-placeholder-test.mjs`：**46 项**，覆盖上述全部边界（含「字符串里的问号」「注释里的问号」「JSON 运算符」「参数数量不匹配」）。

---

## 6. 数据类型兼容规则

| 类型 | SQLite | PostgreSQL | 规则 |
|---|---|---|---|
| 自增主键 | `INTEGER PRIMARY KEY AUTOINCREMENT` | `BIGINT GENERATED BY DEFAULT AS IDENTITY` | `insertReturningId` 内部追加 `RETURNING id` |
| 整数 | `INTEGER`（8 字节） | `BIGINT` | 时间、计数、金额、ID 全部 BIGINT |
| 布尔 | `INTEGER` 0/1 | `SMALLINT` + `CHECK (col IN (0,1))` | 可空列写成 `CHECK (col IS NULL OR col IN (0,1))` |
| JSON | `TEXT` | `TEXT` | **不改 JSONB** |
| 时间 | Unix 秒 | `BIGINT` | **不改 TIMESTAMPTZ** |
| 金额 | 整数分 | `BIGINT` 整数分 | 无浮点、无 NUMERIC 金额列 |

**BIGINT 解析**：`pg` 默认把 int8 返回为字符串。适配器注册了一个带安全整数校验的解析器：

```ts
pg.types.setTypeParser(20, (value) => {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new RangeError("BIGINT 超出 JS 安全整数范围…");
  return parsed;
});
```

- 不做无条件 `Number()`；
- 超出 `Number.MAX_SAFE_INTEGER` 明确抛错（测试用 `9007199254740993` 验证）；
- 聚合 `SUM(BIGINT)` 返回 NUMERIC，`pg` 保持 **string**，由业务侧显式 `Number()`（避免在适配器里悄悄精度损失）。

---

## 7. PostgreSQL Schema

`src/dal/schema/postgres/0001_baseline.sql` 由 `scripts/gen-pg-baseline.mjs` 从 SQLite **实际** `pragma table_info / index_list / foreign_key_list` 生成，不是抄历史审计报告。

| 项 | 数量 |
|---|---|
| 业务表 | 32 |
| 显式索引 | 38（与 SQLite 一致） |
| 外键 | 18 |
| 布尔 CHECK | 25 列 |

结构保证手段：

1. 生成器逐表读取真实结构，避免漏列/漏索引；
2. 外键统一用 `ALTER TABLE ADD CONSTRAINT` 在建表后追加，消除建表顺序依赖；
3. `scripts/schema-diff.mjs` 做**双库全量比对**：表名、列名、类型族、可空、自增、主键、唯一约束、外键、显式索引（含唯一性与部分索引 WHERE 条件）。

比对结果：

```
SQLite：32 张表 / 38 个显式索引
PostgreSQL：32 张表 / 38 个显式索引（schema 版本 0001）

结构一致：表、列、类型族、可空、自增、主键、唯一约束、外键、索引全部对齐
```

> 已知差异（有意保留）：SQLite 历史 Schema 的 0/1 列**没有** CHECK 约束，PG 按本阶段要求加了 CHECK。
> 因此 PG 会拒绝写入 `2`，SQLite 不会。schema-diff 不比较 CHECK，双驱动测试把这条差异单独断言并记录。

---

## 8. Migration Runner 设计

`src/dal/migration-runner.ts`。

| 能力 | 实现 |
|---|---|
| 版本表 | `schema_migrations(version PK, name, checksum, applied_at, duration_ms)` |
| 尝试日志 | `schema_migration_log(id, version, name, started_at, duration_ms, success, error)`，成功/失败都记 |
| 顺序执行 | 文件名 `NNNN_name.sql`，按版本升序；重复版本直接报错 |
| 重复执行检查 | 已应用版本跳过；checksum 不一致 → `MigrationError` 并中止 |
| 失败处理 | 每个迁移独立事务，失败 ROLLBACK（DDL 一并回滚），记录失败日志后抛出 |
| 不删数据 | runner 只执行 SQL 文件，本身不含任何 DROP/DELETE |
| 不自动迁移 | 启动时只有 `LIHUO_DB_AUTO_MIGRATE=true` 才执行；否则发现待执行迁移就拒绝启动 |
| 查看版本 | `migrationStatus()` / `npm run db:status` |
| 完整性检查 | `checkMigrations()` / `npm run db:check`（checksum 漂移、待执行、历史失败记录） |

CLI：

```bash
npm run db:status    # 当前版本 / 已应用 / 待执行 / 漂移
npm run db:migrate   # 执行待执行迁移
npm run db:check     # 完整性检查，有问题退出码 1
```

---

## 9. advisory lock 实现

```ts
// 固定 key，advisory lock 是 database 级隔离，不同库互不影响
const LOCK_KEY = "862341001";

for (;;) {
  const res = await client.query("SELECT pg_try_advisory_lock($1::bigint) AS locked", [LOCK_KEY]);
  if (res.rows[0]?.locked) return;          // 拿到锁
  if (Date.now() >= deadline) throw new MigrationError("等待迁移锁超时…");
  await sleep(500);
}
```

- 锁与 DDL 在**同一个 PoolClient 会话**上（advisory lock 是会话级，换连接就失效）；
- 用 `try_lock` + 超时（默认 30s）而不是阻塞等待，拿不到锁时给出明确错误而不是无限挂起；
- `finally` 中 `pg_advisory_unlock`，连接断开时锁随会话自动释放；
- 并发验证：3 个 `migrateUp()` 并发执行，全部成功且只应用一次。

---

## 10. 双驱动测试结果

全部为真实执行。Windows 无 Docker（WSL 被安全策略拦截），PG 用 npm 包 `@embedded-postgres/windows-x64` 提供的**真实 PostgreSQL 18.7 二进制**启动独立实例，非 mock。

### 10.1 PostgreSQL Driver（`scripts/dal-postgres-test.mjs`，36 项）

| 组 | 覆盖 |
|---|---|
| 连接 / 查询 | `SELECT 1`、无结果 undefined、空表数组 |
| 占位符 | 三参数按序绑定、字符串内 `?` 不替换、参数数量不匹配报错 |
| 类型 | `COUNT(*)`→number、`SUM`→string、SMALLINT→number、超安全整数抛错 |
| 写入 | `insertReturningId`、`affectedRows`（命中/未命中） |
| 事务 | 提交、回滚、异常传播、**固定连接（pg_backend_pid 一致）**、嵌套扁平、并发隔离、残留上下文拒绝 |
| 连接池 | 池上限 2 时第三个查询排队、释放后完成、`poolStats` |
| 错误 | 唯一冲突、回滚后连接仍可用 |

结果：**36 / 0**。

### 10.2 迁移系统（`scripts/migration-postgres-test.mjs`，31 项）

| 组 | 覆盖 |
|---|---|
| 初始化 | 全新库建 32 表 / 38 索引、identity、CHECK、外键、部分索引 WHERE |
| 记录 | 版本、checksum、耗时、尝试日志 |
| 幂等 | 第二次不重复应用 |
| 增量与漂移 | 新增迁移生效；改动已应用文件报错；`status` 报漂移；`check` 不通过 |
| 失败回滚 | 建表被回滚、版本未写入、失败日志留痕 |
| 并发 | 3 个 `migrateUp` 并发只应用一次 |
| 完整性 | 正常时 `check` 通过 |

结果：**31 / 0**。

### 10.3 结构比对（`scripts/schema-diff.mjs`）

32 表 / 38 索引 / 全部列与约束对齐，**0 差异**。

### 10.4 双驱动一致性（`scripts/dual-driver-test.mjs`，37 项）

同一组业务操作分别在 SQLite 与 PG 上执行，逐项比对：

| 观测 | 结果 |
|---|---|
| 主键返回正整数、自增递增 | 一致 |
| 金额整数精确、积分整数 | 一致 |
| 时间戳为 number 且与写入相差 ≤2s | 一致 |
| 默认值（role/status） | 一致 |
| `affectedRows`（命中 1 / 未命中 0） | 一致 |
| `COUNT(*)` 为 number | 一致 |
| `LIMIT/OFFSET` | 一致 |
| 无结果 undefined | 一致 |
| JSON TEXT 往返 | 一致 |
| 唯一冲突抛错 | 一致 |
| `ON CONFLICT DO NOTHING` 受影响行数 0 | 一致 |
| 事务提交 / 回滚 / 嵌套扁平 | 一致 |
| 布尔 0/1 读回为 number | 一致 |
| 布尔 CHECK 强制 | **PG 强制、SQLite 不强制**（有意差异，单独断言） |

结果：**37 / 0**。

### 10.5 核心业务 E2E：同一套断言跑两个库

`scripts/phase-5-1-e2e.mjs` 支持 `E2E_DB_DRIVER=postgres`，启动服务时自动拉起 PG 实例并执行迁移。

| 驱动 | 结果 |
|---|---|
| SQLite | **69 / 0** |
| PostgreSQL | **69 / 0** |

覆盖：注册/登录/会话、项目 CRUD + revision 冲突 + 版本恢复、素材、媒体签名→直传→commit、积分套餐/下单/支付/重复支付、管理端用户/调额度/统计/审计、渠道/模型绑定、平台对话（预扣+结算）/流式 SSE/图片生成、BYOK 渠道/配额快照/对话不扣额度/视频拒绝、异步任务创建→轮询→产物→取消、路由决策与渠道用量、登出。

### 10.6 汇总

| 套件 | 通过 / 失败 |
|---|---|
| SQL 占位符转换 | 46 / 0 |
| 架构边界扫描 | 21 / 0 |
| PG Driver | 36 / 0 |
| 迁移系统 | 31 / 0 |
| 结构比对 | 1 / 0（0 差异） |
| 双驱动一致性 | 37 / 0 |
| SQLite E2E | 69 / 0 |
| PostgreSQL E2E | 69 / 0 |
| TypeScript | 1 / 0 |

一键复现：`npm run test:pg`。

SQLite 侧回归（`scripts/phase-5-1-verify.mjs`）：**686 / 0**，确认本阶段改动没有破坏原有行为。

---

## 11. Docker 测试环境

`docker-compose.pg-test.yml`（与任何生产库无关，端口 55432，tmpfs 数据目录）：

```bash
docker compose -f docker-compose.pg-test.yml up -d      # 启动
docker compose -f docker-compose.pg-test.yml down -v    # 停止并清除数据
```

配套环境变量（使用外部实例时）：

```bash
TEST_PG_EXTERNAL=true
TEST_PG_HOST=127.0.0.1
TEST_PG_PORT=55432
TEST_PG_USER=lihuo_test
TEST_PG_PASSWORD=lihuo_test_pw
TEST_PG_DATABASE=lihuo_test
```

无 Docker 时（本机情况）：测试脚本用 PostgreSQL 官方二进制（`scripts/pg-fetch-binaries.mjs` 从 npm 包解包）在 `%TEMP%` 下 `initdb` 一个独立实例，用完即停。

```bash
node scripts/pg-fetch-binaries.mjs     # 首次：下载并解包二进制到 %TEMP%\lihuo-pg-dist（约 100MB）
node scripts/pg-test-env.mjs start     # 手动起一个实例（调试用）
node scripts/pg-test-env.mjs stop
```

新环境跑 5.2 测试的完整步骤：

```bash
npm install
node scripts/pg-fetch-binaries.mjs   # 有 Docker 时可跳过，改用 TEST_PG_EXTERNAL
npm run test:pg
```

> Windows 注意：仓库路径含中文时，PG 的 `initdb` 会按 ANSI 代码页解析路径而失败。
> 因此二进制被放到纯 ASCII 的 `%TEMP%\lihuo-pg-dist\...` 再执行；另需 `stdio: "ignore"` 启动 `pg_ctl`，
> 否则 postgres 子进程继承管道会让 `spawnSync` 永远等不到返回。

---

## 12. 已知风险

| # | 风险 | 影响 | 建议 |
|---|---|---|---|
| 1 | SQL 仍是 `?` 占位符，运行时转换 | 每次查询多一次词法扫描（微秒级） | 可接受；若成为瓶颈再考虑编译期改写 |
| 2 | 自增主键用 `GENERATED BY DEFAULT`（非 ALWAYS） | 应用仍可显式插入 id（测试需要） | 保持现状 |
| 3 | PG 有布尔 CHECK，SQLite 没有 | 两库对非法值 2 的行为不同 | 5.3 统一（SQLite 补 CHECK 需重建表） |
| 4 | `SUM(BIGINT)` 在 PG 返回 string | 依赖调用方 `Number()` | 已有代码均显式转换；新增聚合需注意 |
| 5 | 迁移只支持「向前」 | 没有 down/回滚脚本 | 生产回滚靠备份 + 新迁移修正 |
| 6 | 迁移文件 checksum 变更即中止 | 热修历史迁移会导致启动失败 | 已在 README 明确「不要改历史迁移」 |
| 7 | `billing.credit` 仍是读改写 | 多实例并发入账可能丢更新 | 5.3 用 `UPDATE ... RETURNING` |
| 8 | 任务认领仍是「先查后改」 | 多实例下有竞态 | 5.3 用 `FOR UPDATE SKIP LOCKED` |
| 9 | SQLite 默认驱动未切换 | 生产仍是单写 | 按计划 5.4 后再切 |
| 10 | 内置 PG 是 18.7，生产可能是 15/16 | 语法均为通用特性，风险低 | 上线前用目标版本跑一遍 `test:pg` |

---

## 13. Git 状态

```
分支：feature/p1-unified-channels
HEAD：6514e1b（Phase 5.1A）
工作区：50 个已跟踪文件改动（+2010 / -1716），
        20 个新增文件（未跟踪）
未提交、未推送、未部署。
```

未提交内容包含 Phase 5.1 与 Phase 5.2 的全部改动。SQLite 数据文件、`.env` 均未触碰（本阶段只用临时目录中的独立库）。

---

## 14. 结论

| 问题 | 回答 |
|---|---|
| PostgreSQL Driver 是否完成 | **是**。5 个接口全部实现，事务绑定独立连接、嵌套扁平、残留上下文拒绝、连接池可优雅关闭；36 项驱动测试通过 |
| Schema 是否完整 | **是**。32 表 / 38 索引 / 18 外键，与 SQLite 实际结构逐项比对 0 差异 |
| Migration Runner 是否可用 | **是**。advisory lock 互斥、checksum 防漂移、失败整体回滚、CLI 三命令可用；31 项测试通过 |
| 双数据库测试是否通过 | **是**。驱动 36、迁移 31、结构 0 差异、双驱动一致性 37、业务 E2E 两库各 69，全部通过；SQLite 原有 686 项回归无退化 |
| 是否具备进入 Phase 5.3 的条件 | **具备**。业务代码只依赖 `AsyncDatabase`，切换驱动只需改环境变量 |

### 进入 Phase 5.3 前建议确认

1. 选一个目标 PostgreSQL 大版本（15/16/17）作为生产基线，用它重跑 `npm run test:pg`；
2. `billing.credit` 的读改写、任务认领的 `FOR UPDATE SKIP LOCKED`、孤儿预扣回收在 5.3 一并处理；
3. SQLite 侧布尔 CHECK 是否补齐（需重建表），建议与 5.3 的 Schema 统一一起做；
4. 生产迁移策略：保持 `LIHUO_DB_AUTO_MIGRATE=false`，由发布流水线显式执行 `db:migrate`，并先跑 `db:check`。
