#!/usr/bin/env node
/**
 * 会员 / 权益 / Mock 支付回归（内存库，不启动 HTTP、不联网、不产生真实扣款）。
 * 覆盖：下单 → 回调验签 → 开通会员与权益 → 重复回调幂等 → 权益原子扣减 → 退款失效 → 到期回收。
 */

const { useMemoryDb, closeDb, rawDb } = await import("../src/db.ts");
useMemoryDb();
const db = rawDb();

const { upsertPlan, createOrder, mockSignature, handleCallback, getActiveMembership, consumeEntitlement, releaseEntitlement, refundOrder, reclaimExpired, allowsTier, cancelMembership, restoreMembership } =
  await import("../src/modules/membership.ts");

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
async function rejects(fn, code) {
  try {
    await fn();
    return `no error, expected ${code}`;
  } catch (err) {
    return err?.code === code ? "" : `code=${err?.code}`;
  }
}

db.prepare(`INSERT INTO users (username, password_hash, role, status, quota_cents, points, created_at, updated_at) VALUES ('m1', 'x', 'user', 'active', 0, 0, 1, 1)`).run();

const plan = await upsertPlan({ id: "plan_basic", name: "创作会员", priceCents: 2900, days: 30, creditCents: 500, tier: "member", entitlements: { drama_projects: 3, agent_runs: -1 } });
check("套餐落库并解析权益", plan.entitlements.drama_projects === 3 && plan.entitlements.agent_runs === -1);
check("套餐携带赠送额度", plan.creditCents === 500);
check("权益键非法被拒", (await rejects(() => upsertPlan({ id: "bad", name: "x", priceCents: 1, days: 1, entitlements: { "Bad Key": 1 } }), "invalid_entitlement")) === "");

const order = await createOrder(1, { planId: "plan_basic" });
check("下单快照价格", order.priceCents === 2900 && order.status === "pending");

const sig = mockSignature("evt_1", order.id, "paid", 2900);
check("错误签名被拒", (await rejects(() => handleCallback({ eventId: "evt_bad", orderId: order.id, status: "paid", amountCents: 2900, signature: "deadbeef" }), "invalid_signature")) === "");
check("金额不符被拒", (await rejects(() => handleCallback({ eventId: "evt_2", orderId: order.id, status: "paid", amountCents: 1, signature: mockSignature("evt_2", order.id, "paid", 1) }), "amount_mismatch")) === "");

const paid = await handleCallback({ eventId: "evt_1", orderId: order.id, status: "paid", amountCents: 2900, signature: sig });
check("回调支付成功", paid.status === "paid" && paid.duplicate === false);

const ledger = db.prepare(`SELECT COUNT(*) AS n, SUM(amount_cents) AS total FROM credit_transactions WHERE ref_id = ?`).get(`membership:${order.id}`);
check("赠送额度走离火整数分账本", Number(ledger.n) === 1 && Number(ledger.total) === 500);
check("余额已入账", Number(db.prepare(`SELECT quota_cents FROM users WHERE id = 1`).get().quota_cents) === 500);

const membership = await getActiveMembership(1);
check("会员已开通", Boolean(membership) && membership.tier === "member");
check("到期时间按天数计算", membership ? Math.round((membership.expiresAt - membership.startedAt) / 86400000) === 30 : false);
check("权益已发放", (membership?.entitlements ?? []).some((item) => item.key === "drama_projects" && item.total === 3));
check("member 档模型放行", await allowsTier(1, "user", "member"));
check("free 档无需会员", await allowsTier(1, "user", "free"));

const dup = await handleCallback({ eventId: "evt_1", orderId: order.id, status: "paid", amountCents: 2900, signature: sig });
check("重复回调幂等", dup.duplicate === true);
check("重复回调不重复发权益", (await getActiveMembership(1))?.entitlements.length === 2);
check("重复回调不重复入账", Number(db.prepare(`SELECT quota_cents FROM users WHERE id = 1`).get().quota_cents) === 500);

check("权益第一次扣减成功", await consumeEntitlement(1, "drama_projects", 1));
check("不限量权益可反复扣减", (await consumeEntitlement(1, "agent_runs", 50)) && (await consumeEntitlement(1, "agent_runs", 50)));
check("超出配额扣减失败", !(await consumeEntitlement(1, "drama_projects", 5)));
check("不存在的权益返回 false", !(await consumeEntitlement(1, "nope", 1)));

// 取消 = 停止自动续费，权益保留到到期；恢复 = 重新打开续费。
await cancelMembership(1, false);
check("取消后会员仍有效但停止续费", (await getActiveMembership(1)) !== null && Number(db.prepare(`SELECT auto_renew FROM memberships WHERE user_id = 1 AND status = 'active'`).get().auto_renew) === 0);
await restoreMembership(1);
check("恢复后续费开关打开", Number(db.prepare(`SELECT auto_renew FROM memberships WHERE user_id = 1 AND status = 'active'`).get().auto_renew) === 1);

check("额度扣减后释放可回退", (await consumeEntitlement(1, "agent_runs", 1)) && (await releaseEntitlement(1, "agent_runs", 1), true));

const refunded = await refundOrder(order.id, 99, "测试退款");
check("退款成功", refunded.status === "refunded");
check("退款后会员失效", (await getActiveMembership(1)) === null);
check("退款收回未消耗的赠送额度", Number(db.prepare(`SELECT quota_cents FROM users WHERE id = 1`).get().quota_cents) === 0);
check("退款后 member 档拒绝", (await allowsTier(1, "user", "member")) === false);
check("重复退款被拒", (await rejects(() => refundOrder(order.id, 99, "again"), "invalid_state")) === "");

const order2 = await createOrder(1, { planId: "plan_basic" });
await handleCallback({ eventId: "evt_3", orderId: order2.id, status: "paid", amountCents: 2900, signature: mockSignature("evt_3", order2.id, "paid", 2900) });
db.prepare(`UPDATE memberships SET expires_at = 1000 WHERE user_id = 1 AND status = 'active'`).run();
const reclaimed = await reclaimExpired();
check("过期回收生效", reclaimed.memberships === 1 && (await getActiveMembership(1)) === null);
check("回收可重复执行", (await reclaimExpired()).memberships === 0);

const immediate = await createOrder(1, { planId: "plan_basic" });
await handleCallback({ eventId: "evt_i", orderId: immediate.id, status: "paid", amountCents: 2900, signature: mockSignature("evt_i", immediate.id, "paid", 2900) });
await cancelMembership(1, true);
check("立即取消后会员失效", (await getActiveMembership(1)) === null);

const failedOrder = await createOrder(1, { planId: "plan_basic" });
const failed = await handleCallback({ eventId: "evt_f", orderId: failedOrder.id, status: "failed", amountCents: 2900, signature: mockSignature("evt_f", failedOrder.id, "failed", 2900) });
check("失败回调不发放会员", failed.status === "failed" && (await getActiveMembership(1)) === null);

console.log(`\n${pass} passed, ${fail} failed`);
closeDb();
if (fail) process.exit(1);
