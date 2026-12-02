#!/usr/bin/env node
/**
 * 双驱动一致性测试：同一组业务操作分别在 SQLite 与 PostgreSQL 上执行，
 * 比较查询结果、写入结果、事务行为、主键返回、类型解析、金额/时间/布尔处理。
 *
 * 不是 mock：PostgreSQL 侧连的是真实实例（内置二进制或外部实例）。
 *
 * 用法：
 *   node --experimental-strip-types --experimental-sqlite scripts/dual-driver-test.mjs
 * 子进程模式（内部使用）：
 *   ... --run sqlite | --run postgres
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);

/* ------------------------------ 子进程：执行观测 ------------------------------ */

async function runObservations(driver) {
  const dal = await import("../src/dal/index.ts");
  const { insertReturningId, queryOne, queryAll, execute, transaction, dbDriver } = dal;

  if (driver === "postgres") {
    const { migrateUp } = await import("../src/dal/migration-runner.ts");
    await migrateUp();
    const { pgPoolForMigrations, closePostgresPool } = await import("../src/dal/postgres.ts");
    const { assertSafeTestDatabase, describeTarget } = await import("./pg-test-guard.mjs");
    // 批量 DELETE 业务表之前必须确认目标：托管测试实例，或已显式授权的外部测试库
    const target = await assertSafeTestDatabase(pgPoolForMigrations(), { destructive: true, context: "dual-driver" });
    console.error(`[dual] 清空业务表：${describeTarget(target)}`);
    await pgPoolForMigrations().query(
      "DELETE FROM projects; DELETE FROM sessions; DELETE FROM login_attempts; DELETE FROM credit_transactions; DELETE FROM audit_logs; DELETE FROM usage_records; DELETE FROM point_transactions; DELETE FROM tasks; DELETE FROM user_api_keys; DELETE FROM users;",
    );
    const obs = await collect({ insertReturningId, queryOne, queryAll, execute, transaction });
    await closePostgresPool();
    return obs;
  }

  const obs = await collect({ insertReturningId, queryOne, queryAll, execute, transaction });
  const { closeDb } = await import("../src/db.ts");
  closeDb();
  return obs;
}

async function collect({ insertReturningId, queryOne, queryAll, execute, transaction }) {
  const now = Math.floor(Date.now() / 1000);
  const out = {};

  const ts = now;
  const userId = await insertReturningId(
    `INSERT INTO users (username, password_hash, role, status, quota_cents, points, email, created_at, updated_at)
     VALUES (?, ?, 'user', 'active', ?, ?, ?, ?, ?)`,
    ["dual_a", "hash", 12345, 7, "dual_a@example.com", ts, ts],
  );
  out.insertReturnsPositiveInt = Number.isInteger(userId) && userId > 0;

  const second = await insertReturningId(
    `INSERT INTO users (username, password_hash, role, status, quota_cents, points, created_at, updated_at)
     VALUES (?, ?, 'user', 'active', ?, 0, ?, ?)`,
    ["dual_b", "hash", 0, ts, ts],
  );
  out.identityIncrements = second === userId + 1;

  const row = await queryOne(`SELECT id, username, quota_cents, points, created_at, role, status FROM users WHERE id = ?`, [userId]);
  out.rowText = row?.username;
  out.moneyExact = row?.quota_cents === 12345 && Number.isInteger(row?.quota_cents);
  out.pointsExact = row?.points === 7;
  out.timestampIsNumber = typeof row?.created_at === "number";
  out.timestampMatches = Math.abs(Number(row?.created_at) - ts) <= 2;
  out.defaultRole = row?.role;
  out.defaultStatus = row?.status;

  const updated = await execute(`UPDATE users SET quota_cents = ? WHERE id = ?`, [99999, userId]);
  out.affectedOne = updated.affectedRows === 1;
  const noop = await execute(`UPDATE users SET quota_cents = ? WHERE id = ?`, [1, 999999]);
  out.affectedZero = noop.affectedRows === 0;

  const countRow = await queryOne(`SELECT COUNT(*) AS n FROM users`);
  out.countIsNumber = typeof countRow?.n === "number" && countRow.n === 2;

  const list = await queryAll(`SELECT username FROM users ORDER BY id LIMIT ? OFFSET ?`, [1, 1]);
  out.limitOffset = list.length === 1 && list[0]?.username === "dual_b";

  const missing = await queryOne(`SELECT * FROM users WHERE username = ?`, ["nobody"]);
  out.missingUndefined = missing === undefined;

  // projects 的主键是 (user_id, id) 且 id 为 TEXT：insertReturningId 只用于自增整数主键，
  // 这里用 affectedRows 断言写入成功。
  const projectInsert = await execute(
    `INSERT INTO projects (user_id, id, title, revision, schema_version, payload, node_count, connection_count, created_at, updated_at)
     VALUES (?, ?, ?, 1, 1, ?, 1, 0, ?, ?)`,
    [userId, "p_dual", "双驱动画布", JSON.stringify({ nodes: 1 }), ts, ts],
  );
  out.projectInsertAffected = projectInsert.affectedRows;
  const project = await queryOne(`SELECT id, payload FROM projects WHERE user_id = ? AND id = ?`, [userId, "p_dual"]);
  out.projectRoundTrip = project?.payload === JSON.stringify({ nodes: 1 });

  // 唯一约束冲突
  try {
    await execute(`INSERT INTO users (username, password_hash, role, status, quota_cents, points, created_at, updated_at)
                   VALUES ('dual_a', 'x', 'user', 'active', 0, 0, ?, ?)`, [ts, ts]);
    out.uniqueConflictThrows = false;
  } catch {
    out.uniqueConflictThrows = true;
  }

  // ON CONFLICT DO NOTHING
  const ignored = await execute(
    `INSERT INTO users (username, password_hash, role, status, quota_cents, points, created_at, updated_at)
     VALUES ('dual_a', 'x', 'user', 'active', 0, 0, ?, ?) ON CONFLICT DO NOTHING`,
    [ts, ts],
  );
  out.onConflictAffected = ignored.affectedRows;

  // 事务提交
  await transaction(async (tx) => {
    await tx.execute(`UPDATE users SET points = ? WHERE id = ?`, [11, userId]);
  });
  out.txCommit = (await queryOne(`SELECT points FROM users WHERE id = ?`, [userId]))?.points === 11;

  // 事务回滚
  try {
    await transaction(async (tx) => {
      await tx.execute(`UPDATE users SET points = ? WHERE id = ?`, [99, userId]);
      throw new Error("rollback");
    });
  } catch {
    /* 预期 */
  }
  out.txRollback = (await queryOne(`SELECT points FROM users WHERE id = ?`, [userId]))?.points === 11;

  // 嵌套事务：内层错误被外层捕获 → 一起提交
  await transaction(async (tx) => {
    await tx.execute(`UPDATE users SET points = ? WHERE id = ?`, [21, userId]);
    try {
      await tx.transaction(async (inner) => {
        await inner.execute(`UPDATE users SET points = ? WHERE id = ?`, [22, userId]);
        throw new Error("inner");
      });
    } catch {
      /* 忽略 */
    }
  });
  out.nestedCommit = (await queryOne(`SELECT points FROM users WHERE id = ?`, [userId]))?.points === 22;

  // 布尔（0/1）
  await execute(`INSERT INTO user_api_keys (id, user_id, name, provider_type, base_url, api_key_hint, is_default, created_at, updated_at)
                 VALUES (?, ?, ?, 'mock', '', '', 1, ?, ?)`, ["uk_dual", userId, "双驱动渠道", ts, ts]);
  const key = await queryOne(`SELECT is_default FROM user_api_keys WHERE id = ?`, ["uk_dual"]);
  out.booleanIsNumber = key?.is_default === 1;

  // 布尔 CHECK 约束（写 2 必须被拒）
  try {
    await execute(`UPDATE user_api_keys SET is_default = 2 WHERE id = ?`, ["uk_dual"]);
    out.booleanCheckEnforced = false;
  } catch {
    out.booleanCheckEnforced = true;
  }

  return out;
}

/* ------------------------------ 父进程：比对 ------------------------------ */

function runChild(driver, env) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", SELF, "--run", driver], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => {
      out += c.toString();
    });
    child.stderr.on("data", (c) => {
      err += c.toString();
    });
    child.on("close", (code) => resolveRun({ code, out, err }));
  });
}

async function main() {
  const { PostgresTestEnv } = await import("./pg-test-env.mjs");
  const pgEnv = new PostgresTestEnv();
  await pgEnv.start();
  const sqliteDir = mkdtempSync(join(tmpdir(), "lihuo-dual-"));

  let pass = 0;
  let fail = 0;
  const failures = [];
  const check = (name, ok, extra = "") => {
    if (ok) {
      pass += 1;
      console.log(`  ✓ ${name}`);
    } else {
      fail += 1;
      failures.push(name);
      console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
    }
  };

  try {
    console.log("\n[1] 两库分别执行同一组操作");
    const sqliteRun = await runChild("sqlite", {
      LIHUO_DB_DRIVER: "",
      LIHUO_DATA_DIR: sqliteDir,
      LIHUO_DB_FILE: "dual.db",
    });
    const pgRun = await runChild("postgres", pgEnv.env);

    check("SQLite 子进程退出码 0", sqliteRun.code === 0, (sqliteRun.err || sqliteRun.out).slice(-300));
    check("PostgreSQL 子进程退出码 0", pgRun.code === 0, (pgRun.err || pgRun.out).slice(-300));

    const parse = (run) => {
      const line = run.out.split("\n").find((l) => l.trim().startsWith("{"));
      return line ? JSON.parse(line) : null;
    };
    const lite = parse(sqliteRun);
    const pg = parse(pgRun);
    check("两侧都输出了观测结果", Boolean(lite && pg));

    if (lite && pg) {
      console.log("\n[2] 逐项比对");
      // booleanCheckEnforced 是有意保留的差异（PG 有 CHECK，SQLite 历史 Schema 没有），单独断言
      const keys = Object.keys(lite).filter((key) => key !== "booleanCheckEnforced");
      for (const key of keys) {
        check(`${key} 一致（${JSON.stringify(lite[key])}）`, JSON.stringify(lite[key]) === JSON.stringify(pg[key]), `SQLite=${JSON.stringify(lite[key])} PG=${JSON.stringify(pg[key])}`);
      }

      console.log("\n[2b] 已知差异（记录，不作为一致性要求）");
      console.log(`  · 布尔 CHECK：SQLite=${lite.booleanCheckEnforced} / PG=${pg.booleanCheckEnforced}`);
      check("PostgreSQL 强制布尔 CHECK(0/1)", pg.booleanCheckEnforced === true);
      check("SQLite 历史 Schema 无 CHECK（按设计保留，待统一）", lite.booleanCheckEnforced === false);

      console.log("\n[3] 关键语义断言（不依赖另一侧）");
      check("主键返回为正整数", lite.insertReturnsPositiveInt && pg.insertReturnsPositiveInt);
      check("金额为整数且精确", lite.moneyExact && pg.moneyExact);
      check("时间为整数且与写入一致", lite.timestampMatches && pg.timestampMatches);
      check("布尔为 0/1 数值", lite.booleanIsNumber && pg.booleanIsNumber);
      check("PostgreSQL 布尔 CHECK 生效（0/1 之外被拒）", pg.booleanCheckEnforced === true);
      check("唯一冲突抛错", lite.uniqueConflictThrows && pg.uniqueConflictThrows);
      check("ON CONFLICT DO NOTHING 受影响行数为 0", lite.onConflictAffected === 0 && pg.onConflictAffected === 0);
      check("事务回滚语义一致", lite.txRollback && pg.txRollback);
      check("嵌套事务扁平语义一致", lite.nestedCommit && pg.nestedCommit);
      check("LIMIT/OFFSET 语义一致", lite.limitOffset && pg.limitOffset);
    }
  } finally {
    await pgEnv.stop();
    try {
      rmSync(sqliteDir, { recursive: true, force: true });
    } catch {
      /* Windows 句柄 */
    }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail > 0) console.log("失败项：\n  - " + failures.join("\n  - "));
  process.exit(fail === 0 ? 0 : 1);
}

/* ------------------------------ 入口 ------------------------------ */

const runIdx = process.argv.indexOf("--run");
if (runIdx > 0) {
  const driver = process.argv[runIdx + 1];
  process.env.LIHUO_DB_DRIVER = driver === "postgres" ? "postgres" : "sqlite";
  try {
    const obs = await runObservations(driver);
    console.log(JSON.stringify(obs));
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
} else {
  await main();
}
