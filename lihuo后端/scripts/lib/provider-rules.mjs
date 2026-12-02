#!/usr/bin/env node
/**
 * 测试辅助：为 mock Provider 写入并验证一条「400 = 未受理」规则（Phase 5.3J）。
 *
 * 为什么测试也需要规则：5.3J 起「4xx 默认 unknown」是硬规则，任何自动退款都必须
 * 依赖一条**已验证**的 Provider 规则。测试里显式建规则，等于把「退款的前提条件」
 * 也纳入断言 —— 顺便证明没有规则时确实不会退款。
 */

/**
 * @param {{ post: (path: string, body: unknown) => Promise<{ status: number, json?: any }> }} admin
 * @param {{ errorType?: string | null, statusMin?: number, statusMax?: number }} [options]
 */
export async function seedMockNotAcceptedRule(admin, options = {}) {
  const statusMin = options.statusMin ?? 400;
  const statusMax = options.statusMax ?? 400;
  const errorType = options.errorType === undefined ? "invalid_request_error" : options.errorType;

  const created = await admin.post("/api/admin/provider-error-rules", {
    scope: "provider",
    providerType: "mock",
    statusMin,
    statusMax,
    errorType,
    semantics: "not_accepted",
    note: "测试：mock 的 400 表示参数校验失败，请求未进入任务创建",
  });
  const ruleId = created.json?.data?.id;
  if (!ruleId) {
    throw new Error(`创建错误规则失败：${created.status} ${JSON.stringify(created.json)}`);
  }

  const verified = await admin.post(`/api/admin/provider-error-rules/${ruleId}/verify`, {
    status: "verified",
    evidence:
      "Mock 适配器契约（src/core/channel/providers/mock.ts）：error400 在创建任务前返回 invalid_request_error，未分配 provider task id",
  });

  return { ruleId, createStatus: created.status, verifyStatus: verified.status, verified: verified.status === 200 };
}

/**
 * 为渠道写入一条「费用能力已验证」记录（Phase 5.3J 修正）。
 *
 * 零费用自动退款必须以「渠道合同已验证」为前提：这里把「取消响应会携带
 * 最终、同币种、同单位的费用字段」这一事实登记为验证证据，测试才能验证
 * 「已验证 → 可退」与「未验证 → 只能进 review」两条分支。
 *
 * @param {{ post: (path: string, body: unknown) => Promise<{ status: number, json?: any }> }} admin
 * @param {string} channelId
 * @param {"video_fee_query"|"video_cancel_fee_query"} [capability]
 */
export async function seedFeeContractVerified(admin, channelId, capability = "video_cancel_fee_query") {
  const res = await admin.post(`/api/admin/channels/${channelId}/capabilities/${capability}/verify`, {
    status: "verified",
    evidence:
      "Mock 契约（src/core/channel/providers/mock.ts）：取消响应返回 status/charged/cost_cents/currency/unit/final 完整字段，且 final=true 表示金额不再变化",
    note: "测试：仅用于验证零费用闸门，不代表真实 Provider 能力",
  });
  return { status: res.status, level: res.json?.data?.level, verified: res.status === 201 };
}
