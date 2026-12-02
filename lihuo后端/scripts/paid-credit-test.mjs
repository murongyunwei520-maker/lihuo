#!/usr/bin/env node
/** 收费内测回归：已确认的订单必须把套餐声明的生成额度入账，退款时一并回收。 */

process.env.LIHUO_MOCK_GATEWAY = "true";

const { closeDb, rawDb, useMemoryDb } = await import("../src/db.ts");
const { settleOrder, refundPointOrder } = await import("../src/modules/point-shop.ts");

useMemoryDb();
const db = rawDb();
db.prepare(
  `INSERT INTO users (username, password_hash, role, status, quota_cents, points, created_at, updated_at)
   VALUES ('buyer', 'x', 'user', 'active', 0, 0, 1, 1)`,
).run();
db.prepare(
  `INSERT INTO point_orders
     (id, user_id, package_id, package_name, price_cents, points, credit_cents, currency, status, created_at, updated_at)
   VALUES ('po_paid_credit', 1, 'pk_paid_credit', '内测套餐', 100, 8, 350, 'CNY', 'pending', 1, 1)`,
).run();

const order = db.prepare(`SELECT * FROM point_orders WHERE id = 'po_paid_credit'`).get();
await settleOrder(order, { method: 'manual', operatorId: 1, remark: '测试确认' });
const paidUser = db.prepare(`SELECT quota_cents, points FROM users WHERE id = 1`).get();
const paidOrder = db.prepare(`SELECT status, transaction_id, credit_transaction_id FROM point_orders WHERE id = 'po_paid_credit'`).get();
const paidCredits = db.prepare(`SELECT COUNT(*) AS n FROM credit_transactions WHERE ref_id = 'order:po_paid_credit:credit'`).get();

await refundPointOrder('po_paid_credit', { reason: '测试退款', operatorId: 1 });
const refundedUser = db.prepare(`SELECT quota_cents, points FROM users WHERE id = 1`).get();
const refundCredits = db.prepare(`SELECT COUNT(*) AS n FROM credit_transactions WHERE ref_id = 'refund:po_paid_credit:credit'`).get();

const checks = [
  ['确认到账后生成额度入账', paidUser.quota_cents === 350 && paidUser.points === 8],
  ['订单保存两类流水引用', paidOrder.status === 'paid' && paidOrder.transaction_id && paidOrder.credit_transaction_id],
  ['额度流水按独立单号入账', paidCredits.n === 1],
  ['退款同时回收生成额度和积分', refundedUser.quota_cents === 0 && refundedUser.points === 0],
  ['退款额度流水可追溯', refundCredits.n === 1],
];

let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}`);
  if (!ok) failed += 1;
}
closeDb();
if (failed) process.exit(1);
