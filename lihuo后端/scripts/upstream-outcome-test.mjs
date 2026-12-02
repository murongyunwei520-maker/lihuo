#!/usr/bin/env node
/**
 * Phase 5.3I：受理判定 + 费用判定矩阵 + 配置边界校验（纯函数，无数据库）。
 *
 * 为什么单独一个脚本：判定矩阵决定「钱怎么走」，每个分支都必须被单独钉住。
 * 5.3I 相对 5.3H 的关键收紧都在这里体现：
 *   - 5xx 一律 unknown（即使带 JSON 错误体）
 *   - 4xx 只有 Provider 自己的拒绝语义才 not_accepted
 *   - 取消成功不等于零费用，费用单独判定
 *
 * 用法：node --experimental-strip-types scripts/upstream-outcome-test.mjs
 */

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const {
  classifyCreateError,
  classifyCreateHttp,
  classifyCreateMissingId,
  classifyCancelHttp,
  classifyCancelError,
  classifyProviderState,
  cancelAllowsAutoRefund,
  cancelNeedsReview,
  chargeAllowsFullRefund,
  chargeHasAmount,
  noUpstreamTaskCharge,
  errorEnvelopeInfo,
  hasErrorEnvelope,
  parseChargeSignal,
  parseProviderTaskId,
  terminalStatusIn,
} = await import("../src/core/upstream-outcome.ts");
const { ApiError } = await import("../src/http/context.ts");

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

const json = (obj) => Buffer.from(JSON.stringify(obj), "utf8");

/* ------------------------------ 创建：异常 ------------------------------ */

console.log("\n[K-ERR] 创建异常的受理判定");
{
  const unsupported = classifyCreateError(new ApiError(400, "provider_unsupported_operation", "不支持"));
  check("适配器不支持 → not_accepted", unsupported.outcome === "not_accepted", unsupported.outcome);

  const noChannel = classifyCreateError(new ApiError(503, "no_available_channel", "没有渠道"));
  check("没有可用渠道 → not_accepted（根本没发出去）", noChannel.outcome === "not_accepted", noChannel.outcome);

  const noCapable = classifyCreateError(new ApiError(400, "no_capable_channel", "没有能力"));
  check("渠道能力不匹配 → not_accepted", noCapable.outcome === "not_accepted", noCapable.outcome);

  const timeout = classifyCreateError(new ApiError(504, "upstream_timeout", "超时"));
  check("上游超时 → unknown", timeout.outcome === "unknown", timeout.outcome);

  const unreachable = classifyCreateError(new ApiError(502, "upstream_unreachable", "连接失败"));
  check("连接中断 → unknown", unreachable.outcome === "unknown", unreachable.outcome);

  const gatewayTimeout = classifyCreateError(new ApiError(504, "gateway_timeout", "网关超时"));
  check("legacy 网关超时 → unknown", gatewayTimeout.outcome === "unknown", gatewayTimeout.outcome);

  const tooLarge = classifyCreateError(new ApiError(502, "gateway_response_too_large", "响应过大"));
  check("响应体超限 → unknown", tooLarge.outcome === "unknown", tooLarge.outcome);

  const weird = classifyCreateError(new Error("boom"));
  check("未知异常 → unknown（不假定未创建）", weird.outcome === "unknown", weird.outcome);
}

/* ------------------------------ 创建：HTTP ------------------------------ */

console.log("\n[K-HTTP] 创建响应的受理判定（5.3J：无已验证规则即未知）");
{
  const verified = { verifiedNotAccepted: true, ruleId: "rule_test", ruleReason: "rule_verified:rule_test" };

  const provider400 = classifyCreateHttp(
    400,
    json({ error: { message: "bad prompt", type: "invalid_request_error" } }),
  );
  check("400 + Provider 类型，但规则未验证 → unknown", provider400.outcome === "unknown", provider400.outcome);

  const provider400Verified = classifyCreateHttp(
    400,
    json({ error: { message: "bad prompt", type: "invalid_request_error" } }),
    verified,
  );
  check("400 + 已验证规则 → not_accepted", provider400Verified.outcome === "not_accepted", provider400Verified.outcome);

  const e401 = classifyCreateHttp(401, json({ error: { message: "unauthorized" } }));
  check("401 无规则 → unknown（5.3J 移除状态码直判）", e401.outcome === "unknown", e401.outcome);

  const e401Verified = classifyCreateHttp(401, json({ error: { message: "unauthorized" } }), verified);
  check("401 + 已验证规则 → not_accepted", e401Verified.outcome === "not_accepted", e401Verified.outcome);

  const e403 = classifyCreateHttp(403, Buffer.alloc(0));
  check("403 无规则 → unknown", e403.outcome === "unknown", e403.outcome);

  const e429 = classifyCreateHttp(429, json({ error: { message: "rate limited" } }));
  check("429 无规则 → unknown", e429.outcome === "unknown", e429.outcome);

  const relay400 = classifyCreateHttp(400, json({ error: { message: "relay", type: "new_api_error" } }), verified);
  check("中转层错误即使有规则 → unknown（不采信）", relay400.outcome === "unknown", relay400.outcome);

  const html400 = classifyCreateHttp(400, Buffer.from("<html>bad request</html>"), verified);
  check("HTML 4xx 即使有规则 → unknown", html400.outcome === "unknown", html400.outcome);

  const e408 = classifyCreateHttp(408, json({ error: { message: "timeout", type: "invalid_request_error" } }), verified);
  check("408 永远 unknown", e408.outcome === "unknown", e408.outcome);

  const e409 = classifyCreateHttp(409, json({ error: { message: "conflict" } }), verified);
  check("409 永远 unknown", e409.outcome === "unknown", e409.outcome);

  const e425 = classifyCreateHttp(425, Buffer.alloc(0), verified);
  check("425 永远 unknown", e425.outcome === "unknown", e425.outcome);

  const e500 = classifyCreateHttp(500, json({ error: { message: "internal", type: "invalid_request_error" } }), verified);
  check("5xx 即使有规则也 unknown", e500.outcome === "unknown", e500.outcome);

  const e502 = classifyCreateHttp(502, Buffer.from("<html>bad gateway</html>"));
  check("502 + HTML → unknown", e502.outcome === "unknown", e502.outcome);

  const e503 = classifyCreateHttp(503, Buffer.alloc(0));
  check("503 空响应体 → unknown", e503.outcome === "unknown", e503.outcome);

  const e504 = classifyCreateHttp(504, json({ error: { message: "gateway timeout", type: "upstream_error" } }));
  check("504 → unknown", e504.outcome === "unknown", e504.outcome);

  const e302 = classifyCreateHttp(302, Buffer.alloc(0));
  check("3xx → unknown（不跟随跳转）", e302.outcome === "unknown", e302.outcome);

  const missing = classifyCreateMissingId(200, json({ object: "video" }));
  check("2xx 无任务 ID → unknown", missing.outcome === "unknown", missing.outcome);

  const emptyCtx = classifyCreateHttp(400, json({ error: { message: "x" } }), {});
  check("显式空上下文 → unknown", emptyCtx.outcome === "unknown", emptyCtx.outcome);
}

console.log("\n[K-BODY] 响应体解析");
{
  check("识别 JSON 错误体", hasErrorEnvelope(json({ error: { message: "x" } })) === true);
  check("纯文本不算错误体", hasErrorEnvelope(Buffer.from("oops")) === false);
  check(
    "解析 Provider 拒绝类型",
    errorEnvelopeInfo(json({ error: { type: "invalid_request_error" } })).providerRejection === true,
  );
  check("识别中转层错误类型", errorEnvelopeInfo(json({ error: { type: "new_api_error" } })).relay === true);
  check("识别 error.code", errorEnvelopeInfo(json({ error: { code: "invalid_api_key" } })).providerRejection === true);
  check("识别终态 succeeded", terminalStatusIn(json({ status: "succeeded" })) === "succeeded");
  check("识别终态 failed", terminalStatusIn(json({ status: "failed" })) === "failed");
  check("running 不是终态", terminalStatusIn(json({ status: "processing" })) === null);
  check("解析 id", parseProviderTaskId(json({ id: "vid_1" })) === "vid_1");
  check("解析 task_id", parseProviderTaskId(json({ task_id: "task_2" })) === "task_2");
  check("解析 data.id", parseProviderTaskId(json({ data: { id: "vid_3" } })) === "vid_3");
  check("数字 id 转字符串", parseProviderTaskId(json({ id: 123 })) === "123");
  check("缺 id 返回 null", parseProviderTaskId(json({ object: "video" })) === null);
}

/* ------------------------------ 取消 ------------------------------ */

console.log("\n[X-HTTP] 取消响应的五态");
{
  const ok = classifyCancelHttp(200, json({ status: "canceled" }));
  check("200 → cancelled", ok.outcome === "cancelled", ok.outcome);
  check("cancelled 允许继续讨论退款", cancelAllowsAutoRefund(ok.outcome) === true);

  const notFound = classifyCancelHttp(404, Buffer.alloc(0));
  check("404 → already_finished", notFound.outcome === "already_finished", notFound.outcome);

  const gone = classifyCancelHttp(410, Buffer.alloc(0));
  check("410 → already_finished", gone.outcome === "already_finished", gone.outcome);

  const noMethod = classifyCancelHttp(405, Buffer.alloc(0));
  check("405 → unsupported", noMethod.outcome === "unsupported", noMethod.outcome);

  const notImpl = classifyCancelHttp(501, Buffer.alloc(0));
  check("501 → unsupported", notImpl.outcome === "unsupported", notImpl.outcome);

  const conflictDone = classifyCancelHttp(409, json({ status: "succeeded" }));
  check("409 + 已完成状态 → already_finished", conflictDone.outcome === "already_finished", conflictDone.outcome);

  const conflictOther = classifyCancelHttp(409, json({ error: { message: "conflict" } }));
  check("409 无终态 → failed", conflictOther.outcome === "failed", conflictOther.outcome);

  const server = classifyCancelHttp(500, Buffer.alloc(0));
  check("500 → failed", server.outcome === "failed", server.outcome);

  const timeout = classifyCancelHttp(408, Buffer.alloc(0));
  check("408 → unknown", timeout.outcome === "unknown", timeout.outcome);

  const bad = classifyCancelHttp(400, json({ error: { message: "bad" } }));
  check("400 → failed（不能算不支持）", bad.outcome === "failed", bad.outcome);

  for (const outcome of ["already_finished", "unsupported", "failed", "unknown"]) {
    check(`${outcome} 不允许自动退款`, cancelAllowsAutoRefund(outcome) === false);
    check(`${outcome} 需要继续核对`, cancelNeedsReview(outcome) === true);
  }
}

console.log("\n[X-ERR] 取消异常的判定");
{
  const unsupported = classifyCancelError(new ApiError(400, "provider_unsupported_operation", "不支持"));
  check("适配器不支持取消 → unsupported", unsupported.outcome === "unsupported", unsupported.outcome);

  const timeout = classifyCancelError(new ApiError(504, "upstream_timeout", "超时"));
  check("取消超时 → unknown", timeout.outcome === "unknown", timeout.outcome);

  const unreachable = classifyCancelError(new ApiError(502, "upstream_unreachable", "连接失败"));
  check("取消连接中断 → unknown", unreachable.outcome === "unknown", unreachable.outcome);

  const noChannel = classifyCancelError(new ApiError(503, "no_available_channel", "无渠道"));
  check("取消请求没发出 → failed（不能当成功）", noChannel.outcome === "failed", noChannel.outcome);

  const weird = classifyCancelError(new TypeError("x"));
  check("未知异常 → unknown", weird.outcome === "unknown", weird.outcome);
}

/* ------------------------------ 费用 ------------------------------ */

console.log("\n[F1] 费用信号：有金额（取消成功 ≠ 零费用）");
{
  const none = parseChargeSignal(json({ status: "canceled" }));
  check("只返回 canceled → charge_unknown", none.outcome === "charge_unknown", none.outcome);
  check("charge_unknown 不允许自动退款", chargeAllowsFullRefund(none) === false);
  check("没有费用字段 → no_fee_fields", none.reason === "no_fee_fields", String(none.reason));

  const partial = parseChargeSignal(json({ status: "canceled", charged: true, partial: true, cost_cents: 12 }));
  check("partial + 金额 → partial_charge_confirmed", partial.outcome === "partial_charge_confirmed", partial.outcome);
  check("部分费用带金额", chargeHasAmount(partial) === true && partial.costCents === 12, JSON.stringify(partial));

  const full = parseChargeSignal(json({ status: "canceled", charged: true, cost_cents: 30 }));
  check("有金额 → full_charge_confirmed", full.outcome === "full_charge_confirmed", full.outcome);
  check("完整费用带金额", chargeHasAmount(full) === true && full.costCents === 30, JSON.stringify(full));

  const usageCost = parseChargeSignal(json({ usage: { cost_cents: 8 } }));
  check(
    "usage.cost_cents → 有费用",
    usageCost.outcome === "full_charge_confirmed" && usageCost.costCents === 8,
    JSON.stringify(usageCost),
  );

  const chargedNoAmount = parseChargeSignal(json({ charged: true }));
  check("charged=true 但无金额 → charge_unknown", chargedNoAmount.outcome === "charge_unknown", chargedNoAmount.outcome);

  const html = parseChargeSignal(Buffer.from("<html>ok</html>"));
  check("非 JSON → charge_unknown", html.outcome === "charge_unknown", html.outcome);

  const negative = parseChargeSignal(json({ cost_cents: -5 }));
  check("负数金额不采信 → charge_unknown", negative.outcome === "charge_unknown", negative.outcome);

  // ---- 币种 / 单位 / 最终性（正数金额） ----
  const usd = parseChargeSignal(json({ status: "canceled", charged: true, cost: 1.5, currency: "USD", unit: "yuan" }));
  check("美元金额 → charge_unknown（不做汇率换算）", usd.outcome === "charge_unknown" && /currency/.test(String(usd.reason)), JSON.stringify(usd));

  const noCurrency = parseChargeSignal(json({ status: "canceled", charged: true, cost: 12 }));
  check("有金额但币种未知 → charge_unknown", noCurrency.outcome === "charge_unknown", JSON.stringify(noCurrency));

  const unknownUnit = parseChargeSignal(json({ status: "canceled", charged: true, cost: 12, currency: "CNY", unit: "token" }));
  check("单位未知 → charge_unknown", unknownUnit.outcome === "charge_unknown" && /unit/.test(String(unknownUnit.reason)), JSON.stringify(unknownUnit));

  const yuan = parseChargeSignal(json({ status: "canceled", charged: true, cost: 0.12, currency: "CNY", unit: "yuan" }));
  check("人民币元按 100 换算成分", yuan.outcome === "full_charge_confirmed" && yuan.costCents === 12, JSON.stringify(yuan));
  check("换算后币种/单位为 CNY/cent", yuan.currency === "CNY" && yuan.unit === "cent", JSON.stringify(yuan));

  const nonFinal = parseChargeSignal(json({ status: "canceled", charged: true, cost_cents: 20, final: false }));
  check("金额未最终确定 → charge_unknown", nonFinal.outcome === "charge_unknown" && nonFinal.reason === "amount_not_final", JSON.stringify(nonFinal));
  check("未最终确定的金额不可结算", chargeHasAmount(nonFinal) === false);

  const decimalCents = parseChargeSignal(json({ status: "canceled", charged: true, cost_cents: 12.5 }));
  check("分字段出现小数 → 视为单位不可信", decimalCents.outcome === "charge_unknown", JSON.stringify(decimalCents));

  check("可结算金额必须是最新确定的人民币分", chargeHasAmount(full) === true && chargeHasAmount(nonFinal) === false);
}

console.log("\n[F2] 零费用闸门：缺任何一项都不能自动退款");
{
  // 完整可信的信号模板：渠道合同已验证 + 币种 CNY + 单位明确 + 明确 final
  const verified = { contractVerified: true, contractRef: "video_cancel_fee_query" };

  // 1) 未验证渠道：即使字段完整，也不能认定零费用
  const unverified = parseChargeSignal(
    json({ status: "canceled", charged: false, cost_cents: 0, currency: "CNY", unit: "cent", final: true }),
  );
  check("未验证渠道 + 完整零费用信号 → charge_unknown", unverified.outcome === "charge_unknown", unverified.outcome);
  check("未验证渠道原因为合同未验证", unverified.reason === "fee_contract_unverified", String(unverified.reason));
  check("未验证渠道不允许自动退款", chargeAllowsFullRefund(unverified) === false);

  // 2) 已验证渠道：字段完整 → 唯一允许的零费用结论
  const confirmed = parseChargeSignal(
    json({ status: "canceled", charged: false, cost_cents: 0, currency: "CNY", unit: "cent", final: true }),
    verified,
  );
  check("已验证渠道 + 完整零费用信号 → no_charge_confirmed", confirmed.outcome === "no_charge_confirmed", confirmed.outcome);
  check("零费用结论标记合同已验证", confirmed.contractVerified === true && confirmed.source === "provider", JSON.stringify(confirmed));
  check("零费用允许自动退款", chargeAllowsFullRefund(confirmed) === true);

  // 3) charged=false 但缺最终性
  const noFinal = parseChargeSignal(json({ status: "canceled", charged: false, currency: "CNY", unit: "cent" }), verified);
  check("charged=false 未声明 final → charge_unknown", noFinal.outcome === "charge_unknown" && noFinal.reason === "finality_unconfirmed", JSON.stringify(noFinal));
  check("缺最终性不允许自动退款", chargeAllowsFullRefund(noFinal) === false);

  // 4) charged=false 但缺币种（绝不默认 CNY）
  const noCur = parseChargeSignal(json({ status: "canceled", charged: false, final: true }), verified);
  check("charged=false 缺币种 → charge_unknown", noCur.outcome === "charge_unknown" && noCur.reason === "currency_missing", JSON.stringify(noCur));

  // 5) charged=false + USD
  const usdZero = parseChargeSignal(json({ status: "canceled", charged: false, currency: "USD", unit: "yuan", final: true }), verified);
  check("charged=false + USD → charge_unknown", usdZero.outcome === "charge_unknown" && /currency/.test(String(usdZero.reason)), JSON.stringify(usdZero));

  // 6) cost_cents=0 但币种未知
  const centsNoCur = parseChargeSignal(json({ status: "canceled", charged: true, cost_cents: 0, final: true }), verified);
  check("cost_cents=0 缺币种 → charge_unknown", centsNoCur.outcome === "charge_unknown" && centsNoCur.reason === "currency_missing", JSON.stringify(centsNoCur));

  // 7) cost_cents=0 + USD
  const centsUsd = parseChargeSignal(json({ status: "canceled", charged: true, cost_cents: 0, currency: "USD", final: true }), verified);
  check("cost_cents=0 + USD → charge_unknown", centsUsd.outcome === "charge_unknown", JSON.stringify(centsUsd));

  // 8) cost_cents=0 + CNY + final=true → 唯一允许的分字段零费用
  const centsOk = parseChargeSignal(json({ status: "canceled", charged: true, cost_cents: 0, currency: "CNY", final: true }), verified);
  check("cost_cents=0 + CNY + final → no_charge_confirmed", centsOk.outcome === "no_charge_confirmed", JSON.stringify(centsOk));

  // 9) cost: 0 但币种缺失
  const amountNoCur = parseChargeSignal(json({ status: "canceled", cost: 0, unit: "yuan", final: true }), verified);
  check("cost=0 缺币种 → charge_unknown", amountNoCur.outcome === "charge_unknown" && amountNoCur.reason === "currency_missing", JSON.stringify(amountNoCur));

  // 10) cost: 0 + USD
  const amountUsd = parseChargeSignal(json({ status: "canceled", cost: 0, currency: "USD", unit: "yuan", final: true }), verified);
  check("cost=0 + USD → charge_unknown", amountUsd.outcome === "charge_unknown" && /currency/.test(String(amountUsd.reason)), JSON.stringify(amountUsd));

  // 11) cost: 0 + final: false
  const amountNonFinal = parseChargeSignal(json({ status: "canceled", cost: 0, currency: "CNY", unit: "yuan", final: false }), verified);
  check("cost=0 + final=false → charge_unknown", amountNonFinal.outcome === "charge_unknown" && amountNonFinal.reason === "amount_not_final", JSON.stringify(amountNonFinal));

  // 12) cost: 0 未提供最终性
  const amountNoFinal = parseChargeSignal(json({ status: "canceled", cost: 0, currency: "CNY", unit: "yuan" }), verified);
  check("cost=0 未提供最终性 → charge_unknown", amountNoFinal.outcome === "charge_unknown" && amountNoFinal.reason === "finality_unconfirmed", JSON.stringify(amountNoFinal));
  check("未确认最终性的零费用不允许退款", chargeAllowsFullRefund(amountNoFinal) === false);

  // 13) cost: 0 + 币种单位齐全但缺单位
  const amountNoUnit = parseChargeSignal(json({ status: "canceled", cost: 0, currency: "CNY", final: true }), verified);
  check("cost=0 缺单位 → charge_unknown", amountNoUnit.outcome === "charge_unknown" && amountNoUnit.reason === "unit_missing", JSON.stringify(amountNoUnit));

  // 14) cost: 0 + CNY + yuan + final → 允许
  const amountOk = parseChargeSignal(json({ status: "canceled", cost: 0, currency: "CNY", unit: "yuan", final: true }), verified);
  check("cost=0 + CNY/yuan + final → no_charge_confirmed", amountOk.outcome === "no_charge_confirmed", JSON.stringify(amountOk));
  check("零费用金额为 0 分", amountOk.costCents === 0 && amountOk.unit === "cent", JSON.stringify(amountOk));

  // 15) billing.status=none + 完整信号
  const billingNone = parseChargeSignal(
    json({ billing: { status: "none", currency: "CNY", unit: "cent", final: true } }),
    verified,
  );
  check("billing.status=none + 完整信号 → no_charge_confirmed", billingNone.outcome === "no_charge_confirmed", JSON.stringify(billingNone));

  const billingNoneUnverified = parseChargeSignal(json({ billing: { status: "none", currency: "CNY", unit: "cent", final: true } }));
  check("billing.status=none 但合同未验证 → charge_unknown", billingNoneUnverified.outcome === "charge_unknown", JSON.stringify(billingNoneUnverified));

  // 16) 自相矛盾：charged=false 但同时给出正数金额
  const contradictory = parseChargeSignal(
    json({ status: "canceled", charged: false, cost_cents: 12, currency: "CNY", final: true }),
    verified,
  );
  check("charged=false 但金额为正 → charge_unknown", contradictory.outcome === "charge_unknown" && contradictory.reason === "contradictory_charge_fields", JSON.stringify(contradictory));

  // 17) 内部不变式：从未创建上游任务
  const internal = noUpstreamTaskCharge();
  check("无上游任务 → no_charge_confirmed（内部来源）", internal.outcome === "no_charge_confirmed" && internal.source === "internal_no_task", JSON.stringify(internal));
  check("内部来源允许退款但不标记合同已验证", chargeAllowsFullRefund(internal) === true && internal.contractVerified === false);
}

/* ------------------------------ 上游任务状态 ------------------------------ */

console.log("\n[P-STATE] 轮询状态映射");
{
  check("404 → missing", classifyProviderState(404, Buffer.alloc(0)) === "missing");
  check("200 succeeded → succeeded", classifyProviderState(200, json({ status: "succeeded" })) === "succeeded");
  check("200 completed → succeeded", classifyProviderState(200, json({ status: "completed" })) === "succeeded");
  check("200 failed → failed", classifyProviderState(200, json({ status: "failed" })) === "failed");
  check("200 canceled → failed", classifyProviderState(200, json({ status: "canceled" })) === "failed");
  check("200 processing → running", classifyProviderState(200, json({ status: "processing" })) === "running");
  check("200 无状态 → unknown", classifyProviderState(200, json({ id: "x" })) === "unknown");
  check("500 → unknown", classifyProviderState(500, Buffer.alloc(0)) === "unknown");
}

/* ------------------------------ 配置 ------------------------------ */

console.log("\n[G] 配置边界");
{
  const probe = (envValue, extra = {}) => {
    const code = `
      const { assertCriticalConfig, env } = await import(${JSON.stringify(pathToFileURL(resolve(ROOT, "src/env.ts")).href)});
      const problems = assertCriticalConfig();
      console.log(JSON.stringify({
        grace: env.video.admissionGraceSeconds,
        defaultGrace: env.video.admissionGraceDefault,
        invalid: env.video.admissionGraceInvalid,
        claimTimeout: env.idempotency.claimTimeoutSeconds,
        claimInvalid: env.idempotency.claimTimeoutInvalid,
        keyMax: env.idempotency.keyMaxLength,
        keyInvalid: env.idempotency.keyMaxLengthInvalid,
        buckets: env.review.ageBucketsHours,
        problems,
      }));
    `;
    const out = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        ...(envValue === null ? {} : { VIDEO_ADMISSION_GRACE_SECONDS: envValue }),
        ...extra,
      },
    });
    return JSON.parse(out.trim().split("\n").pop());
  };

  const unset = probe(null);
  check("未配置时使用推导默认值", unset.grace === unset.defaultGrace && unset.invalid === false, JSON.stringify(unset));
  check("默认宽限期不小于 300 秒", unset.defaultGrace >= 300, String(unset.defaultGrace));
  check("幂等占用超时默认不小于宽限期", unset.claimTimeout >= unset.defaultGrace, JSON.stringify(unset));
  check("Key 长度上限默认 128", unset.keyMax === 128, String(unset.keyMax));
  check("Review 年龄分桶默认 1/24/72", JSON.stringify(unset.buckets) === "[1,24,72]", JSON.stringify(unset.buckets));

  const okValue = probe("600");
  check("合法宽限期生效", okValue.grace === 600 && okValue.problems.length === 0, JSON.stringify(okValue));

  const tooSmall = probe("10");
  check(
    "过小宽限期拒绝启动",
    tooSmall.invalid === true && tooSmall.problems.some((p) => p.includes("VIDEO_ADMISSION_GRACE_SECONDS")),
    JSON.stringify(tooSmall),
  );

  const badClaim = probe(null, { IDEMPOTENCY_CLAIM_TIMEOUT_SECONDS: "5" });
  check(
    "过小幂等占用超时拒绝启动",
    badClaim.claimInvalid === true && badClaim.problems.some((p) => p.includes("IDEMPOTENCY_CLAIM_TIMEOUT_SECONDS")),
    JSON.stringify(badClaim),
  );

  const badKey = probe(null, { IDEMPOTENCY_KEY_MAX_LENGTH: "8" });
  check(
    "过小 Key 上限拒绝启动",
    badKey.keyInvalid === true && badKey.problems.some((p) => p.includes("IDEMPOTENCY_KEY_MAX_LENGTH")),
    JSON.stringify(badKey),
  );
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) console.log("失败项：\n  - " + failures.join("\n  - "));
process.exit(fail === 0 ? 0 : 1);
