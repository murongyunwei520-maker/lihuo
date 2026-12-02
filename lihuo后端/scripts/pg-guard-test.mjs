#!/usr/bin/env node
/**
 * 测试数据库安全护栏测试。
 *
 * 分两层：
 *  [1] 纯函数：各种「看起来像生产」的目标必须被拒绝（不连库，可覆盖全部分支）
 *  [2] 真实实例：连到托管 PG 上，验证护栏读的是 current_database() 而不是配置，
 *      并真的建一个叫 lihuo_production 的库来证明它会被拦下
 *
 * 用法：node --experimental-strip-types scripts/pg-guard-test.mjs
 */

import { PostgresTestEnv } from "./pg-test-env.mjs";
import { assertSafeTarget, evaluateTarget, UnsafeTestDatabaseError } from "./pg-test-guard.mjs";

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

/** 期望拒绝，且错误信息包含关键词 */
function expectRefuse(name, target, options, keyword) {
  const verdict = evaluateTarget(target, options);
  const joined = verdict.failures.join(" | ");
  check(name, verdict.ok === false && (!keyword || joined.includes(keyword)), verdict.ok ? "未拒绝" : joined.slice(0, 120));
}

/** 期望放行 */
function expectAllow(name, target, options) {
  const verdict = evaluateTarget(target, options);
  check(name, verdict.ok === true, verdict.failures.join(" | ").slice(0, 140));
}

function expectThrow(name, target, options, keyword) {
  try {
    assertSafeTarget(target, options);
    check(name, false, "未抛错");
  } catch (error) {
    const ok = error instanceof UnsafeTestDatabaseError && String(error.message).includes(keyword);
    check(name, ok, `${error.name}: ${String(error.message).slice(0, 120)}`);
  }
}

console.log("\n[1] 纯函数：库名判定");
const managed = { managed: true, externalAck: false, allowRemote: false, allowDestructive: false, allowed: [] };
expectRefuse("默认库 lihuo 被拒绝（不像测试库）", { database: "lihuo", host: "127.0.0.1" }, managed, "不像测试库");
expectRefuse("库名含 production 被拒绝", { database: "lihuo_production", host: "127.0.0.1" }, managed, "禁止");
expectRefuse("库名含 prod 被拒绝", { database: "lihuo_prod", host: "127.0.0.1" }, managed, "禁止");
expectRefuse("库名含 live 被拒绝", { database: "lihuo_live_test", host: "127.0.0.1" }, managed, "禁止");
expectRefuse("postgres 维护库被拒绝", { database: "postgres", host: "127.0.0.1" }, managed, "维护库");
expectRefuse("template1 被拒绝", { database: "template1", host: "127.0.0.1" }, managed, "模板");
expectRefuse("空库名被拒绝", { database: "", host: "127.0.0.1" }, managed, "无法确定");

expectAllow("lihuo_test + 托管实例放行", { database: "lihuo_test", host: "127.0.0.1" }, managed);
expectAllow("test_lihuo 放行", { database: "test_lihuo", host: "127.0.0.1" }, managed);
expectAllow("lihuo_test_a 放行", { database: "lihuo_test_a", host: "127.0.0.1" }, managed);
expectAllow("白名单库放行", { database: "scratch_ci", host: "127.0.0.1" }, { ...managed, allowed: ["scratch_ci"] });

console.log("\n[2] 纯函数：来源与主机授权");
expectRefuse(
  "外部实例未经确认被拒绝",
  { database: "lihuo_test", host: "127.0.0.1" },
  { managed: false, externalAck: false },
  "TEST_PG_EXTERNAL_ACK",
);
expectAllow(
  "外部实例显式确认后放行",
  { database: "lihuo_test", host: "127.0.0.1" },
  { managed: false, externalAck: true },
);
expectRefuse(
  "远程主机未授权被拒绝",
  { database: "lihuo_test", host: "10.0.0.7" },
  { ...managed, externalAck: true },
  "TEST_PG_ALLOW_REMOTE",
);
expectAllow(
  "远程主机 + 显式允许放行",
  { database: "lihuo_test", host: "10.0.0.7" },
  { ...managed, externalAck: true, allowRemote: true },
);
expectRefuse(
  "外部库破坏性操作未授权被拒绝",
  { database: "lihuo_test", host: "127.0.0.1" },
  { managed: false, externalAck: true, destructive: true },
  "TEST_PG_ALLOW_DESTRUCTIVE",
);
expectAllow(
  "外部库破坏性操作 + 显式允许放行",
  { database: "lihuo_test", host: "127.0.0.1" },
  { managed: false, externalAck: true, allowDestructive: true, destructive: true },
);
expectAllow("托管实例破坏性操作直接放行", { database: "lihuo_test", host: "127.0.0.1" }, { ...managed, destructive: true });

console.log("\n[3] 断言抛错类型");
expectThrow("拒绝时抛 UnsafeTestDatabaseError", { database: "lihuo", host: "127.0.0.1" }, managed, "拒绝");

console.log("\n[4] 真实实例：护栏读的是服务端回答");
const pgEnv = new PostgresTestEnv();
let admin = null;
let probeDb = null;
try {
  await pgEnv.start();
  Object.assign(process.env, pgEnv.env);

  const pg = await import("pg");
  const { assertSafeTestDatabase } = await import("./pg-test-guard.mjs");

  const client = new pg.default.Client({
    host: pgEnv.host,
    port: pgEnv.port,
    user: pgEnv.user,
    password: pgEnv.password,
    database: pgEnv.database,
  });
  await client.connect();
  try {
    const target = await assertSafeTestDatabase(client, { destructive: true, context: "guard-test" });
    check("托管测试库通过护栏", target.database === pgEnv.database, `${target.database}@${target.host}`);
    check("服务端回报回环地址", ["127.0.0.1", "::1", "local"].includes(target.host), target.host);
  } finally {
    await client.end();
  }

  // 故意建一个「像生产」的库，验证即使 PGDATABASE 写的是它，护栏也会拦
  admin = new pg.default.Client({
    host: pgEnv.host,
    port: pgEnv.port,
    user: pgEnv.user,
    password: pgEnv.password,
    database: "postgres",
  });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS lihuo_production`);
  await admin.query(`CREATE DATABASE lihuo_production TEMPLATE template0`);

  probeDb = new pg.default.Client({
    host: pgEnv.host,
    port: pgEnv.port,
    user: pgEnv.user,
    password: pgEnv.password,
    database: "lihuo_production",
  });
  await probeDb.connect();
  let refused = null;
  try {
    await assertSafeTestDatabase(probeDb, { destructive: true, context: "guard-test-prod" });
  } catch (error) {
    refused = error;
  }
  check(
    "连到 lihuo_production 时护栏拒绝执行",
    refused instanceof UnsafeTestDatabaseError && /禁止/.test(String(refused.message)),
    String(refused?.message).split("\n")[0],
  );
  await probeDb.end();
  probeDb = null;

  // 仍然连在 lihuo_production 上，但把托管标记清掉：必须要求外部确认
  const probeDb2 = new pg.default.Client({
    host: pgEnv.host,
    port: pgEnv.port,
    user: pgEnv.user,
    password: pgEnv.password,
    database: "lihuo_test",
  });
  await probeDb2.connect();
  const saved = process.env.TEST_PG_MANAGED_INSTANCE;
  process.env.TEST_PG_MANAGED_INSTANCE = "0";
  let ackRefused = null;
  try {
    await assertSafeTestDatabase(probeDb2, { destructive: true });
  } catch (error) {
    ackRefused = error;
  } finally {
    process.env.TEST_PG_MANAGED_INSTANCE = saved;
  }
  check(
    "清掉托管标记后要求显式确认",
    ackRefused instanceof UnsafeTestDatabaseError && /TEST_PG_EXTERNAL_ACK/.test(String(ackRefused.message)),
    String(ackRefused?.message).split("\n")[1] ?? String(ackRefused?.message),
  );

  // 同一条连接，恢复标记后必须能通过（证明拒绝是基于可恢复的授权状态）
  const allowed = await assertSafeTestDatabase(probeDb2, { destructive: true });
  check("恢复托管标记后重新放行", allowed.database === "lihuo_test", allowed.database);
  await probeDb2.end();
} catch (error) {
  fail += 1;
  failures.push("真实实例测试异常");
  console.error("\n护栏真实实例测试异常：", error);
} finally {
  try {
    if (probeDb) await probeDb.end();
    if (admin) {
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'lihuo_production'`);
      await admin.query(`DROP DATABASE IF EXISTS lihuo_production`);
      await admin.end();
    }
  } catch {
    /* 清理失败不影响结论 */
  }
  await pgEnv.stop();
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) console.log("失败项：\n  - " + failures.join("\n  - "));
process.exit(fail === 0 ? 0 : 1);
