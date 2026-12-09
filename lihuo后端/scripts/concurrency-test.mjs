#!/usr/bin/env node
/**
 * Phase 5.3E：并发与一致性测试。
 *
 * 运行方式：
 *   node --experimental-strip-types --experimental-sqlite scripts/concurrency-test.mjs
 *   各自驱动由父进程拉起：
 *     --driver sqlite      单进程、真实文件库
 *     --driver postgres    内置真实 PostgreSQL（PGPOOL_MAX=8，真并发连接）
 *
 * 设计原则：
 * - 不 mock 数据库；PostgreSQL 侧每个并发事务各自持有独立连接；
 * - 每个场景都有明确数值预期（不是「不报错就算过」）；
 * - 场景结束后核对余额、积分、流水、预扣、任务状态是否互相自洽。
 */

import { hostname } from "node:os";
import { randomUUID } from "node:crypto";

const RUN_IDX = process.argv.indexOf("--driver");
const DRIVER = RUN_IDX > 0 ? process.argv[RUN_IDX + 1] : "sqlite";

/* ------------------------------ 测试框架 ------------------------------ */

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ 环境准备 ------------------------------ */

let pgEnv = null;
if (DRIVER === "postgres") {
  const { PostgresTestEnv } = await import("./pg-test-env.mjs");
  pgEnv = new PostgresTestEnv();
  await pgEnv.start();
  Object.assign(process.env, pgEnv.env);
  process.env.PGPOOL_MAX = "8";
} else {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.LIHUO_DB_DRIVER = "sqlite";
  process.env.LIHUO_DATA_DIR = mkdtempSync(join(tmpdir(), "lihuo-conc-"));
  process.env.LIHUO_DB_FILE = "concurrency.db";
}
process.env.LIHUO_DAILY_COST_CAP_CENTS = "0";
process.env.LIHUO_BYOK_QUOTA_DRIVER = "memory";
process.env.LIHUO_BYOK_QUOTA_ENFORCE = "true";

const { now } = await import("../src/db.ts");
if (DRIVER === "postgres") {
  // 并发测试只跑在真实迁移后的结构上（不 mock、不复用别人的库）
  const { migrateUp } = await import("../src/dal/migration-runner.ts");
  await migrateUp();
}
const dal = await import("../src/dal/index.ts");
const { queryOne, queryAll, execute, insertReturningId, transaction, poolStats } = dal;
const billing = await import("../src/modules/billing.ts");
const pointsMod = await import("../src/modules/points.ts");
const shop = await import("../src/modules/point-shop.ts");
const tasksMod = await import("../src/modules/tasks.ts");
const workerLease = await import("../src/core/worker-lease.ts");
const reconcile = await import("../src/modules/billing-reconcile.ts");
const quotaPlans = await import("../src/core/byok/quota/plans.ts");
const quotaService = await import("../src/core/byok/quota/service.ts");

let userSeq = 0;
async function newUser(balanceCents, pointBalance = 0) {
  const ts = now();
  userSeq += 1;
  return insertReturningId(
    `INSERT INTO users (username, password_hash, role, status, quota_cents, points, created_at, updated_at)
     VALUES (?, 'x', 'user', 'active', ?, ?, ?, ?)`,
    [`conc_${DRIVER}_${userSeq}_${randomUUID().slice(0, 6)}`, balanceCents, pointBalance, ts, ts],
  );
}

async function balanceOf(userId) {
  return Number((await queryOne(`SELECT quota_cents FROM users WHERE id = ?`, [userId]))?.quota_cents ?? 0);
}

async function pointsOf(userId) {
  return Number((await queryOne(`SELECT points FROM users WHERE id = ?`, [userId]))?.points ?? 0);
}

async function usageCount(userId, status) {
  const row = status
    ? await queryOne(`SELECT COUNT(*) AS n FROM usage_records WHERE user_id = ? AND status = ?`, [userId, status])
    : await queryOne(`SELECT COUNT(*) AS n FROM usage_records WHERE user_id = ?`, [userId]);
  return Number(row?.n ?? 0);
}

/** 并发执行并统计成功/失败 */
async function race(tasks) {
  const results = await Promise.allSettled(tasks.map((fn) => fn()));
  const ok = results.filter((r) => r.status === "fulfilled");
  const bad = results.filter((r) => r.status === "rejected");
  return {
    ok,
    bad,
    okCount: ok.length,
    badCount: bad.length,
    values: ok.map((r) => r.value),
    errors: bad.map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason))),
  };
}

/* ------------------------------ 账务并发 ------------------------------ */

async function balanceScenarios() {
  console.log("\n[B1] 并发预扣：余额只够一半");
  {
    const userId = await newUser(1000);
    const r = await race(
      Array.from({ length: 20 }, () => () => billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" })),
    );
    check("恰好 10 次预扣成功", r.okCount === 10, `成功 ${r.okCount}`);
    check("其余 10 次余额不足", r.badCount === 10 && r.errors.every((m) => /余额不足/.test(m)), r.errors[0]);
    check("最终余额为 0", (await balanceOf(userId)) === 0, String(await balanceOf(userId)));
    check("预扣流水 10 条", (await usageCount(userId, "reserved")) === 10, String(await usageCount(userId, "reserved")));
  }

  console.log("\n[B2] 并发入账：不得丢更新");
  {
    const userId = await newUser(0);
    const r = await race(Array.from({ length: 20 }, () => () => billing.credit({ userId, amountCents: 100, kind: "grant", reason: "并发入账" })));
    check("20 次入账全部成功", r.okCount === 20, `成功 ${r.okCount}`);
    check("余额精确 +2000", (await balanceOf(userId)) === 2000, String(await balanceOf(userId)));
    const ledger = await queryAll(
      `SELECT amount_cents, balance_after FROM credit_transactions WHERE user_id = ? ORDER BY balance_after`,
      [userId],
    );
    check("流水 20 条", ledger.length === 20, String(ledger.length));
    const balances = ledger.map((row) => Number(row.balance_after));
    check("balance_after 覆盖 100..2000（无重复/丢号）", JSON.stringify(balances) === JSON.stringify(Array.from({ length: 20 }, (_, i) => (i + 1) * 100)), JSON.stringify(balances.slice(0, 5)));
  }

  console.log("\n[B3] 并发积分发放");
  {
    const userId = await newUser(0, 0);
    const r = await race(Array.from({ length: 20 }, () => () => pointsMod.awardPoints({ userId, amount: 10, kind: "reward", reason: "并发" })));
    check("20 次发放成功", r.okCount === 20, String(r.okCount));
    check("积分精确为 200", (await pointsOf(userId)) === 200, String(await pointsOf(userId)));
  }

  console.log("\n[B4] 并发积分扣减：不得扣成负数");
  {
    const userId = await newUser(0, 100);
    const r = await race(Array.from({ length: 20 }, () => () => pointsMod.awardPoints({ userId, amount: -30, kind: "redeem", reason: "并发扣减" })));
    check("恰好 3 次扣减成功", r.okCount === 3, String(r.okCount));
    check("其余 17 次积分不足", r.badCount === 17 && r.errors.every((m) => /积分不能为负/.test(m)), r.errors[0]);
    check("最终积分 10（不为负）", (await pointsOf(userId)) === 10, String(await pointsOf(userId)));
    const rows = await queryAll(`SELECT balance_after FROM point_transactions WHERE user_id = ?`, [userId]);
    check("流水 balance_after 均非负", rows.every((row) => Number(row.balance_after) >= 0));
  }

  console.log("\n[B5] 同一预扣并发结算");
  {
    const userId = await newUser(1000);
    const { recordId } = await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" });
    const r = await race(Array.from({ length: 5 }, () => () => billing.settle(recordId, { costCents: 60 })));
    check("5 次结算调用都返回", r.okCount === 5, String(r.okCount));
    const row = await queryOne(`SELECT status, cost_cents FROM usage_records WHERE id = ?`, [recordId]);
    check("状态为 settled", row?.status === "settled", String(row?.status));
    check("费用只记一次（60）", Number(row?.cost_cents) === 60, String(row?.cost_cents));
    check("余额 = 1000 - 60（差额只退一次）", (await balanceOf(userId)) === 940, String(await balanceOf(userId)));
  }

  console.log("\n[B6] 同一预扣并发退款");
  {
    const userId = await newUser(1000);
    const { recordId } = await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" });
    const r = await race(Array.from({ length: 5 }, () => () => billing.refund(recordId, "并发退款")));
    const refundedTotal = r.values.reduce((sum, v) => sum + Number(v), 0);
    check("只有一次真正退款", refundedTotal === 100, `累计退回 ${refundedTotal}`);
    check("余额回到 1000", (await balanceOf(userId)) === 1000, String(await balanceOf(userId)));
    check("状态为 refunded", (await queryOne(`SELECT status FROM usage_records WHERE id = ?`, [recordId]))?.status === "refunded");
  }

  console.log("\n[B7] 结算与退款并发竞争");
  {
    const userId = await newUser(1000);
    const records = [];
    for (let i = 0; i < 10; i += 1) {
      records.push((await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" })).recordId);
    }
    check("预扣后余额为 0", (await balanceOf(userId)) === 0, String(await balanceOf(userId)));

    await race(
      records.map((recordId) => () => billing.settle(recordId, { costCents: 80 })),
    );
    // 与退款并发：每条记录只能有一个结果
    await Promise.allSettled(
      records.flatMap((recordId) => [
        billing.settle(recordId, { costCents: 80 }),
        billing.refund(recordId, "race"),
      ]),
    );

    const rows = await queryAll(
      `SELECT status, cost_cents FROM usage_records WHERE user_id = ?`,
      [userId],
    );
    const settled = rows.filter((row) => row.status === "settled").length;
    const refunded = rows.filter((row) => row.status === "refunded").length;
    check("每条记录都只有确定结果", settled + refunded === 10, JSON.stringify({ settled, refunded }));
    check("不存在仍在 reserved 的记录", rows.every((row) => row.status !== "reserved"));

    const expected = settled * 20 + refunded * 100;
    check("余额与状态分布吻合", (await balanceOf(userId)) === expected, `余额 ${await balanceOf(userId)} / 期望 ${expected}`);
  }
}

/* ------------------------------ 订单并发 ------------------------------ */

async function orderScenarios() {
  console.log("\n[B8] 并发支付同一订单");
  const ts = now();
  const pkgId = `pkg_${randomUUID().slice(0, 8)}`;
  await execute(
    `INSERT INTO point_packages (id, name, subtitle, price_cents, points, bonus_points, badge, highlights, recommended, enabled, sort_order, created_at, updated_at)
     VALUES (?, '并发套餐', '', 100, 100, 0, NULL, '[]', 0, 1, 0, ?, ?)`,
    [pkgId, ts, ts],
  );
  const buyer = await newUser(0, 0);
  const orderId = `ord_${randomUUID().slice(0, 8)}`;
  await execute(
    `INSERT INTO point_orders (id, user_id, package_id, package_name, price_cents, points, currency, status, payment_method, created_at, updated_at)
     VALUES (?, ?, ?, '并发套餐', 100, 100, 'CNY', 'pending', NULL, ?, ?)`,
    [orderId, buyer, pkgId, ts, ts],
  );
  const order = (await queryOne(`SELECT * FROM point_orders WHERE id = ?`, [orderId]));

  const pay = await race(Array.from({ length: 5 }, () => () => shop.settleOrder(order, { method: "mock" })));
  check("5 次支付请求都成功返回（幂等）", pay.okCount === 5, `${pay.okCount} 成功 / ${pay.errors[0] ?? ""}`);
  const paid = await queryOne(`SELECT status, transaction_id FROM point_orders WHERE id = ?`, [orderId]);
  check("订单状态为 paid", paid?.status === "paid", String(paid?.status));
  const awards = await queryAll(`SELECT id, amount FROM point_transactions WHERE ref_id = ?`, [`order:${orderId}:points`]);
  check("积分只入账一次", awards.length === 1 && Number(awards[0].amount) === 100, JSON.stringify(awards));
  check("买家积分为 100", (await pointsOf(buyer)) === 100, String(await pointsOf(buyer)));

  console.log("\n[B9] 并发退款同一订单");
  const refund = await race(Array.from({ length: 4 }, () => () => shop.refundPointOrder(orderId, { reason: "并发退款", operatorId: null })));
  check("只有一次退款成功", refund.okCount === 1, `${refund.okCount} 成功`);
  check("其余返回不可退款", refund.badCount === 3 && refund.errors.every((m) => /不可退款|只有已支付/.test(m)), refund.errors[0]);
  const revokes = await queryAll(`SELECT id, amount FROM point_transactions WHERE ref_id = ?`, [`refund:${orderId}:points`]);
  check("积分只扣回一次", revokes.length === 1 && Number(revokes[0].amount) === -100, JSON.stringify(revokes));
  check("买家积分回到 0", (await pointsOf(buyer)) === 0, String(await pointsOf(buyer)));
}

/* ------------------------------ 任务认领与 fencing ------------------------------ */

async function createTask(userId, options = {}) {
  const id = `t_${randomUUID().slice(0, 10)}`;
  const ts = now();
  await execute(
    `INSERT INTO tasks (id, user_id, type, model, status, provider_task_id, request, attempts, lease_until, lease_owner, lease_token, lease_heartbeat_at, usage_record_id, created_at, started_at)
     VALUES (?, ?, 'video', 'demo-video', ?, 'up_1', '{}', 0, ?, NULL, 0, ?, ?, ?, ?)`,
    [id, userId, options.status ?? "running", options.leaseUntil ?? 1, options.heartbeatAt ?? null, options.usageRecordId ?? null, ts, ts],
  );
  return id;
}

async function taskScenarios() {
  console.log("\n[T1] 4 个 Worker 并发认领同一批任务");
  {
    const userId = await newUser(100000);
    const ids = [];
    for (let i = 0; i < 8; i += 1) ids.push(await createTask(userId));
    const owners = ["w1", "w2", "w3", "w4"];
    // 每个 Worker 单次最多拿 2 个：既验证总量，也验证「不会有人抢走全部」
    const claims = await Promise.all(owners.map((owner) => tasksMod.claimTasks(owner, 2)));
    const all = claims.flat();
    const claimedIds = all.map((task) => task.id);
    check("8 个任务全部被认领", claimedIds.length === 8, String(claimedIds.length));
    check("没有任务被认领两次", new Set(claimedIds).size === claimedIds.length, JSON.stringify(claimedIds));
    check("每个任务 token 均为 1", all.every((task) => task.lease_token === 1), JSON.stringify(all.map((t) => t.lease_token)));
    const ownerSet = new Set(all.map((task) => task.lease_owner));
    check("认领分散到多个 Worker", ownerSet.size >= 2, [...ownerSet].join(","));
  }

  console.log("\n[T2] 租约过期后接管 + 旧 Worker 写入被 fencing 拒绝");
  {
    const userId = await newUser(1000);
    const record = await billing.reserve({ userId, cents: 100, model: "demo-video", endpoint: "video" });
    const taskId = await createTask(userId, { leaseUntil: 1, usageRecordId: record.recordId });

    const [first] = await tasksMod.claimTasks("worker-A", 5);
    check("A 成功认领", first?.id === taskId && first.lease_token === 1, JSON.stringify(first && { id: first.id, token: first.lease_token }));

    // 模拟 A 崩溃：租约过期
    await execute(`UPDATE tasks SET lease_until = 1, lease_heartbeat_at = 1 WHERE id = ?`, [taskId]);
    const [second] = await tasksMod.claimTasks("worker-B", 5);
    check("B 接管同一任务", second?.id === taskId && second.lease_token === 2, JSON.stringify(second && { owner: second.lease_owner, token: second.lease_token }));

    const staleWrite = await tasksMod.markTaskSucceeded(first, JSON.stringify({ mediaKey: "stale" }));
    check("A 的迟到提交被拒绝", staleWrite === false);

    const freshWrite = await tasksMod.markTaskSucceeded(second, JSON.stringify({ mediaKey: "fresh" }));
    check("B 的提交成功", freshWrite === true);

    const row = await queryOne(`SELECT status, result FROM tasks WHERE id = ?`, [taskId]);
    check("任务结果为 B 写入的内容", row?.status === "succeeded" && String(row?.result).includes("fresh"), JSON.stringify(row));
    check("并发预扣未被 A 误退", (await balanceOf(userId)) === 900, String(await balanceOf(userId)));
  }

  console.log("\n[T3] 同一租约并发提交，只有一次成功");
  {
    const userId = await newUser(0);
    await createTask(userId);
    const [claim] = await tasksMod.claimTasks("worker-C", 5);
    const results = await Promise.all([
      tasksMod.markTaskSucceeded(claim, JSON.stringify({ mediaKey: "c1" })),
      tasksMod.markTaskSucceeded(claim, JSON.stringify({ mediaKey: "c2" })),
      tasksMod.markTaskSucceeded(claim, JSON.stringify({ mediaKey: "c3" })),
    ]);
    check("恰好一次提交成功", results.filter(Boolean).length === 1, JSON.stringify(results));
  }

  console.log("\n[T4] 过期 Worker 不能把他人任务置失败/退款");
  {
    const userId = await newUser(1000);
    const record = await billing.reserve({ userId, cents: 100, model: "demo-video", endpoint: "video" });
    const taskId = await createTask(userId, { leaseUntil: 1, usageRecordId: record.recordId });
    const [a] = await tasksMod.claimTasks("worker-D", 5);
    await execute(`UPDATE tasks SET lease_until = 1, lease_heartbeat_at = 1 WHERE id = ?`, [taskId]);
    const [b] = await tasksMod.claimTasks("worker-E", 5);

    await tasksMod.failTask(a, "stale_failure");
    const row = await queryOne(`SELECT status, error_code FROM tasks WHERE id = ?`, [taskId]);
    check("A 无法把任务置失败", row?.status === "running", JSON.stringify(row));
    check("A 也没有触发退款", (await balanceOf(userId)) === 900, String(await balanceOf(userId)));

    await tasksMod.failTask(b, "owner_failed");
    const after = await queryOne(`SELECT status, error_code FROM tasks WHERE id = ?`, [taskId]);
    check("B 可以正常置失败", after?.status === "failed" && after.error_code === "owner_failed", JSON.stringify(after));
    check("失败后预扣被退回", (await balanceOf(userId)) === 1000, String(await balanceOf(userId)));
  }
}

/* ------------------------------ 任务准入占位 ------------------------------ */

async function admissionScenarios() {
  console.log("\n[A1] 2N 并发占名额（数据库层，N=3）");
  {
    const userId = await newUser(100000);
    const LIMIT = 3;
    const r = await race(
      Array.from({ length: LIMIT * 2 }, () => () =>
        tasksMod.admitTaskSlot({
          userId,
          projectId: null,
          nodeId: null,
          modelId: "demo-video",
          requestJson: "{}",
          usageRecordId: 0,
        }),
      ),
    );
    check("恰好 N 个占位成功", r.okCount === LIMIT, String(r.okCount));
    check("其余 N 个被 429 拒绝", r.badCount === LIMIT && r.errors.every((m) => /同时进行的任务不能超过|too_many_concurrent/.test(m)), r.errors[0]);
    check("活跃计数等于上限", (await tasksMod.activeTaskCount(userId)) === LIMIT, String(await tasksMod.activeTaskCount(userId)));

    // 确认一个占位 → running，名额仍被占用
    const first = r.values[0];
    const confirmed = await tasksMod.confirmTaskCreated(first, userId, {
      providerTaskId: "up_confirmed",
      requestId: null,
      channelId: null,
      providerModel: null,
    });
    check("creating → running 成功", confirmed === true);
    check("running 仍占用名额", (await tasksMod.activeTaskCount(userId)) === LIMIT, String(await tasksMod.activeTaskCount(userId)));

    // 放弃一个占位 → failed，名额释放
    const second = r.values[1];
    await tasksMod.abortTaskAdmission(second, userId, "test_abort");
    check("放弃占位后名额 -1", (await tasksMod.activeTaskCount(userId)) === LIMIT - 1, String(await tasksMod.activeTaskCount(userId)));
    const aborted = await queryOne(`SELECT status, error_code FROM tasks WHERE id = ?`, [second]);
    check("放弃的占位是 failed 终态", aborted?.status === "failed" && aborted?.error_code === "test_abort", JSON.stringify(aborted));

    // 失败的任务不占用名额，可以再占一个
    const again = await tasksMod.admitTaskSlot({ userId, projectId: null, nodeId: null, modelId: "demo-video", requestJson: "{}", usageRecordId: 0 });
    check("释放后可以重新占满", Boolean(again) && (await tasksMod.activeTaskCount(userId)) === LIMIT, String(await tasksMod.activeTaskCount(userId)));
  }

  console.log("\n[A2] 崩溃遗留的 creating 占位：转人工核对（不自动退款）");
  {
    const userId = await newUser(1000);
    const rec = await billing.reserve({ userId, cents: 100, model: "demo-video", endpoint: "video" });
    const taskId = await createTask(userId, { status: "creating", usageRecordId: rec.recordId });
    // 未超宽限期：不能动
    await tasksMod.reapAbandonedAdmissions();
    check("宽限期内不回收", (await queryOne(`SELECT status FROM tasks WHERE id = ?`, [taskId]))?.status === "creating");
    check("宽限期内不退款", (await balanceOf(userId)) === 900, String(await balanceOf(userId)));

    // 超过宽限期：没有声明幂等能力的渠道 → 无法核对上游，只能转人工
    await execute(`UPDATE tasks SET created_at = ? WHERE id = ?`, [now() - 3600, taskId]);
    const report = await tasksMod.reapAbandonedAdmissions();
    const row = await queryOne(`SELECT status, error_code FROM tasks WHERE id = ?`, [taskId]);
    check(
      "超时占位被置为失败并标注未确认",
      row?.status === "failed" && String(row?.error_code).startsWith("create_unknown:"),
      JSON.stringify(row),
    );
    check("计入人工核对", report.reviewed === 1, JSON.stringify(report));
    check("预扣未被自动退回", (await balanceOf(userId)) === 900, String(await balanceOf(userId)));
    const usage = await queryOne(`SELECT status, review_reason FROM usage_records WHERE id = ?`, [rec.recordId]);
    check("预扣转入 review", usage?.status === "review" && /create_unconfirmed/.test(String(usage?.review_reason)), JSON.stringify(usage));
    check("名额已释放", (await tasksMod.activeTaskCount(userId)) === 0, String(await tasksMod.activeTaskCount(userId)));
    const comp = await queryOne(
      `SELECT status, kind, usage_record_id FROM task_compensations WHERE task_id = ?`,
      [taskId],
    );
    check(
      "留下补偿记录并进入人工队列",
      comp?.kind === "create_unknown" && comp?.status === "needs_attention" && Number(comp?.usage_record_id) === rec.recordId,
      JSON.stringify(comp),
    );

    // 重复回收：状态已是 failed，不应再产生第二条补偿，也不应重复动账
    await tasksMod.reapAbandonedAdmissions();
    const comps = await queryOne(`SELECT COUNT(*) AS n FROM task_compensations WHERE task_id = ?`, [taskId]);
    check("重复回收不重复建补偿", Number(comps?.n) === 1, String(comps?.n));
    check("重复回收不重复退款", (await balanceOf(userId)) === 900, String(await balanceOf(userId)));
  }
}

/* ------------------------------ 人工复核 ------------------------------ */

async function markReview(recordId, reason = "orphan_review:task_succeeded_unsettled") {
  await execute(`UPDATE usage_records SET status = 'review', review_reason = ? WHERE id = ?`, [reason, recordId]);
}

async function reviewScenarios() {
  console.log("\n[V1] 并发人工结算：只有一次成功");
  {
    const userId = await newUser(1000);
    const { recordId } = await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" });
    await markReview(recordId);
    check("预扣后余额 900", (await balanceOf(userId)) === 900, String(await balanceOf(userId)));

    const r = await race(
      Array.from({ length: 3 }, (_, i) =>
        () => billing.settleReviewed(recordId, { costCents: 60, note: `人工核实-${i}`, operatorId: 1 }),
      ),
    );
    check("恰好一次结算成功", r.okCount === 1, String(r.okCount));
    check("其余返回已处理", r.badCount === 2 && r.errors.every((m) => /已.*处理|不在待人工处理/.test(m)), r.errors[0]);
    check("余额 = 900 + (100-60)", (await balanceOf(userId)) === 940, String(await balanceOf(userId)));

    const row = await queryOne(
      `SELECT status, cost_cents, review_reason, review_note, reviewed_by, reviewed_at FROM usage_records WHERE id = ?`,
      [recordId],
    );
    check("状态为 settled 且费用正确", row?.status === "settled" && Number(row?.cost_cents) === 60, JSON.stringify(row));
    check("保留触发原因", /succeeded_unsettled/.test(String(row?.review_reason)), String(row?.review_reason));
    check("记录处理人与时间", Number(row?.reviewed_by) === 1 && Number(row?.reviewed_at) > 0, JSON.stringify(row));
    check("记录人工原因", /人工核实/.test(String(row?.review_note)), String(row?.review_note));
  }

  console.log("\n[V2] 并发人工退款：只退一次");
  {
    const userId = await newUser(1000);
    const { recordId } = await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" });
    await markReview(recordId);
    const r = await race(Array.from({ length: 3 }, () => () => billing.refundReviewed(recordId, { note: "确认不收费", operatorId: 2 })));
    check("恰好一次退款成功", r.okCount === 1, String(r.okCount));
    check("余额回到 1000", (await balanceOf(userId)) === 1000, String(await balanceOf(userId)));
    const row = await queryOne(`SELECT status, reviewed_by FROM usage_records WHERE id = ?`, [recordId]);
    check("状态 refunded 且记录处理人", row?.status === "refunded" && Number(row?.reviewed_by) === 2, JSON.stringify(row));
  }

  console.log("\n[V3] 非 review 状态不可人工处理");
  {
    const userId = await newUser(1000);
    const { recordId } = await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" });
    let settleErr = null;
    try {
      await billing.settleReviewed(recordId, { costCents: 50, note: "越权尝试", operatorId: 1 });
    } catch (e) {
      settleErr = e;
    }
    check("reserved 记录被拒绝", settleErr?.code === "not_in_review", String(settleErr?.code));
    check("余额未变化", (await balanceOf(userId)) === 900, String(await balanceOf(userId)));
    check("状态仍为 reserved", (await queryOne(`SELECT status FROM usage_records WHERE id = ?`, [recordId]))?.status === "reserved");
  }

  console.log("\n[V4] review 记录不会被自动回收器结算/退款");
  {
    const userId = await newUser(1000);
    const { recordId } = await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" });
    await markReview(recordId);
    await execute(`UPDATE usage_records SET created_at = ? WHERE id = ?`, [now() - 7200, recordId]);
    const report = await reconcile.reconcileOrphanReservations({ actor: "reconciler" });
    const row = await queryOne(`SELECT status FROM usage_records WHERE id = ?`, [recordId]);
    check("回收器不碰 review", row?.status === "review" && report.refunded === 0, JSON.stringify({ report, status: row?.status }));
    check("余额保持 900", (await balanceOf(userId)) === 900, String(await balanceOf(userId)));
  }

  console.log("\n[V5] 人工结算金额高于/低于预扣");
  {
    const userId = await newUser(1000);
    const high = await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" });
    await markReview(high.recordId);
    await billing.settleReviewed(high.recordId, { costCents: 150, note: "实际更贵", operatorId: 1 });
    check("补扣 50", (await balanceOf(userId)) === 850, String(await balanceOf(userId)));

    // 余额不足以补扣：按既有规则记 overdraft_unpaid，不扣成负数
    const poor = await newUser(100);
    const rec2 = await billing.reserve({ userId: poor, cents: 100, model: "m", endpoint: "e" });
    await markReview(rec2.recordId);
    await billing.settleReviewed(rec2.recordId, { costCents: 300, note: "余额不足补扣", operatorId: 1 });
    const row = await queryOne(`SELECT status, error FROM usage_records WHERE id = ?`, [rec2.recordId]);
    check("余额不为负", (await balanceOf(poor)) === 0, String(await balanceOf(poor)));
    check("差额记录为未付", /overdraft_unpaid:200/.test(String(row?.error)), String(row?.error));
    check("状态仍为 settled", row?.status === "settled", String(row?.status));
  }
}

/* ------------------------------ Worker 租约 ------------------------------ */

async function workerLeaseScenarios() {
  console.log("\n[W1] 6 个实例并发抢同一个全局 Worker 租约");
  {
    const name = `test-${randomUUID().slice(0, 8)}`;
    const contenders = await Promise.all(
      Array.from({ length: 6 }, (_, i) => workerLease.acquireWorkerLease(name, `inst-${i}`, 60)),
    );
    const winners = contenders.filter(Boolean);
    check("恰好 1 个实例拿到租约", winners.length === 1, String(winners.length));
    check("token 初始为 1", winners[0]?.token === 1, String(winners[0]?.token));

    const holder = winners[0];
    check("持有者可以续约", (await workerLease.renewWorkerLease(holder, 60)) === true);

    // 模拟崩溃：租约过期
    await execute(`UPDATE worker_leases SET expires_at = 1 WHERE name = ?`, [name]);
    const takeover = await workerLease.acquireWorkerLease(name, "inst-new", 60);
    check("过期后可被接管", takeover !== null && takeover.owner === "inst-new", JSON.stringify(takeover));
    check("接管后 token +1（fencing）", takeover?.token === 2, String(takeover?.token));
    check("旧持有者续约失败", (await workerLease.renewWorkerLease(holder, 60)) === false);

    await workerLease.releaseWorkerLease(takeover);
    check("释放后记录被清除", (await workerLease.readWorkerLease(name)) === null);
  }

  console.log("\n[W2] withWorkerLease：抢占失败不执行，抢占成功一定释放");
  {
    const name = `wl-${randomUUID().slice(0, 8)}`;
    let ranA = 0;
    let ranB = 0;
    const [a, b] = await Promise.all([
      workerLease.withWorkerLease(name, "A", async () => {
        ranA += 1;
        await sleep(150);
      }, { ttlSeconds: 30 }),
      workerLease.withWorkerLease(name, "B", async () => {
        ranB += 1;
      }, { ttlSeconds: 30 }),
    ]);
    check("只有一个实例真正执行", ranA + ranB === 1, `A=${ranA} B=${ranB}`);
    check("另一个实例标记为未执行", a.ran !== b.ran, JSON.stringify([a, b]));
    check("执行结束后租约已释放", (await workerLease.readWorkerLease(name)) === null);
  }
}

/* ------------------------------ 孤儿预扣回收 ------------------------------ */

async function reconcileScenarios() {
  console.log("\n[R1] 无任务关联的孤儿预扣：并发回收只退一次");
  {
    const userId = await newUser(1000);
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" });
      ids.push(r.recordId);
      await execute(`UPDATE usage_records SET created_at = ? WHERE id = ?`, [now() - 3600, r.recordId]);
    }
    check("预扣后余额 500", (await balanceOf(userId)) === 500, String(await balanceOf(userId)));

    const [r1, r2] = await Promise.all([
      reconcile.reconcileOrphanReservations({ actor: "reconciler-1" }),
      reconcile.reconcileOrphanReservations({ actor: "reconciler-2" }),
    ]);
    const refunded = r1.refunded + r2.refunded;
    check("5 条孤儿预扣全部退款（合计计数）", refunded === 5, JSON.stringify({ r1, r2 }));
    check("余额回到 1000", (await balanceOf(userId)) === 1000, String(await balanceOf(userId)));
    const statuses = await queryAll(`SELECT status FROM usage_records WHERE user_id = ?`, [userId]);
    check("无遗留 reserved", statuses.every((row) => row.status !== "reserved"), JSON.stringify(statuses.map((s) => s.status)));
    const audits = await queryAll(
      `SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'billing.orphan_refund' AND target IN (${ids.map(() => "?").join(",")})`,
      ids.map((id) => `usage:${id}`),
    );
    check("每条退款都有审计记录", Number(audits[0]?.n) === 5, String(audits[0]?.n));
  }

  console.log("\n[R2] 租约仍有效：不得因超时误退");
  {
    const userId = await newUser(1000);
    const record = await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" });
    const taskId = await createTask(userId, { leaseUntil: now() + 120, heartbeatAt: now(), usageRecordId: record.recordId, status: "running" });
    await execute(`UPDATE usage_records SET created_at = ? WHERE id = ?`, [now() - 7200, record.recordId]);

    const report = await reconcile.reconcileOrphanReservations({ actor: "reconciler" });
    check("运行中的任务被跳过", report.refunded === 0, JSON.stringify(report));
    check("余额保持不变", (await balanceOf(userId)) === 900, String(await balanceOf(userId)));
    check("任务仍在 running", (await queryOne(`SELECT status FROM tasks WHERE id = ?`, [taskId]))?.status === "running");
  }

  console.log("\n[R3] 租约过期且无心跳：置失败并退款");
  {
    const userId = await newUser(1000);
    const record = await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" });
    const taskId = await createTask(userId, { leaseUntil: now() - 600, heartbeatAt: now() - 600, usageRecordId: record.recordId, status: "running" });
    await execute(`UPDATE usage_records SET created_at = ? WHERE id = ?`, [now() - 7200, record.recordId]);

    const report = await reconcile.reconcileOrphanReservations({ actor: "reconciler" });
    check("回收器处理了这条记录", report.refunded >= 1, JSON.stringify(report));
    const task = await queryOne(`SELECT status, error_code FROM tasks WHERE id = ?`, [taskId]);
    check("任务被置为 lease_expired", task?.status === "failed" && task.error_code === "lease_expired", JSON.stringify(task));
    check("预扣已退回", (await balanceOf(userId)) === 1000, String(await balanceOf(userId)));
  }

  console.log("\n[R4] 任务已成功但预扣未结算：转人工，不退款");
  {
    const userId = await newUser(1000);
    const record = await billing.reserve({ userId, cents: 100, model: "m", endpoint: "e" });
    const taskId = await createTask(userId, { usageRecordId: record.recordId, status: "succeeded" });
    await execute(`UPDATE usage_records SET created_at = ? WHERE id = ?`, [now() - 7200, record.recordId]);

    const report = await reconcile.reconcileOrphanReservations({ actor: "reconciler" });
    check("进入待人工处理", report.reviewed >= 1, JSON.stringify(report));
    const usage = await queryOne(`SELECT status, review_reason FROM usage_records WHERE id = ?`, [record.recordId]);
    check(
      "预扣标记为 review",
      usage?.status === "review" && /succeeded_unsettled/.test(String(usage.review_reason)),
      JSON.stringify(usage),
    );
    check("没有退款", (await balanceOf(userId)) === 900, String(await balanceOf(userId)));
    check("任务保持 succeeded", (await queryOne(`SELECT status FROM tasks WHERE id = ?`, [taskId]))?.status === "succeeded");
  }
}

/* ------------------------------ BYOK 配额并发计量 ------------------------------ */

async function byokScenarios() {
  console.log("\n[Q1] BYOK 并发准入：不得超过并发上限");
  const { createQuotaPlan, assignUserQuota } = quotaPlans;
  await quotaPlans.seedDefaultQuotaPlan().catch(() => undefined);
  const planId = `plan_${randomUUID().slice(0, 8)}`;
  const limits = {
    qps: 50,
    burst: 50,
    maxConcurrent: 2,
    dailyRequests: 10000,
    imageDaily: 1000,
    imageConcurrent: 2,
    audioDaily: 1000,
    audioConcurrent: 2,
    streamConcurrent: 2,
    streamIdleTimeoutMs: 30_000,
    streamMaxDurationMs: 60_000,
    requestTimeoutMs: 30_000,
    maxChatRequestBytes: 10_000_000,
    maxImageRequestBytes: 10_000_000,
    maxAudioRequestBytes: 10_000_000,
    maxResponseBytes: 10_000_000,
  };
  await createQuotaPlan({ id: planId, name: "并发测试计划", ...limits });
  const userId = await newUser(1_000_000);
  await assignUserQuota(userId, planId, {});

  const admissions = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) =>
      quotaService.admitByok({
        userId,
        category: "chat",
        endpoint: "/api/chat",
        modelId: "demo-text",
        modelSource: "platform",
        requestId: `req_${randomUUID().slice(0, 8)}_${i}`,
      }),
    ),
  );
  const admitted = admissions.filter((r) => r.status === "fulfilled");
  check("并发准入不超过 maxConcurrent=2", admitted.length === 2, String(admitted.length));
  const rejected = admissions.filter((r) => r.status === "rejected");
  check(
    "其余被 429 拒绝",
    rejected.length === 6 && rejected.every((r) => r.reason?.status === 429 && r.reason?.code === "byok_quota_exceeded"),
    `${rejected[0]?.reason?.status}/${rejected[0]?.reason?.code}`,
  );

  const ledger = await queryOne(
    `SELECT COUNT(*) AS n FROM byok_quota_admissions WHERE user_id = ?`,
    [userId],
  );
  check("账本只记录被准入的请求", Number(ledger?.n) === 2, String(ledger?.n));

  for (const item of admitted) await item.value.release();
}

/* ------------------------------ 入口 ------------------------------ */

async function main() {
  const started = Date.now();
  console.log(`驱动：${DRIVER}${DRIVER === "postgres" ? `（PGPOOL_MAX=8，真实连接并发）` : "（单连接，异步交错并发）"}`);

  await balanceScenarios();
  await orderScenarios();
  await taskScenarios();
  await admissionScenarios();
  await reviewScenarios();
  await workerLeaseScenarios();
  await reconcileScenarios();
  await byokScenarios();

  if (DRIVER === "postgres") {
    const stats = poolStats();
    check("PostgreSQL 实际使用了多条连接", (stats?.total ?? 0) >= 2, JSON.stringify(stats));
    check("连接池无等待堆积", (stats?.waiting ?? 1) === 0, JSON.stringify(stats));
  }

  console.log(`\n耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail > 0) console.log("失败项：\n  - " + failures.join("\n  - "));
}

try {
  await main();
} catch (error) {
  console.error("\n并发测试异常：", error);
  fail += 1;
} finally {
  if (pgEnv) {
    const { closePostgresPool } = await import("../src/dal/postgres.ts");
    try {
      await closePostgresPool();
    } catch {
      /* 已关闭 */
    }
    await pgEnv.stop();
  } else {
    const { closeDb } = await import("../src/db.ts");
    closeDb();
  }
}

process.exit(fail === 0 ? 0 : 1);
