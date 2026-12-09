#!/usr/bin/env node
/**
 * Phase 5.1A 异步 DAL 测试（不启动 HTTP）。
 *
 * 覆盖：
 * 1. 查询结果与同步接口一致
 * 2. insertReturningId
 * 3. 事务提交
 * 4. 事务回滚 + 异常传播
 * 5. 嵌套事务（与现有同步 tx 语义一致）
 * 6. 两个并发事务不互相污染
 * 7. 事务期间外部查询不会进入事务
 * 8. 异常退出后锁释放
 * 9. 连续并发访问不死锁
 * 10. 表/索引数量与既有数据不变
 * 11. 同步业务接口已移除（只有 rawDb 保留为初始化/适配器入口）
 * 12. 事务结束后残留上下文被拒绝
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "lihuo-dal-"));
process.env.LIHUO_DATA_DIR = dir;
process.env.LIHUO_DB_FILE = "dal.db";

let pass = 0;
let fail = 0;
function check(name, ok, extra = "") {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    }),
  ]);
}

const dbModule = await import("../src/db.ts");
const { closeDb, rawDb, now } = dbModule;
const dal = await import("../src/dal/index.ts");
const { queryOne, queryAll, execute, insertReturningId, transaction, inAsyncTransaction } = dal;

const INSERT = `INSERT INTO login_attempts (username, ip, ok, created_at) VALUES (?, ?, ?, ?)`;

function insertAttempt(name, ok = 1) {
  return [name, "127.0.0.1", ok, now()];
}

/**
 * 5.1D 之后业务侧没有同步接口；这里刻意用 rawDb() 直接跑同步语句，
 * 用来验证「异步 DAL 与原始同步连接看到的是同一份数据」。
 */
function rawGet(sql, ...params) {
  return rawDb().prepare(sql).get(...params);
}
function rawRun(sql, ...params) {
  return rawDb().prepare(sql).run(...params);
}

async function countOf(username) {
  const row = await queryOne(`SELECT COUNT(*) AS n FROM login_attempts WHERE username = ?`, [username]);
  return Number(row?.n ?? 0);
}

async function main() {
  rawDb();

  console.log("\n[1] 查询结果一致");
  rawRun(INSERT, ...insertAttempt("dal-sync"));
  const syncRow = rawGet(`SELECT * FROM login_attempts WHERE username = ?`, "dal-sync");
  const asyncRow = await queryOne(`SELECT * FROM login_attempts WHERE username = ?`, ["dal-sync"]);
  check("queryOne 与 rawDb 同步查询字段一致", JSON.stringify(syncRow) === JSON.stringify(asyncRow), JSON.stringify(asyncRow));
  const all = await queryAll(`SELECT * FROM login_attempts WHERE username = ? ORDER BY id`, ["dal-sync"]);
  check("queryAll 返回数组", Array.isArray(all) && all.length === 1);
  const missing = await queryOne(`SELECT * FROM login_attempts WHERE username = ?`, ["dal-not-exist"]);
  check("无结果返回 undefined", missing === undefined);

  console.log("\n[2] 插入返回主键");
  const newId = await insertReturningId(INSERT, insertAttempt("dal-id"));
  const idRow = await queryOne(`SELECT id FROM login_attempts WHERE username = ?`, ["dal-id"]);
  check("insertReturningId 返回正整数", Number.isInteger(newId) && newId > 0, String(newId));
  check("主键与查询结果一致", Number(idRow?.id) === newId, `${idRow?.id} vs ${newId}`);
  const affected = await execute(`UPDATE login_attempts SET ok = 0 WHERE username = ?`, ["dal-id"]);
  check("execute 返回受影响行数", affected.affectedRows === 1, String(affected.affectedRows));

  console.log("\n[3] 事务提交");
  await transaction(async (tx) => {
    await tx.execute(INSERT, insertAttempt("dal-commit"));
  });
  check("提交后数据可见", (await countOf("dal-commit")) === 1);

  console.log("\n[4] 事务回滚与异常传播");
  let rollbackError = null;
  try {
    await transaction(async (tx) => {
      await tx.execute(INSERT, insertAttempt("dal-rollback"));
      const inside = await tx.queryOne(`SELECT COUNT(*) AS n FROM login_attempts WHERE username = ?`, ["dal-rollback"]);
      check("事务内可见未提交写入", Number(inside?.n) === 1, String(inside?.n));
      throw new Error("boom-rollback");
    });
  } catch (error) {
    rollbackError = error;
  }
  check("异常原样传播", rollbackError?.message === "boom-rollback", rollbackError?.message ?? "无异常");
  check("回滚后数据不存在", (await countOf("dal-rollback")) === 0);

  console.log("\n[5] 嵌套事务与同步语义一致");
  // 5a 内层抛错被外层捕获：外层继续提交，内层写入保留（与同步 tx 的“扁平复用”一致）
  await transaction(async (tx) => {
    await tx.execute(INSERT, insertAttempt("async-nested-outer"));
    try {
      await tx.transaction(async (inner) => {
        await inner.execute(INSERT, insertAttempt("async-nested-inner"));
        throw new Error("inner-boom");
      });
    } catch {
      // 外层自行吞掉
    }
  });
  check("内层错误被捕获时外层可提交", (await countOf("async-nested-outer")) === 1);
  check("内层写入随外层一起提交", (await countOf("async-nested-inner")) === 1);

  // 5b 内层错误未捕获：整体回滚
  let nestedError = null;
  try {
    await transaction(async (tx) => {
      await tx.execute(INSERT, insertAttempt("async-nested-rb-outer"));
      await tx.transaction(async (inner) => {
        await inner.execute(INSERT, insertAttempt("async-nested-rb-inner"));
        throw new Error("inner-uncaught");
      });
    });
  } catch (error) {
    nestedError = error;
  }
  check("未捕获的内层错误向外传播", nestedError?.message === "inner-uncaught");
  check("整体回滚（外层）", (await countOf("async-nested-rb-outer")) === 0);
  check("整体回滚（内层）", (await countOf("async-nested-rb-inner")) === 0);

  // 异步嵌套：内层错误被捕获时，外层写入同样保留
  await transaction(async (tx) => {
    await tx.execute(INSERT, insertAttempt("async-nested-keep-outer"));
    try {
      await tx.transaction(async (inner) => {
        await inner.execute(INSERT, insertAttempt("async-nested-keep-inner"));
        throw new Error("inner-boom-2");
      });
    } catch {
      /* 忽略 */
    }
  });
  check(
    "内层错误被捕获后内层写入保留（扁平复用语义）",
    (await countOf("async-nested-keep-outer")) === 1 && (await countOf("async-nested-keep-inner")) === 1,
  );

  console.log("\n[6] 并发事务不互相污染");
  const events = [];
  const t1 = transaction(async (tx) => {
    events.push("t1:start");
    await tx.execute(INSERT, insertAttempt("dal-conc-1"));
    events.push("t1:insert");
    await sleep(80);
    events.push("t1:end");
  });
  const t2 = transaction(async (tx) => {
    events.push("t2:start");
    await tx.execute(INSERT, insertAttempt("dal-conc-2"));
    events.push("t2:end");
  });
  await Promise.all([t1, t2]);
  check("第二个事务在第一个结束后才开始", events.indexOf("t2:start") > events.indexOf("t1:end"), events.join(","));
  check("两个事务写入都存在", (await countOf("dal-conc-1")) === 1 && (await countOf("dal-conc-2")) === 1);

  console.log("\n[7] 事务期间外部查询不进入事务");
  let signalStarted;
  const started = new Promise((resolve) => {
    signalStarted = resolve;
  });
  const txPromise = transaction(async (tx) => {
    await tx.execute(INSERT, insertAttempt("dal-isolation"));
    signalStarted();
    await sleep(120);
    throw new Error("rollback-isolation");
  }).catch(() => undefined);
  await started;
  const externalCount = await queryOne(`SELECT COUNT(*) AS n FROM login_attempts WHERE username = ?`, ["dal-isolation"]);
  await txPromise;
  check("外部查询看不到未提交数据", Number(externalCount?.n) === 0, String(externalCount?.n));

  console.log("\n[8] 异常退出后锁释放");
  const startedAt = Date.now();
  const quick = await withTimeout(queryOne(`SELECT COUNT(*) AS n FROM login_attempts`), 1000, "锁释放");
  check("查询可立即执行", Number(quick?.n) >= 0);
  check("耗时低于 1s", Date.now() - startedAt < 1000, `${Date.now() - startedAt}ms`);
  check("rawDb 同步查询可用", Boolean(rawGet(`SELECT 1 AS x`)));

  console.log("\n[9] 连续并发访问不死锁");
  const jobs = [];
  for (let i = 0; i < 20; i += 1) jobs.push(queryAll(`SELECT COUNT(*) AS n FROM login_attempts`));
  for (let i = 0; i < 10; i += 1) {
    jobs.push(transaction(async (tx) => tx.execute(INSERT, insertAttempt(`dal-burst-${i}`))));
  }
  for (let i = 0; i < 20; i += 1) jobs.push(execute(`UPDATE login_attempts SET ok = ok WHERE id = ?`, [1]));
  const results = await withTimeout(Promise.all(jobs), 5000, "并发访问");
  check("50 个并发操作全部完成", results.length === 50);
  check("并发事务写入生效", (await countOf("dal-burst-9")) === 1);

  console.log("\n[10] Schema 与既有数据不变");
  const tables = await queryOne(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`);
  const indexes = await queryOne(
    `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'`,
  );
  // Movra Agent 的 0014 迁移增加两张表和一个项目查询索引。
  const agentObjects = await queryAll("SELECT name FROM sqlite_master WHERE name IN ('movra_agent_threads','movra_agent_settings','idx_movra_agent_threads_project')");
  check("Movra Agent 会话、设置和项目索引齐全", agentObjects.length === 3);
  check("业务表数量为 63", Number(tables?.n) === 63, String(tables?.n));
  check("业务索引数量为 63", Number(indexes?.n) === 63, String(indexes?.n));
  check("测试前写入的同步数据仍在", (await countOf("dal-sync")) === 1);

  console.log("\n[11] 同步业务接口已移除");
  for (const name of ["getOne", "getAll", "run", "tx", "db"]) {
    check(`db.ts 不再导出 ${name}`, dbModule[name] === undefined, typeof dbModule[name]);
  }
  check("db.ts 保留 rawDb 作为唯一同步入口", typeof dbModule.rawDb === "function");
  check("dal 不再导出冲突保护错误", dal.AsyncTxConflictError === undefined);
  await transaction(async (tx) => {
    await tx.execute(INSERT, insertAttempt("dal-guard"));
    const stillWorks = await tx.queryOne(`SELECT COUNT(*) AS n FROM login_attempts WHERE username = ?`, ["dal-guard"]);
    check("事务内异步接口仍可用", Number(stillWorks?.n) === 1);
    check("inAsyncTransaction 为 true", inAsyncTransaction() === true);
  });
  check("事务结束后 inAsyncTransaction 为 false", inAsyncTransaction() === false);
  check("事务结束后 rawDb 同步查询可用", Boolean(rawGet(`SELECT 1 AS x`)));

  console.log("\n[12] 事务结束后残留上下文被拒绝");
  let detachedError = null;
  let detached;
  await transaction(async (tx) => {
    detached = (async () => {
      await sleep(30);
      return tx.queryOne(`SELECT 1 AS x`);
    })().catch((error) => {
      detachedError = error;
    });
  });
  await detached;
  check("残留上下文抛 async_tx_finished", detachedError?.code === "async_tx_finished", String(detachedError?.code));

  closeDb();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 句柄延迟释放
  }
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("DAL 测试异常：", error);
  process.exit(1);
});
