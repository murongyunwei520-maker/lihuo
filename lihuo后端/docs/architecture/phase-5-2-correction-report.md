# 离火后端 Phase 5.2 修正验收报告

- 范围：只修复 Phase 5.2 遗留的 7 类问题，**未进入 Phase 5.3**
- 分支：`feature/p1-unified-channels`
- HEAD：`6514e1b`（未变）
- 工作区：全部改动仍未提交、未推送、未部署
- 未触碰：前端、Studio、Drama、数据库 Schema 结构、BYOK 配额参数

---

## 1. 前置状态检查（修复前）

```
分支：feature/p1-unified-channels
HEAD：6514e1bc9785968fd4797c6815b05f9b44f4ff27
状态：49 个已跟踪文件修改、1 个删除（src/dal/state.ts）、28 个未跟踪文件
Diff：50 files changed, +2010 / -1716（不含 28 个新增文件）
暂存区：空
```

修复前先完整读取了 `git status` 与 `git diff --numstat`，全程**未使用** `git reset`、
`git clean`、`git checkout -- <path>`、`git restore`，也没有删除或重建任何现有文件。
所有修改都是对现有文件做定向替换/补充。

修复后同一份工作区仍保留全部改动，文件数只增不减（新增 6 个源码/测试文件 + 本报告）。

---

## 2. 七类问题的根因与修复

### 2.1 测试数据库安全（破坏性操作缺少目标校验）

**根因**

`migration-postgres-test.mjs` 直接执行 `DROP SCHEMA public CASCADE`，
`dual-driver-test.mjs` 直接批量 `DELETE` 业务表，两者都**只信任环境变量**：

- 没有任何库名/主机校验，`PGDATABASE` 指到线上库就会真的删；
- 外部实例与内置实例走同一条路径，没有「必须显式确认」这一层；
- `pg-test-env.resetDatabase()` 里也有同样的 `DROP SCHEMA`，同样无保护。

**修改文件**

| 文件 | 变更 |
|---|---|
| `scripts/pg-test-guard.mjs` | 新增：目标校验器 |
| `scripts/pg-guard-test.mjs` | 新增：24 项护栏测试（含真实建库验证） |
| `scripts/migration-postgres-test.mjs` | `resetAll()` 改为每次执行前校验；启动即校验一次 |
| `scripts/dual-driver-test.mjs` | 批量 DELETE 前校验，并打印目标 |
| `scripts/pg-test-env.mjs` | `env` 暴露托管标记；`resetDatabase()` 接入护栏 |

**修复方式**

校验**不读配置，直接问服务端**：

```sql
SELECT current_database(), current_user,
       COALESCE(inet_server_addr()::text,'local'), inet_server_port()
```

判定顺序（任一不过即 `UnsafeTestDatabaseError`，不做“尽力而为”）：

1. **库名黑名单**：`postgres`、`templateN`、含 `prod` / `production` / `staging` / `live`、
   `master`、`primary` —— 即使显式授权也不放行；
2. **库名白名单**：必须形如 `*_test` / `test_*` / 含 `_test_` 段，或在
   `TEST_PG_ALLOWED_DATABASES` 中显式列出；
3. **来源授权**：内置托管实例（`TEST_PG_MANAGED_INSTANCE=1`，由 `pg-test-env` 自动设置）
   或外部实例已显式确认（`TEST_PG_EXTERNAL_ACK=1`）；
4. **主机**：必须是回环地址，远程需 `TEST_PG_ALLOW_REMOTE=1`；
5. **破坏性操作**：托管实例直接放行；外部实例需 `TEST_PG_ALLOW_DESTRUCTIVE=1`。

`inet_server_addr()` 返回 inet 类型（`127.0.0.1/32`），护栏里统一剥掉掩码再比较——
这是首轮测试暴露的真实问题：不剥掩码会把回环地址判成远程。

**误连生产库的测试**（`pg-guard-test.mjs`）：

- 纯函数层：`lihuo` / `lihuo_production` / `lihuo_prod` / `lihuo_live_test` / `postgres` /
  `template1` / 空库名全部被拒；`lihuo_test`、`test_lihuo`、`lihuo_test_a`、白名单库放行；
- 真实实例层：在托管实例上**真的创建一个叫 `lihuo_production` 的库**并连上去，
  护栏必须拒绝（证明读的是服务端回答，不是配置）；
- 同一连接上清掉 `TEST_PG_MANAGED_INSTANCE` → 要求 `TEST_PG_EXTERNAL_ACK`；恢复后又放行。

### 2.2 数据库驱动配置（非法值静默降级）

**根因**

- `assertConfig()` 只把问题当成「提醒」，`index.ts` 在非生产环境仅 `console.warn`，
  然后 `env.db.driver` 已经回退成 `sqlite` ——拼错 `LIHUO_DB_DRIVER=postgrs` 会**静默写本地文件**；
- `readPgSsl()` 对任何未知取值都返回 `off`，`PGSSL=maybe` 会静默变成明文连接；
- 生产环境 `PGSSL=no-verify` 没有任何额外门槛；
- `PGPORT` 用 `readNum`，非法值静默回退 5432。

**修改文件**：`src/env.ts`、`src/index.ts`、`scripts/db-config-test.mjs`（新增）、
`scripts/lib/env-probe.mjs`（新增）、`.env.example`

**修复方式**

新增 `assertCriticalConfig(): string[]` 与 `assertConfig()` 分离：

- **致命项**（任何 `NODE_ENV` 都拒绝启动）：非法驱动、非法 `PGSSL`、postgres 模式缺
  `PGPASSWORD` / `PGDATABASE` / `PGHOST`、非法 `PGPORT`、生产环境未授权的 `no-verify`；
- `index.ts` 在 `prepareDirs()` 之后、`buildApp()` 之前检查，直接 `process.exit(1)`；
- `PGSSL` 改为严格集合解析（`invalid` 标记），合法值：
  `false/0/off/no/disable` → off，`true/1/yes/on/verify/verify-full` → verify，
  `no-verify/require/insecure` → no-verify；
- 生产放行 `no-verify` 的唯一开关是 `PGSSL_ALLOW_INSECURE=true`（显式、可审计）；
- `PGPORT` 单独解析并标记 `portInvalid`，不再静默回退。

**配置测试**（28 项）：18 项探针断言（子进程 import `env.ts`，不启服务）+ 3 项真实启动断言
（非法驱动 / 非法 PGSSL / 生产 no-verify 均 `exit 1` 且信息正确）。其中专门断言了
「非法驱动不再出现在 `assertConfig` 的提醒里」，防止有人把它改回警告。

### 2.3 Migration Runner（五处缺陷）

**根因**

| 缺陷 | 根因 |
|---|---|
| baseline 缺失不报错 | `readSqlDir` 用 `catch { return [] }`，目录不存在被当成“没有迁移” |
| 目录读取异常静默为空 | 同上，`ENOENT`/`ENOTDIR`/权限错误一视同仁 |
| 已应用版本文件丢失不报错 | 只遍历「磁盘上的文件」，从不反向检查「库里有但磁盘没有」 |
| checksum 漂移不阻止启动 | `autoMigrate=false` 时直接跳过 runner，漂移检测被绕过 |
| `db:check` 永久失败 | 只要日志里存在一条 `success=0` 就判定失败，修好重跑成功后仍永久报错 |

**修改文件**：`src/dal/migration-runner.ts`、`src/index.ts`、`scripts/db-migrate.mjs`、
`scripts/migration-postgres-test.mjs`

**修复方式**

1. `readSqlDir(dir, label)` 区分错误：`ENOENT` → 「目录不存在」；其余 → 「目录无法读取（code）」，
   都抛 `MigrationError`，不再返回空数组；
2. `assertBaselinePresent(schemaDir)`：`0001_baseline.sql` 必须存在，否则报错并说明
   「全新库无法初始化、结构无从校验」；
3. `MigrationStatus` 增加 `missingFiles`：库里有记录但磁盘没有文件；
4. `migrateUp` 在应用任何迁移前先做反向检查，缺文件直接终止（不在盲区改结构）；
5. `index.ts` 把完整性门禁**提到自动迁移分支之前**：`drifted` / `missingFiles` 任一非空即拒绝启动，
   与 `LIHUO_DB_AUTO_MIGRATE` 无关；
6. `checkMigrations` 改为按版本取**最后一次尝试**（`DISTINCT ON (version) … ORDER BY version, id DESC`），
   且已成功应用的版本不再计入失败；`listMigrations` 抛错时返回 `ok=false` 而不是崩溃。

**新增测试**（迁移套件从 31 → 47 项）：

- baseline 缺失 → 抛 `MigrationError` 且信息含「baseline 缺失」；
- 增量目录不存在 → 「目录不存在」（不是“没有迁移”）；
- 用文件冒充目录 → 「无法读取」；
- 漂移时**真实拉起 `src/index.ts`**，断言 `exit 1` 且日志含「checksum 漂移」；
- 删除 0002 文件后：`status.missingFiles` 命中、`migrateUp` 报「源文件已丢失」、
  `checkMigrations` 报同一问题、真实启动被阻断；
- 失败 → 修复 → 重跑成功 → `check` 恢复通过（这是「历史失败不再永久阻塞」的关键回归）；
- 清理后再 `check` 仍通过。

### 2.4 SQL 占位符（`?` 运算符冲突、`$n` 校验失效）

**根因**

- `?` 一律当占位符，PostgreSQL 的 jsonb `?` 运算符（`data ? 'key'`）会被改成 `$1`，
  参数与语义一起错位；
- 纯 `$n` SQL 的参数数量校验用 `count`（由 `?` 生成的数量，恒为 0），
  于是 `SELECT $1, $2` 传 2 个参数会误报，传 0 个反而“通过”；
- 跳号（`$1, $3`）、`$0` 没有任何检查。

**修改文件**：`src/dal/sql-placeholder.ts`、`scripts/sql-placeholder-test.mjs`

**修复方式**

- 引入转义：**`??` → 字面 `?`**（Knex/TypeORM 的通用约定），`?|`、`?&`、`@?` 仍按运算符原样保留；
- 未转义的原生运算符**明确报错而不是猜**：当 `?` 前是「表达式结尾」（标识符字符 / `)` / `]`）
  且后面紧跟 `'`、`"`、`$`、`?`、`(` 时，抛错并提示改写成 `??`。
  占位符前面必然是运算符/逗号/左括号，这个模式不会误伤正常参数；
- `@?` 改为**必须紧邻**（`sql[i-1] === "@"`）：`col @ ?` 里的 `?` 仍是参数；
- 纯 `$n` 模式：编号必须从 1 连续到最大编号，`$0` 直接报错；
  参数数量与 `existingNumbered` 比较（不再用 `?` 的计数）；
- 混合写法保持报错（无法确定顺序），**没有放宽**任何数量检查；
- `ConvertedSql` 增加 `effectivePlaceholders`，把「生效数量」显式化。

**测试**：46 → 61 项，新增覆盖 `??` 转义、`??` 与 `?|` 共存、`@?` 邻接、纯 `$n` 数量一致/偏多/偏少、
跳号、`$0`、未转义运算符（单引号/双引号/右操作数为参数）等。

### 2.5 Schema Diff（缺默认值/CHECK/精确类型/ON UPDATE）

**根因**

原比对只到「类型族」（`INT` vs `TEXT`）、主键、唯一、索引、外键（仅 ON DELETE）：

- `BIGINT` 与 `SMALLINT` 同属 `INT` → 布尔列写成 `SMALLINT` 或 `BIGINT` 都能过；
- 默认值、CHECK 完全不比；
- 外键 `ON UPDATE` 被丢弃；
- 布尔 CHECK 只存在于 PostgreSQL 这一事实没有显式建模，属于「恰好没比到」。

**修改文件**

| 文件 | 变更 |
|---|---|
| `scripts/lib/pg-type-map.mjs` | 新增：类型映射与布尔列清单的唯一事实源 |
| `scripts/gen-pg-baseline.mjs` | 改为引用共享映射（输出逐字节不变，已验证） |
| `scripts/schema-diff.mjs` | 重写比对维度与结果分类 |
| `scripts/schema-diff-negative-test.mjs` | 新增：12 项负向对照 |

**修复方式**

- **精确类型**：把 SQLite 声明类型按共享规则映射成期望的 `udt_name`
  （`INTEGER→int8`、布尔列→`int2`、`TEXT→text`、`REAL→float8`），与 `udt_name` 逐列比较；
- **默认值**：两侧都归一化后按「类型+值」比较
  （`'x'::text` ≡ `'x'`、`(0)` ≡ `0`、`NULL` ≡ 无默认值；数字 `0` 与字符串 `'0'` 不相等）；
- **CHECK**：解析 `pg_get_constraintdef`，区分「布尔 0/1 CHECK」与「其他 CHECK」；
  布尔列必须有 CHECK，非布尔列多出 CHECK 即差异；
- **外键**：`/DEL:` 与 `/UPD:` 都进入比较键；
- **结果分类**：`结构差异`（必须为 0）与 `有意保留的双驱动差异`（布尔 CHECK）分开输出，
  并断言「有意差异数量 == 预期布尔列数量」——数量不符也算失败，不做过滤跳过。

**负向对照**：故意注入 5 类破坏（改默认值、改类型、加非预期 CHECK、删布尔 CHECK、加 `ON UPDATE CASCADE`），
断言比对器逐项检出、退出码 1、并能定位到具体列。没有这个测试，「0 差异」可能只是「没比」。

### 2.6 PG 连接池（回滚后销毁健康连接）

**根因**

`finally` 里只要有异常就走 `client.release(failure)`，而 pg 的 `release(err)` 会**销毁连接**。
于是每一次业务回滚（唯一约束冲突、参数错误、业务校验失败）都会丢掉一条健康连接，
高并发下表现为连接数反复重建。

**修改文件**：`src/dal/postgres.ts`、`scripts/dal-postgres-test.mjs`

**修复方式**

用 `reusable` 标记「事务是否正常收尾」：

- `COMMIT` 成功 → 放回池；
- `ROLLBACK` 成功 → **同样放回池**（SQL 错误回滚后连接是健康的）；
- `BEGIN`/`ROLLBACK` 失败、或 `COMMIT` 失败（状态未知）→ `release(err)` 销毁。

业务异常仍然原样抛出，不被回滚错误覆盖。

**新增测试**（36 → 42 项）：

- 连续 5 次「进入事务 → 抛错 → 回滚」，`pg_backend_pid()` 必须始终相同（证明复用而非重建）；
- 3 次 SQL 层错误（`'x'::int`）回滚后仍复用同一 backend，且池可正常查询；
- 30 次事务后 `poolStats().total ≤ 2`（池上限）、`waiting = 0`（无泄漏与堆积）。

### 2.7 一键验收（只看断言不看退出码）

**根因**

`phase-5-2-verify.mjs` 只解析 `N 通过 / M 失败`，忽略子进程退出码：

- 脚本打印完结果后崩溃/`finally` 抛错 → 断言显示 0 失败但进程其实失败；
- 脚本吞掉失败并 `exit 0` → 断言数不为 0 失败时能发现，但「0 通过 0 失败」的崩溃会被当成通过；
- 覆盖范围缺 5.1 全量回归，也没核对文件清单与 Git 状态。

**修改文件**：`scripts/phase-5-2-verify.mjs`

**修复方式**

- `judge()` 双重判定：**断言 0 失败 且 退出码 0**；无汇总行 → 直接判失败（可能是崩溃）；
- 汇总取**最后一条** `N 通过 / M 失败`（嵌套套件会先打印分项）；
- 新增 `[E] 仓库状态一致性`：Git 条目数 = 修改+删除+新增+重命名、Diff 文件数 = 修改+删除、
  暂存区必须为空、`scripts/` 下不得残留点文件/日志；
- 全部 PostgreSQL 套件使用**独立实例 + 独立端口**（55460–55466），互不复用；
- 补入 `Phase 5.1 全量回归`（20 个套件 686 项）。

`[E]` 自身踩到一个坑并已修复：`git()` 助手用 `.trim()` 去尾部换行，把首行
`" M .env.example"` 的前导空格也吃掉了，导致「修改」少算 1 个、两处计数永远差 1。

---

## 3. 完整测试结果

命令：

```bash
node --experimental-strip-types --experimental-sqlite scripts/phase-5-2-verify.mjs
```

| # | 套件 | 修复前 | 修复后 | 结论 |
|---|---|---:|---:|---|
| 1 | SQL 占位符转换 | 46 | **61** | 0 失败 |
| 2 | 驱动配置（新增） | — | **28** | 0 失败 |
| 3 | 架构边界扫描 | 21 | 21 | 0 失败 |
| 4 | TypeScript `--noEmit` | 1 | 1 | 0 失败 |
| 5 | 测试库安全护栏（新增） | — | **24** | 0 失败 |
| 6 | PG Driver | 36 | **42** | 0 失败 |
| 7 | 迁移系统 | 31 | **47** | 0 失败 |
| 8 | 结构比对 | 1 | 1 | 0 失败（32 表 / 38 索引 / 25 布尔 CHECK 全对齐） |
| 9 | 结构比对负向对照（新增） | — | **12** | 0 失败 |
| 10 | 双驱动一致性 | 37 | 37 | 0 失败 |
| 11 | SQLite E2E | 69 | 69 | 0 失败 |
| 12 | PostgreSQL E2E | 69 | 69 | 0 失败 |
| 13 | Phase 5.1 全量回归（20 套件） | 未纳入 | **686** | 0 失败 |
| 14 | 仓库状态一致性（新增） | — | **4** | 0 失败 |
| | **合计** | **311** | **1102** | **0 失败** |

关键子项：

- 结构比对输出 `SQLite：32 张表 / 38 个显式索引` / `PostgreSQL：32 张表 / 38 个显式索引`，
  `布尔 CHECK 期望 25 个，实际 25 个`，最终 `结构一致：表、列、精确类型、可空、自增、默认值、
  主键、唯一约束、外键（含 ON UPDATE）、索引、CHECK 全部对齐`；
- 迁移套件中「启动被阻断」两项是**真实拉起 `src/index.ts`** 验证的，不是单测替身；
- 双驱动 E2E 两侧各 69/0，说明异步 DAL 在 SQLite 与 PostgreSQL 上行为一致；
- 全套件运行期间无 `async_tx_conflict`、无 `UnhandledPromiseRejection`、无残留 `postgres.exe`
  （各套件 `finally` 关闭实例）。

---

## 4. 本轮修复过程中的失败详情（如实记录）

这些是实施过程中真实出现的红灯，均已定位并修复，不是遗留问题：

| # | 失败现象 | 根因 | 处理 |
|---|---|---|---|
| 1 | `库名含 live 被拒绝` 未拒绝 | 用 `\blive\b`，而 `_` 是单词字符，`lihuo_live_test` 没有边界 | 改为分隔符边界 `(^|[_\-.])live([_\-.]\|$)`，`prod/production/staging` 同样收紧 |
| 2 | 真实实例护栏把 `127.0.0.1/32` 判成远程 | `inet_server_addr()` 返回 inet 带掩码 | 统一 `bareHost()` 剥掩码，返回给调用方的也是归一化值 |
| 3 | 结构比对报 25 条「意外的布尔 CHECK」 | `pg_get_constraintdef` 带 `CHECK` 前缀，被当成列名一部分 | 先去 `^check` 前缀 |
| 4 | `user_api_keys.last_test_ok` 仍不被识别 | nullable 变体 `col IS NULL OR col = ANY(...)`，第一个正则贪婪匹配整段 | 先匹配 nullable 变体，再匹配简单形式 |
| 5 | SQL 占位符测试 `?? 运算符` 失败 | 旧语义把 `??` 当运算符；新语义是转义 | 更新用例，并补「转义后仍正确编号」 |
| 6 | `col @ ?` 被当成 `@?` 运算符 | `@?` 判定用了「上一个非空白字符」 | 改为必须紧邻（`sql[i-1] === "@"`） |
| 7 | `PGPORT=0` 不报错 | `readNum` 对非法值静默回退 5432 | 单独解析 + `portInvalid` + 致命项 |
| 8 | 结构比对负向对照「非预期 CHECK」未命中 | 非布尔列的 CHECK 走的是「多出」分支，测试只找「意外的布尔 CHECK」 | 修正断言匹配（比对器本身是好的，第 4 步已定位到 `assets`） |
| 9 | 验收 `[E]` 两处计数差 1 | `git()` 用 `.trim()`，吃掉首行 `" M ..."` 的前导空格 | 改为只去尾部换行 |

---

## 5. 文件清单（本轮修正部分）

### 新增

```
scripts/pg-test-guard.mjs                 测试库目标护栏（黑名单/白名单/授权/破坏性）
scripts/pg-guard-test.mjs                 护栏测试（纯函数 19 项 + 真实实例 5 项）
scripts/db-config-test.mjs                驱动与 PGSSL 配置测试（28 项）
scripts/schema-diff-negative-test.mjs     结构比对负向对照（12 项）
scripts/lib/pg-type-map.mjs               类型映射与布尔列清单（唯一事实源）
scripts/lib/env-probe.mjs                 配置探针（子进程 import env.ts）
docs/architecture/phase-5-2-correction-report.md   本报告
```

### 修改

```
src/env.ts                       assertCriticalConfig / 严格 PGSSL / 严格 PGPORT
src/index.ts                     致命配置阻断 + 迁移完整性门禁（漂移/缺文件）
src/dal/postgres.ts              事务收尾按 reusable 判定，回滚成功不销毁连接
src/dal/sql-placeholder.ts       ?? 转义、原生 ? 运算符检测、$n 编号与数量校验
src/dal/migration-runner.ts      baseline/目录错误、missingFiles、失败记录按最新尝试
scripts/gen-pg-baseline.mjs      改用共享类型映射（输出不变）
scripts/schema-diff.mjs          默认值/精确类型/CHECK/ON UPDATE + 差异分类
scripts/phase-5-2-verify.mjs     断言+退出码双校验、补 5.1 回归、仓库状态核对
scripts/db-migrate.mjs           status 输出缺文件告警
scripts/migration-postgres-test.mjs  DROP 前校验 + 8 组新场景
scripts/dual-driver-test.mjs     DELETE 前校验
scripts/pg-test-env.mjs          托管标记 + resetDatabase 接入护栏
.env.example                     PGSSL_ALLOW_INSECURE 说明
```

---

## 6. Git 状态（修复完成后）

```
分支：feature/p1-unified-channels
HEAD：6514e1bc9785968fd4797c6815b05f9b44f4ff27（未变）
暂存区：空
Git 条目：85（修改 49 / 删除 1 / 新增 35，含本报告）
Diff 文件数：50（= 修改 49 + 删除 1），已跟踪部分 50 files changed, +2090 / -1717
未提交、未推送、未部署
```

`git status` 与实际 Diff 的一致性由验收脚本 `[E]` 段每次运行自动核对（4 项断言），
避免「文件清单写 78、实际 85」这类偏差。

---

## 7. 明确回答

| 问题 | 结论 |
|---|---|
| PostgreSQL Driver 是否完成 | **完成**。Pool + PoolClient 事务绑定、回滚后连接复用、连接池可关闭、BIGINT 安全整数校验；42 项测试通过 |
| Schema 是否完整 | **完整**。32 表 / 38 显式索引 / 18 外键 / 25 布尔 CHECK，与 SQLite 逐列比对（含默认值、精确类型）0 差异 |
| Migration Runner 是否可用 | **可用**。baseline 必检、目录异常不静默、advisory lock 互斥、checksum 漂移与缺文件阻断启动、失败记录可恢复；47 项测试通过 |
| 双数据库测试是否通过 | **通过**。同一套业务 E2E 在 SQLite 与 PostgreSQL 上各 69/0；双驱动一致性 37/0；合计 1102 项断言 0 失败 |
| 是否具备进入 Phase 5.3 的条件 | **具备**。无已知阻塞项；剩余风险见第 8 节，均不阻塞 5.3 |

---

## 8. 已知风险与边界

1. **本轮仍未提交**：价值最高的一次改进是尽快 `git stash create` 或提交到私有分支。
   上一轮误删恢复耗时约两小时，根源就是全部改动长期未落盘。
2. **外部 PostgreSQL 需显式确认**：`TEST_PG_EXTERNAL=true` 时现在必须同时设置
   `TEST_PG_EXTERNAL_ACK=1`，否则所有测试拒绝执行。这是有意的破坏性变更，
   CI 脚本若用外部实例需要同步加变量。
3. **`??` 语义变更**：历史代码若把 `??` 当运算符会受影响。已全仓检查，业务 SQL 中无 `??` 用法。
4. **`DROP SCHEMA` 仍是测试手段**：护栏只能保证「目标像测试库」，无法阻止对
   名为 `*_test` 的生产库误操作。命名规范 + 独立实例仍是主要防线。
5. **Schema 的布尔 CHECK 差异是「有意保留」**：SQLite 侧历史 Schema 无 CHECK，
   统一它需要重建表，属于独立改动，本轮不做；比对器会持续以「有意差异」显式列出（25 条）。
6. **连接池回滚复用**依赖 PostgreSQL 事务语义（SQL 错误后连接仍可用）；
   若未来出现连接级错误（网络中断），`ROLLBACK` 会失败并销毁连接，逻辑已覆盖。
