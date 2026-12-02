#!/usr/bin/env node
/**
 * 结构比对器的**负向对照**：故意把 PostgreSQL 改坏，确认 schema-diff 会报出来。
 *
 * 为什么必须有这个测试：
 * 一个「永远输出 0 差异」的比对器也能让正向用例全绿。这里逐项注入
 * 默认值 / 精确类型 / CHECK / 布尔 CHECK / 外键 ON UPDATE 的偏差，
 * 只要有一类没被检出，本测试就失败。
 *
 * 用法：node --experimental-strip-types scripts/schema-diff-negative-test.mjs
 */

import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PostgresTestEnv } from "./pg-test-env.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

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

const pgEnv = new PostgresTestEnv();
await pgEnv.start();
Object.assign(process.env, pgEnv.env);

const { pgPoolForMigrations, closePostgresPool } = await import("../src/dal/postgres.ts");
const { migrateUp } = await import("../src/dal/migration-runner.ts");

const pool = pgPoolForMigrations();

function runDiff() {
  return new Promise((resolveRun) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--experimental-sqlite", "scripts/schema-diff.mjs"],
      { cwd: ROOT, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (c) => {
      out += c.toString();
    });
    child.stderr.on("data", (c) => {
      out += c.toString();
    });
    child.on("close", (code) => resolveRun({ code, out }));
  });
}

try {
  console.log("\n[1] 基线：未改动时必须通过");
  await migrateUp();
  const clean = await runDiff();
  check("干净结构退出码 0", clean.code === 0, `code=${clean.code}`);
  check("干净结构输出「结构一致」", clean.out.includes("结构一致"));

  console.log("\n[2] 注入差异");
  // a) 默认值被改
  await pool.query(`ALTER TABLE channels ALTER COLUMN status SET DEFAULT 'disabled'`);
  // b) 精确类型被改（text → varchar）
  await pool.query(`ALTER TABLE media ALTER COLUMN mime TYPE varchar(100)`);
  // c) 非预期 CHECK
  await pool.query(`ALTER TABLE assets ADD CONSTRAINT assets_bad_check CHECK (title <> 'forbidden')`);
  // d) 布尔列丢了 CHECK
  const boolCheck = await pool.query(
    `SELECT c.conname FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
      WHERE c.contype='c' AND t.relname='login_attempts' AND pg_get_constraintdef(c.oid) LIKE '%ok%' LIMIT 1`,
  );
  const boolCheckName = boolCheck.rows[0]?.conname;
  if (boolCheckName) await pool.query(`ALTER TABLE login_attempts DROP CONSTRAINT ${boolCheckName}`);
  // e) 外键 ON UPDATE 被改成 CASCADE
  const fk = await pool.query(
    `SELECT c.conname FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
      WHERE c.contype='f' AND t.relname IN ('channel_models','user_key_models','point_orders') LIMIT 1`,
  );
  const fkName = fk.rows[0]?.conname;
  if (fkName) {
    const tbl = await pool.query(
      `SELECT t.relname FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid WHERE c.conname=$1`,
      [fkName],
    );
    const tableName = tbl.rows[0]?.relname;
    const def = await pool.query(`SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c WHERE c.conname=$1`, [fkName]);
    const body = String(def.rows[0]?.def ?? "")
      .replace(/^FOREIGN KEY/, "FOREIGN KEY")
      .concat(" ON UPDATE CASCADE");
    await pool.query(`ALTER TABLE ${tableName} DROP CONSTRAINT ${fkName}`);
    await pool.query(`ALTER TABLE ${tableName} ADD CONSTRAINT ${fkName} ${body}`);
  }

  console.log("\n[3] 比对器必须逐项报出");
  const dirty = await runDiff();
  check("注入差异后退出码 1", dirty.code === 1, `code=${dirty.code}`);

  const text = dirty.out;
  const expectations = [
    ["默认值不一致", /默认值不一致/.test(text)],
    ["类型不一致", /类型不一致/.test(text)],
    // 非布尔列上的 CHECK 会以「CHECK: PostgreSQL 多出 …」呈现；
    // 布尔列上多出的 CHECK 则是「意外的布尔 CHECK」
    ["非预期 CHECK", /CHECK: PostgreSQL 多出|意外的布尔 CHECK/.test(text)],
    ["布尔列缺少 CHECK", /布尔列缺少 CHECK/.test(text)],
    ["外键 ON UPDATE 不一致", /UPD:CASCADE/.test(text)],
    ["布尔 CHECK 数量不符", /有意差异数量不符/.test(text)],
  ];
  for (const [name, ok] of expectations) check(`检出：${name}`, ok);

  console.log("\n[4] 差异明细可定位到具体列");
  check("默认值问题指向 channels.status", /channels\.status: 默认值不一致/.test(text), text.split("\n").find((l) => l.includes("默认值")) ?? "");
  check("类型问题指向 media.mime", /media\.mime: 类型不一致/.test(text));
  check("CHECK 问题指向 assets", /assets: PostgreSQL 存在意外的布尔 CHECK|assets CHECK/.test(text));
} catch (error) {
  fail += 1;
  failures.push("负向对照异常");
  console.error("\n负向对照异常：", error);
} finally {
  await closePostgresPool();
  await pgEnv.stop();
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) console.log("失败项：\n  - " + failures.join("\n  - "));
process.exit(fail === 0 ? 0 : 1);
