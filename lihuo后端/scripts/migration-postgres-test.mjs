#!/usr/bin/env node
/**
 * PostgreSQL Schema + 迁移系统测试（真实 PG 实例）。
 *
 * 覆盖：
 *  [1] 全新库初始化：baseline 建表、索引、约束
 *  [2] 表/索引数量与 SQLite 对齐（结构由 schema-diff 全量比对）
 *  [3] 迁移记录：version / checksum / 执行时间
 *  [4] 重复执行幂等（第二次不重复应用）
 *  [5] checksum 漂移检测
 *  [6] 迁移中途失败整体回滚
 *  [7] advisory lock 并发互斥
 *  [8] status / check 命令能力
 *
 * 用法：node --experimental-strip-types scripts/migration-postgres-test.mjs
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PostgresTestEnv } from "./pg-test-env.mjs";
import { assertSafeTestDatabase, describeTarget } from "./pg-test-guard.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pgEnv = new PostgresTestEnv();
await pgEnv.start();
Object.assign(process.env, pgEnv.env);
process.env.PGPOOL_MAX = "6";

const { pgPoolForMigrations, closePostgresPool } = await import("../src/dal/postgres.ts");
const { listMigrations, migrateUp, migrationStatus, checkMigrations, MigrationError } = await import(
  "../src/dal/migration-runner.ts"
);

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, extra = "") {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const pool = pgPoolForMigrations();
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32);

async function tableCount() {
  const res = await pool.query(
    `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name NOT LIKE 'schema_migration%'`,
  );
  return Number(res.rows[0].n);
}

/**
 * 只数「显式创建」的索引：排除主键与 UNIQUE 约束自动生成的索引
 * （SQLite 侧同样不计 sqlite_autoindex_*，两边口径必须一致）。
 */
async function indexCount() {
  const res = await pool.query(
    `SELECT COUNT(*) AS n
       FROM pg_indexes i
      WHERE i.schemaname = 'public'
        AND i.tablename NOT LIKE 'schema_migration%'
        AND NOT EXISTS (
          SELECT 1 FROM pg_constraint c
           WHERE c.conindid = (quote_ident(i.schemaname) || '.' || quote_ident(i.indexname))::regclass
             AND c.contype IN ('p', 'u')
        )`,
  );
  return Number(res.rows[0].n);
}

/**
 * 清空 public schema。这是整套测试里唯一的不可逆操作，所以每次执行前都重新
 * 校验真实连接目标：库名必须像测试库、必须是托管实例或已显式确认、破坏性操作需授权。
 * 不读 PGDATABASE，直接问服务端 current_database()。
 */
/**
 * 以「真实启动」的方式验证迁移门禁：拉起 src/index.ts，期望它在监听端口之前退出。
 * 这是唯一能证明「漂移/缺文件会阻止服务起来」的方式——单测 runner 只说明函数会抛错。
 */
function runServerExpectFail(extraEnv = {}, timeoutMs = 30_000) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", "src/index.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        ...pgEnv.env,
        LIHUO_MOCK_GATEWAY: "true",
        LIHUO_DATA_DIR: mkdtempSync(join(tmpdir(), "lihuo-boot-")),
        STORAGE_DRIVER: "local",
        LIHUO_LOG_LEVEL: "warn",
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => {
      out += c.toString();
    });
    child.stderr.on("data", (c) => {
      out += c.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code, out });
    });
  });
}

async function resetAll(context = "resetAll") {
  await assertSafeTestDatabase(pool, { destructive: true, context });
  await pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
}

async function main() {
  console.log("\n[1] 全新库初始化");
  // 进入任何用例之前先确认目标：连错库时这里就失败，不会执行到 DROP
  const target = await assertSafeTestDatabase(pool, { destructive: true, context: "startup" });
  console.log(`  目标：${describeTarget(target)}（托管实例=是）`);
  await resetAll("case-1");
  const files = listMigrations();
  check("发现 baseline 迁移", files.length >= 1 && files[0].version === "0001", files.map((f) => f.version).join(","));

  const first = await migrateUp();
  check("首次迁移应用了 baseline", first.applied.includes("0001"), JSON.stringify(first.applied));

  const tables = await tableCount();
  const indexes = await indexCount();
  check("业务表数量 63（含 Agent 线程与设置表）", tables === 63, String(tables));
  check("索引数量 63（不含主键索引）", indexes === 63, String(indexes));

  const identity = await pool.query(
    `SELECT column_name, is_identity FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='id'`,
  );
  check("users.id 为 identity", identity.rows[0]?.is_identity === "YES", JSON.stringify(identity.rows[0]));

  const boolCheck = await pool.query(
    `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
     WHERE c.contype='c' AND t.relname='user_api_keys' AND pg_get_constraintdef(c.oid) LIKE '%is_default%'`,
  );
  check("布尔列有 CHECK(0/1) 约束", boolCheck.rows.some((r) => /is_default/.test(r.def)), JSON.stringify(boolCheck.rows));

  const fk = await pool.query(
    `SELECT COUNT(*) AS n FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid WHERE c.contype='f' AND t.relname='channel_models'`,
  );
  check("外键已建立（channel_models → channels）", Number(fk.rows[0].n) >= 1, String(fk.rows[0].n));

  const partial = await pool.query(`SELECT indexdef FROM pg_indexes WHERE indexname='idx_byok_default'`);
  check("部分唯一索引带 WHERE", /WHERE/.test(partial.rows[0]?.indexdef ?? ""), partial.rows[0]?.indexdef);

  const modelColumns = await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='models'",
  );
  check("模型注册表包含权限与校验列", ["channel", "constraints", "capability_detail", "access_tier"]
    .every(column => modelColumns.rows.some(row => row.column_name === column)));

  console.log("\n[2] 迁移记录");
  const status = await migrationStatus();
  check("当前版本为 0015", status.currentVersion === "0015", String(status.currentVersion));
  check("已应用记录含 checksum", /^[0-9a-f]{32}$/.test(status.applied[0]?.checksum ?? ""), status.applied[0]?.checksum);
  check("记录执行耗时", Number(status.applied[0]?.duration_ms) >= 0, String(status.applied[0]?.duration_ms));
  check("无待执行迁移", status.pending.length === 0, String(status.pending.length));

  const log = await pool.query(`SELECT success, version FROM schema_migration_log ORDER BY id DESC LIMIT 1`);
  check("尝试日志记录成功状态", Number(log.rows[0]?.success) === 1, JSON.stringify(log.rows[0]));

  console.log("\n[3] 重复执行幂等");
  const second = await migrateUp();
  check("第二次不重复应用", second.applied.length === 0, JSON.stringify(second.applied));
  check("跳过 15 个已应用迁移（含 baseline）", second.skipped.length === 15, JSON.stringify(second.skipped));
  check("表数量不变", (await tableCount()) === 63, String(await tableCount()));

  console.log("\n[4] 追加迁移与 checksum 漂移");
  // 临时造一个迁移文件验证 runner 的增量能力与漂移检测
  const migDir = join(ROOT, "src", "dal", "migrations", "postgres");
  mkdirSync(migDir, { recursive: true });
  // 用 0099 起编号，避免与真实迁移（0002/0003/0004）冲突
  const probePath = join(migDir, "0099_probe_table.sql");
  writeFileSync(probePath, "CREATE TABLE IF NOT EXISTS probe_migration_table (id BIGINT PRIMARY KEY);\n", "utf8");
  try {
    const third = await migrateUp();
    check("增量迁移被应用", third.applied.includes("0099"), JSON.stringify(third.applied));
    check("增量表已创建", (await tableCount()) === 64, String(await tableCount()));

    const after = await migrationStatus();
    check("版本推进到 0099", after.currentVersion === "0099", String(after.currentVersion));

    // 改动已应用文件 → 必须报错而不是静默重跑
    writeFileSync(probePath, "CREATE TABLE IF NOT EXISTS probe_migration_table (id BIGINT PRIMARY KEY, x TEXT);\n", "utf8");
    let drift = null;
    try {
      await migrateUp();
    } catch (error) {
      drift = error;
    }
    check("已应用迁移被改动时报错", drift instanceof MigrationError && /已执行过/.test(drift.message), String(drift?.message).slice(0, 80));
    const driftStatus = await migrationStatus();
    check("status 能报出漂移", driftStatus.drifted.some((d) => d.version === "0099"), JSON.stringify(driftStatus.drifted));
    const integrity = await checkMigrations();
    check("完整性检查为不通过", integrity.ok === false, JSON.stringify(integrity.problems).slice(0, 120));

    // 漂移必须阻止**正常启动**（不只是 migrateUp 报错）
    const bootDrift = await runServerExpectFail();
    check("启动被阻断：checksum 漂移", bootDrift.code === 1 && /checksum 漂移/.test(bootDrift.out), `code=${bootDrift.code} ${bootDrift.out.slice(-160)}`);

    // 已应用版本的文件被删除：状态、迁移、完整性检查、启动门禁都要报
    rmSync(probePath, { force: true });
    const missingStatus = await migrationStatus();
    check("status 报出缺失文件", missingStatus.missingFiles.includes("0099"), JSON.stringify(missingStatus.missingFiles));

    let missingError = null;
    try {
      await migrateUp();
    } catch (error) {
      missingError = error;
    }
    check(
      "migrateUp 报错：已应用文件丢失",
      missingError instanceof MigrationError && /源文件已丢失/.test(missingError.message),
      String(missingError?.message).slice(0, 100),
    );

    const missingCheck = await checkMigrations();
    check(
      "完整性检查报出缺失文件",
      missingCheck.ok === false && missingCheck.problems.some((p) => /源文件已丢失/.test(p)),
      JSON.stringify(missingCheck.problems).slice(0, 140),
    );

    const bootMissing = await runServerExpectFail();
    check(
      "启动被阻断：迁移源文件缺失",
      bootMissing.code === 1 && /源文件缺失/.test(bootMissing.out),
      `code=${bootMissing.code} ${bootMissing.out.slice(-160)}`,
    );
  } finally {
    // 还原：删掉探针文件并把 0002 记录清掉，避免污染后续用例
    rmSync(probePath, { force: true });
    await pool.query(`DELETE FROM schema_migrations WHERE version = '0099'`);
    await pool.query(`DELETE FROM schema_migration_log WHERE version = '0099'`);
    await pool.query(`DROP TABLE IF EXISTS probe_migration_table`);
  }
  check("清理后回到 0015", (await migrationStatus()).currentVersion === "0015");

  console.log("\n[5] 迁移失败整体回滚");
  const badPath = join(migDir, "0098_broken.sql");
  writeFileSync(badPath, "CREATE TABLE IF NOT EXISTS broken_table (id BIGINT);\nSELECT this_column_does_not_exist FROM broken_table;\n", "utf8");
  try {
    let failed = null;
    try {
      await migrateUp();
    } catch (error) {
      failed = error;
    }
    check("失败迁移抛出 MigrationError", failed instanceof MigrationError, String(failed?.message).slice(0, 80));
    const brokenExists = await pool.query(
      `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='broken_table'`,
    );
    check("失败迁移的建表被回滚", Number(brokenExists.rows[0].n) === 0, String(brokenExists.rows[0].n));
    const versions = await pool.query(`SELECT COUNT(*) AS n FROM schema_migrations WHERE version='0098'`);
    check("失败版本未写入已应用表", Number(versions.rows[0].n) === 0, String(versions.rows[0].n));
    const logs = await pool.query(`SELECT success, error FROM schema_migration_log WHERE version='0098' ORDER BY id DESC LIMIT 1`);
    check("失败尝试被记录", Number(logs.rows[0]?.success) === 0 && Boolean(logs.rows[0]?.error), JSON.stringify(logs.rows[0])?.slice(0, 100));
  } finally {
    rmSync(badPath, { force: true });
    await pool.query(`DELETE FROM schema_migration_log WHERE version = '0098'`);
  }

  console.log("\n[6] advisory lock 并发互斥");
  await resetAll("case-6");
  const results = await Promise.allSettled([migrateUp(), migrateUp(), migrateUp()]);
  const okCount = results.filter((r) => r.status === "fulfilled").length;
  check("三个并发 migrateUp 全部成功（互相等待）", okCount === 3, results.map((r) => r.status).join(","));
  const afterConcurrent = await migrationStatus();
  check("并发后只应用一次", afterConcurrent.applied.length === 15, JSON.stringify(afterConcurrent.applied.map((a) => a.version)));
  check("并发后表结构完整", (await tableCount()) === 63, String(await tableCount()));

  console.log("\n[7] 完整性检查");
  const finalCheck = await checkMigrations();
  check("结构完整时 check 通过", finalCheck.ok === true, JSON.stringify(finalCheck.problems).slice(0, 160));

  console.log("\n[8] baseline 与目录异常不得静默");
  {
    const emptyDir = mkdtempSync(join(tmpdir(), "lihuo-no-baseline-"));
    let noBaseline = null;
    try {
      listMigrations({ schemaDir: emptyDir });
    } catch (error) {
      noBaseline = error;
    }
    check(
      "baseline 缺失明确报错",
      noBaseline instanceof MigrationError && /baseline 缺失/.test(noBaseline.message),
      String(noBaseline?.message).slice(0, 100),
    );

    let missingDir = null;
    try {
      // baseline 目录正常，但增量目录不存在：必须是「目录不存在」而不是「没有迁移」
      listMigrations({ migrationsDir: join(emptyDir, "not-exist") });
    } catch (error) {
      missingDir = error;
    }
    check(
      "增量目录缺失明确报错（不当作空目录）",
      missingDir instanceof MigrationError && /目录不存在/.test(missingDir.message),
      String(missingDir?.message).slice(0, 100),
    );

    // 目录不可读（用文件冒充目录 → ENOTDIR）
    const fakeDir = join(emptyDir, "iam-a-file");
    writeFileSync(fakeDir, "x", "utf8");
    let unreadable = null;
    try {
      listMigrations({ migrationsDir: fakeDir });
    } catch (error) {
      unreadable = error;
    }
    check(
      "目录读取异常明确报错",
      unreadable instanceof MigrationError && /无法读取|目录不存在/.test(unreadable.message),
      String(unreadable?.message).slice(0, 100),
    );
    rmSync(emptyDir, { recursive: true, force: true });
  }

  console.log("\n[9] 迁移失败 → 修复 → 重跑成功 → check 恢复");
  {
    const fixPath = join(migDir, "0097_fixable.sql");
    writeFileSync(fixPath, "CREATE TABLE fixable_table (id BIGINT);\nSELECT missing_column FROM fixable_table;\n", "utf8");
    try {
      let firstError = null;
      try {
        await migrateUp();
      } catch (error) {
        firstError = error;
      }
      check("首次执行失败并抛 MigrationError", firstError instanceof MigrationError, String(firstError?.message).slice(0, 100));

      const afterFail = await checkMigrations();
      check("失败后 check 不通过", afterFail.ok === false, "ok=" + afterFail.ok);
      check(
        "失败原因可读（未解决的尝试）",
        afterFail.problems.some((p) => /最近一次尝试失败/.test(p)),
        JSON.stringify(afterFail.problems).slice(0, 160),
      );

      // 修复同一版本文件（未应用版本允许改内容），重跑
      writeFileSync(fixPath, "CREATE TABLE fixable_table (id BIGINT);\n", "utf8");
      const rerun = await migrateUp();
      check("修复后重跑应用成功", rerun.applied.includes("0097"), JSON.stringify(rerun.applied));

      const afterFix = await checkMigrations();
      check(
        "修复后 check 恢复通过（历史失败记录不再永久阻塞）",
        afterFix.ok === true,
        JSON.stringify(afterFix.problems).slice(0, 160),
      );
    } finally {
      rmSync(fixPath, { force: true });
      await pool.query(`DELETE FROM schema_migrations WHERE version = '0097'`);
      await pool.query(`DELETE FROM schema_migration_log WHERE version = '0097'`);
      await pool.query(`DROP TABLE IF EXISTS fixable_table`);
    }
    const afterCleanup = await checkMigrations();
    check("清理后 check 仍通过", afterCleanup.ok === true, JSON.stringify(afterCleanup.problems).slice(0, 120));
  }

  console.log("\n[10] 非法配置阻止启动");
  {
    const badDriver = await runServerExpectFail({ LIHUO_DB_DRIVER: "postgrs" });
    check(
      "非法 LIHUO_DB_DRIVER 拒绝启动",
      badDriver.code === 1 && /LIHUO_DB_DRIVER/.test(badDriver.out) && /不支持/.test(badDriver.out),
      `code=${badDriver.code} ${badDriver.out.slice(-160)}`,
    );

    const badSsl = await runServerExpectFail({ PGSSL: "maybe" });
    check(
      "非法 PGSSL 拒绝启动",
      badSsl.code === 1 && /PGSSL/.test(badSsl.out) && /不支持/.test(badSsl.out),
      `code=${badSsl.code} ${badSsl.out.slice(-160)}`,
    );
  }
}

try {
  await main();
} catch (error) {
  console.error("\n迁移测试异常：", error);
  fail += 1;
} finally {
  await closePostgresPool();
  await pgEnv.stop();
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) console.log("失败项：\n  - " + failures.join("\n  - "));
process.exit(fail === 0 ? 0 : 1);
