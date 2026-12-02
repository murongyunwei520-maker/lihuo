#!/usr/bin/env node
/**
 * Phase 5.1B-1 Billing 异步迁移测试（不启动 HTTP）。
 *
 * 覆盖：余额扣减、预扣/结算/退款、重复结算、重复退款、并发扣费、
 * 事务回滚、超额补扣、账本与概览，以及"billing 不再使用同步 DAL"的静态检查。
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "lihuo-billing-"));
process.env.LIHUO_DATA_DIR = dir;
process.env.LIHUO_DB_FILE = "billing.db";
process.env.LIHUO_DAILY_COST_CAP_CENTS = "0";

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

function codeOf(error) {
  return error && typeof error === "object" ? error.code : undefined;
}

const { closeDb, rawDb, now } = await import("../src/db.ts");
// 测试脚本专用同步句柄（业务代码不允许这样用）
const run = (sql, ...params) => rawDb().prepare(sql).run(...params);
const getOne = (sql, ...params) => rawDb().prepare(sql).get(...params);
const billing = await import("../src/modules/billing.ts");
const { credit, reserve, settle, refund, listLedger, listUsage, accountSummary, spentTodayCents } = billing;

const USER_ID = 1;

async function balance() {
  const { balanceCents } = await accountSummary(USER_ID);
  return balanceCents;
}

async function usageOf(recordId) {
  const { items } = await listUsage(USER_ID, 100, 0);
  return items.find((item) => item.id === recordId);
}

async function main() {
  rawDb();
  run(
    `INSERT INTO users (id, username, password_hash, role, status, quota_cents, points, created_at, updated_at)
     VALUES (?, 'billing-test', 'x', 'user', 'active', 0, 0, ?, ?)`,
    USER_ID,
    now(),
    now(),
  );

  console.log("\n[1] 入账与账本");
  const grant = await credit({ userId: USER_ID, amountCents: 10000, kind: "grant", reason: "test grant" });
  check("入账后余额正确", grant.balanceCents === 10000, String(grant.balanceCents));
  check("返回流水号", Number.isInteger(grant.transactionId) && grant.transactionId > 0);
  const ledger = await listLedger(USER_ID, 10, 0);
  check("账本一条且 balance_after 正确", ledger.total === 1 && ledger.items[0]?.balance_after === 10000);
  check("spentTodayCents 初始为 0", (await spentTodayCents(USER_ID)) === 0);

  console.log("\n[2] 入账幂等与非法金额");
  let dupError = null;
  try {
    await credit({ userId: USER_ID, amountCents: 500, kind: "grant", reason: "dup", refId: "ref-1" });
    await credit({ userId: USER_ID, amountCents: 500, kind: "grant", reason: "dup", refId: "ref-1" });
  } catch (error) {
    dupError = error;
  }
  check("重复 refId 返回 409 duplicate_ref", codeOf(dupError) === "duplicate_ref", String(codeOf(dupError)));
  check("重复入账未改变余额", (await balance()) === 10500, String(await balance()));
  check("重复入账未多写流水", (await listLedger(USER_ID, 10, 0)).total === 2);

  let negativeError = null;
  try {
    await credit({ userId: USER_ID, amountCents: -999999, kind: "adjust", reason: "too much" });
  } catch (error) {
    negativeError = error;
  }
  check("扣成负数被拒绝", codeOf(negativeError) === "insufficient_balance", String(codeOf(negativeError)));
  check("拒绝后余额不变", (await balance()) === 10500);

  console.log("\n[3] 预扣");
  const reserved = await reserve({ userId: USER_ID, cents: 300, model: "demo-text", endpoint: "chat" });
  check("预扣返回 recordId", Number.isInteger(reserved.recordId) && reserved.recordId > 0);
  check("预扣后余额 10200", reserved.balanceCents === 10200, String(reserved.balanceCents));
  const reservedRow = await usageOf(reserved.recordId);
  check("流水状态 reserved 且金额为整数分", reservedRow?.status === "reserved" && reservedRow?.reserved_cents === 300);
  check("spentTodayCents 含预扣", (await spentTodayCents(USER_ID)) === 300, String(await spentTodayCents(USER_ID)));

  let insufficient = null;
  try {
    await reserve({ userId: USER_ID, cents: 999999, model: "demo-text", endpoint: "chat" });
  } catch (error) {
    insufficient = error;
  }
  check("余额不足返回 402", codeOf(insufficient) === "insufficient_balance", String(codeOf(insufficient)));
  check("余额不足不写流水", (await listUsage(USER_ID, 100, 0)).total === 1);

  console.log("\n[4] 预扣幂等（失败时整体回滚）");
  const first = await reserve({ userId: USER_ID, cents: 100, model: "demo-text", endpoint: "chat", idempotencyKey: "idem-1" });
  const beforeDup = await balance();
  let idemError = null;
  try {
    await reserve({ userId: USER_ID, cents: 200, model: "demo-text", endpoint: "chat", idempotencyKey: "idem-1" });
  } catch (error) {
    idemError = error;
  }
  check("重复 Idempotency-Key 返回 409", codeOf(idemError) === "duplicate_request", String(codeOf(idemError)));
  check("重复预扣的扣款已回滚", (await balance()) === beforeDup, `${beforeDup} -> ${await balance()}`);
  check("只存在一条该幂等流水", (await listUsage(USER_ID, 100, 0)).items.filter((i) => i.idempotency_key === "idem-1").length === 1);

  console.log("\n[5] 结算（多退少补与重复结算）");
  const beforeSettle = await balance();
  const settled = await settle(reserved.recordId, { costCents: 250 });
  check("结算退回差额", settled.balanceCents === beforeSettle + 50, `${beforeSettle} -> ${settled.balanceCents}`);
  const settledRow = await usageOf(reserved.recordId);
  check("状态 settled、cost_cents=250", settledRow?.status === "settled" && settledRow?.cost_cents === 250);
  const again = await settle(reserved.recordId, { costCents: 999 });
  check("重复结算不改变余额", again.balanceCents === settled.balanceCents);
  const settledRow2 = await usageOf(reserved.recordId);
  check("重复结算不覆盖金额", settledRow2?.cost_cents === 250 && settledRow2?.status === "settled");

  console.log("\n[6] 退款（含重复退款）");
  const r2 = await reserve({ userId: USER_ID, cents: 300, model: "demo-text", endpoint: "chat" });
  const beforeRefund = await balance();
  const refunded = await refund(r2.recordId, "test_refund");
  check("退款金额等于预扣", refunded === 300, String(refunded));
  check("退款后余额恢复", (await balance()) === beforeRefund + 300);
  const refundedRow = await usageOf(r2.recordId);
  check("状态 refunded", refundedRow?.status === "refunded");
  const refundAgain = await refund(r2.recordId, "test_refund");
  check("重复退款返回 0", refundAgain === 0, String(refundAgain));
  check("重复退款不改变余额", (await balance()) === beforeRefund + 300);
  const settleAfterRefund = await settle(r2.recordId, { costCents: 10 });
  check("已退款流水不能再结算", settleAfterRefund.balanceCents === beforeRefund + 300);
  check("已退款流水状态不变", (await usageOf(r2.recordId))?.status === "refunded");

  console.log("\n[7] 超额补扣（不允许扣成负数）");
  const r3 = await reserve({ userId: USER_ID, cents: 100, model: "demo-text", endpoint: "chat" });
  const drain = await balance();
  if (drain > 0) await credit({ userId: USER_ID, amountCents: -drain, kind: "adjust", reason: "drain" });
  check("余额清零", (await balance()) === 0);
  const overdraft = await settle(r3.recordId, { costCents: 150 });
  check("补扣失败时余额保持 0", overdraft.balanceCents === 0, String(overdraft.balanceCents));
  const overdraftRow = await usageOf(r3.recordId);
  check("差额记录在 error", overdraftRow?.error === "overdraft_unpaid:50", String(overdraftRow?.error));

  console.log("\n[8] 并发扣费（余额足够）");
  await credit({ userId: USER_ID, amountCents: 5000, kind: "grant", reason: "concurrent" });
  const beforeConcurrent = await balance();
  const parallel = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      reserve({ userId: USER_ID, cents: 100, model: "demo-text", endpoint: "chat", idempotencyKey: `conc-${index}` }),
    ),
  );
  const afterConcurrent = await balance();
  check("20 笔并发预扣全部成功", parallel.every((item) => item.recordId > 0));
  check("余额只扣 2000", afterConcurrent === beforeConcurrent - 2000, `${beforeConcurrent} -> ${afterConcurrent}`);
  const concRows = (await listUsage(USER_ID, 200, 0)).items.filter((item) => String(item.idempotency_key ?? "").startsWith("conc-"));
  check("并发流水条数正确", concRows.length === 20, String(concRows.length));

  console.log("\n[9] 并发扣费（余额不足）");
  const current = await balance();
  await credit({ userId: USER_ID, amountCents: -(current - 500), kind: "adjust", reason: "shrink" });
  check("余额调整为 500", (await balance()) === 500);
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, index) =>
      reserve({ userId: USER_ID, cents: 100, model: "demo-text", endpoint: "chat", idempotencyKey: `low-${index}` }),
    ),
  );
  const ok = results.filter((item) => item.status === "fulfilled").length;
  const rejected = results.filter((item) => item.status === "rejected" && codeOf(item.reason) === "insufficient_balance").length;
  check("恰好 5 笔成功", ok === 5, String(ok));
  check("其余 5 笔余额不足", rejected === 5, String(rejected));
  check("余额未被扣成负数", (await balance()) === 0, String(await balance()));

  console.log("\n[10] 静态检查");
  const source = readFileSync(new URL("../src/modules/billing.ts", import.meta.url), "utf8");
  check("billing 不再导入同步接口", !/from "\.\.\/db\.ts"/.test(source) || /import \{ now \}/.test(source));
  check("billing 无 getOne 调用", !/\bgetOne\s*\(/.test(source));
  check("billing 无 getAll 调用", !/\bgetAll\s*\(/.test(source));
  check("billing 无同步 run 调用", !/(?<![A-Za-z])run\s*\(/.test(source));
  check("billing 无同步 tx 调用", !/(?<![A-Za-z])tx\s*\(/.test(source));
  check("billing 使用 transaction 包住资金写入", (source.match(/return transaction\(/g) ?? []).length >= 4);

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
  console.error("Billing 测试异常：", error);
  process.exit(1);
});
