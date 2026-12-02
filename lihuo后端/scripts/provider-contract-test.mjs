#!/usr/bin/env node
/**
 * Phase 5.3J：Provider 契约与资金安全验收。
 *
 * 三个核心验收标准（每条都有对应用例）：
 *   1. 未验证的 Provider 错误规则不能触发自动退款；
 *   2. 未知费用不能被当作零费用（币种/单位/最终性都不确定时只能 review）；
 *   3. 未经过真实验证的渠道不能标记为 verified（能力矩阵只认验证记录）。
 *
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/provider-contract-test.mjs --driver sqlite|postgres
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUN = process.argv.indexOf("--driver");
const DRIVER = RUN > 0 ? process.argv[RUN + 1] : "sqlite";
const PORT = Number(process.env.CONTRACT_PORT || (DRIVER === "postgres" ? 3302 : 3301));
const BASE = `http://127.0.0.1:${PORT}`;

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

/* ------------------------------ 环境 ------------------------------ */

let pgEnv = null;
let DIR = null;
if (DRIVER === "postgres") {
  const { PostgresTestEnv } = await import("./pg-test-env.mjs");
  pgEnv = new PostgresTestEnv({ port: Number(process.env.CONTRACT_PG_PORT || 55494) });
  await pgEnv.start();
  Object.assign(process.env, pgEnv.env);
} else {
  DIR = mkdtempSync(join(tmpdir(), "lihuo-contract-"));
  process.env.LIHUO_DB_DRIVER = "sqlite";
  process.env.LIHUO_DATA_DIR = DIR;
  process.env.LIHUO_DB_FILE = "contract.db";
}

const { execute, queryAll, queryOne } = await import("../src/dal/index.ts");
const billing = await import("../src/modules/billing.ts");

const server = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", join(ROOT, "src/index.ts")], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...(DRIVER === "postgres"
      ? { LIHUO_DB_DRIVER: "postgres", LIHUO_DB_AUTO_MIGRATE: "true", ...(pgEnv?.env ?? {}) }
      : { LIHUO_DB_DRIVER: "sqlite", LIHUO_DATA_DIR: DIR, LIHUO_DB_FILE: "contract.db" }),
    LIHUO_PORT: String(PORT),
    LIHUO_HOST: "127.0.0.1",
    LIHUO_LOG_LEVEL: "warn",
    LIHUO_PUBLIC_ORIGIN: BASE,
    LIHUO_CORS_ORIGINS: BASE,
    LIHUO_MOCK_GATEWAY: "true",
    LIHUO_CHANNEL_ALLOW_MOCK: "true",
    LIHUO_SEED_DEMO: "true",
    LIHUO_ADMIN_USERNAME: "admin",
    LIHUO_ADMIN_PASSWORD: "Admin-Passw0rd!",
    LIHUO_ADMIN_QUOTA_CENTS: "100000",
    LIHUO_PAYMENT_DRIVER: "mock",
    STORAGE_DRIVER: "local",
    LIHUO_DAILY_COST_CAP_CENTS: "0",
    LIHUO_RATE_LIMIT_PER_MINUTE: "100000",
    MAX_CONCURRENT_PER_USER: "50",
    VIDEO_CANCEL_TIMEOUT_MS: "1500",
    VIDEO_COMPENSATION_INTERVAL_SECONDS: "3600",
    REVIEW_ALERT_PENDING_THRESHOLD: "2",
    REVIEW_ALERT_MAX_WAIT_HOURS: "1",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let serverLog = "";
server.stdout.on("data", (c) => {
  serverLog += c.toString();
});
server.stderr.on("data", (c) => {
  serverLog += c.toString();
});

/* ------------------------------ HTTP ------------------------------ */

class Client {
  constructor() {
    this.cookies = new Map();
    this.csrf = "";
  }
  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  async raw(method, path, { body, headers = {} } = {}) {
    const init = { method, headers: { ...headers } };
    const cookie = this.cookieHeader();
    if (cookie) init.headers.cookie = cookie;
    if (this.csrf) init.headers["x-csrf-token"] = this.csrf;
    if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${BASE}${path}`, init);
    for (const item of res.headers.getSetCookie?.() ?? []) {
      const [pair] = item.split(";");
      const idx = pair.indexOf("=");
      const name = pair.slice(0, idx);
      const value = pair.slice(idx + 1);
      if (!value) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    if (this.cookies.has("lihuo_csrf")) this.csrf = this.cookies.get("lihuo_csrf");
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  }
  async init() {
    await this.raw("GET", "/api/auth/csrf");
    this.csrf = this.cookies.get("lihuo_csrf") ?? "";
    return this;
  }
  get(p, o) {
    return this.raw("GET", p, o);
  }
  post(p, b, o) {
    return this.raw("POST", p, { body: b, ...o });
  }
  patch(p, b, o) {
    return this.raw("PATCH", p, { body: b, ...o });
  }
}
const data = (res) => res.json?.data;

async function waitHealth(timeoutMs = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return true;
    } catch {
      /* 未就绪 */
    }
    await sleep(300);
  }
  return false;
}

/* ------------------------------ 辅助 ------------------------------ */

let admin = null;
let price = 0;

async function createChannel(label, providerOptions, priority = 200) {
  const res = await admin.post("/api/admin/channels", {
    name: `contract-${label}-${Date.now().toString(36)}`,
    providerType: "mock",
    providerOptions,
    priority,
    status: "disabled",
  });
  const id = data(res)?.id;
  if (!id) throw new Error(`创建渠道失败：${label} ${res.status} ${res.text.slice(0, 200)}`);
  const bind = await admin.post(`/api/admin/channels/${id}/models`, {
    modelId: "demo-video",
    providerModel: `mock-${label}`,
    supportsVideo: true,
  });
  if (bind.status !== 201) throw new Error(`绑定模型失败：${label}`);
  return id;
}

async function useChannel(channelId) {
  const items = data(await admin.get("/api/admin/channels"))?.items ?? [];
  for (const item of items) {
    const want = item.id === channelId ? "enabled" : "disabled";
    if (item.status !== want) await admin.patch(`/api/admin/channels/${item.id}`, { status: want });
  }
}

async function newUser(quotaCents = 100000) {
  const username = `ctr_${DRIVER}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const created = await admin.post("/api/admin/users", { username, password: "User-Passw0rd!", quotaCents });
  const userId = Number(data(created)?.id);
  const client = await new Client().init();
  await client.post("/api/auth/login", { username, password: "User-Passw0rd!" });
  return { userId, client };
}

const balanceOf = async (userId) => Number((await queryOne(`SELECT quota_cents AS q FROM users WHERE id = ?`, [userId]))?.q ?? 0);

const latestTask = (userId) =>
  queryOne(`SELECT * FROM tasks WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`, [userId]);

const usageOfTask = (taskId) =>
  queryOne(
    `SELECT u.* FROM usage_records u JOIN tasks t ON t.usage_record_id = u.id WHERE t.id = ? LIMIT 1`,
    [taskId],
  );

async function submit(client, prompt, key) {
  const headers = key ? { "idempotency-key": key } : {};
  return client.post("/api/generate/video-generations", { model: "demo-video", prompt }, { headers });
}

async function createRule(overrides = {}) {
  const res = await admin.post("/api/admin/provider-error-rules", {
    scope: "provider",
    providerType: "mock",
    statusMin: 400,
    statusMax: 400,
    errorType: "invalid_request_error",
    semantics: "not_accepted",
    note: "5.3J 测试规则",
    ...overrides,
  });
  return { res, id: data(res)?.id };
}

async function verifyRule(id, status = "verified", evidence) {
  return admin.post(`/api/admin/provider-error-rules/${id}/verify`, {
    status,
    evidence:
      evidence ??
      "Mock 适配器契约：error400 在创建任务前返回 invalid_request_error，未分配 provider task id（src/core/channel/providers/mock.ts）",
  });
}

/* ------------------------------ 用例 ------------------------------ */

async function ruleGatingScenarios(ch) {
  console.log("\n[R] 拒绝规则：未验证不得触发退款");

  // R1 没有任何规则：400 → unknown → review，不退款
  {
    await useChannel(ch.e400);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "无规则 400");
    check("无规则 400 返回 503 未知", res.status === 503 && res.json?.error?.code === "task_created_unknown", `${res.status}`);
    check("无规则不退款", (await balanceOf(u.userId)) === before - price, `${before} → ${await balanceOf(u.userId)}`);
    const task = await latestTask(u.userId);
    const usage = await usageOfTask(task.id);
    check("预扣转 review", usage?.status === "review", String(usage?.status));
  }

  // R2 规则存在但未验证：仍然 unknown
  let providerRuleId = null;
  {
    const { res, id } = await createRule({ statusMin: 400, statusMax: 400 });
    providerRuleId = id;
    check("新建规则默认 unverified", res.status === 201 && data(res)?.status === "unverified", `${res.status} ${JSON.stringify(data(res))}`);
    await useChannel(ch.e400);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const submitRes = await submit(u.client, "未验证规则 400");
    check("未验证规则不改变判定（503）", submitRes.status === 503, `${submitRes.status}`);
    check("未验证规则不触发退款", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
    const audits = await queryAll(`SELECT action FROM audit_logs WHERE action = 'video.rejection_rule_applied' AND target LIKE 'task:%'`);
    check("未应用任何拒绝规则", audits.length === 0, JSON.stringify(audits.length));

    // R3 验证后：同一请求变成 not_accepted → 退款
    const verified = await verifyRule(id);
    check("验证规则成功", verified.status === 200, `${verified.status} ${verified.text.slice(0, 120)}`);
    const u2 = await newUser();
    const before2 = await balanceOf(u2.userId);
    const accepted = await submit(u2.client, "已验证规则 400");
    check("已验证规则返回 400", accepted.status === 400, `${accepted.status} ${accepted.text.slice(0, 120)}`);
    check("已验证规则才退款", (await balanceOf(u2.userId)) === before2, `${before2} → ${await balanceOf(u2.userId)}`);
    const task2 = await latestTask(u2.userId);
    const applied = await queryAll(`SELECT detail FROM audit_logs WHERE action = 'video.rejection_rule_applied' AND target = ?`, [
      `task:${task2.id}`,
    ]);
    const detail = applied[0]?.detail ? JSON.parse(applied[0].detail) : null;
    check("审计记录命中规则", detail?.ruleId === id, JSON.stringify(detail));
  }

  // R4 渠道级规则覆盖 Provider 级规则
  {
    const { id: channelRuleId } = await createRule({
      scope: "channel",
      channelId: ch.e400,
      statusMin: 400,
      statusMax: 400,
      errorType: "invalid_request_error",
      semantics: "unknown",
    });
    await verifyRule(channelRuleId);
    await useChannel(ch.e400);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "渠道级规则覆盖");
    check("渠道级 unknown 覆盖 Provider 级 not_accepted（503）", res.status === 503, `${res.status}`);
    check("覆盖后不退款", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
    // 清理：停用渠道级规则，恢复后续用例的 Provider 级行为
    const disabled = await admin.post(`/api/admin/provider-error-rules/${channelRuleId}/verify`, { status: "disabled" });
    check("规则可以停用", disabled.status === 200, String(disabled.status));
  }

  // R5 停用 Provider 规则后回到 unknown
  {
    const disabled = await admin.post(`/api/admin/provider-error-rules/${providerRuleId}/verify`, { status: "disabled" });
    check("可以停用 Provider 规则", disabled.status === 200, String(disabled.status));
    await useChannel(ch.e400);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "停用规则");
    check("停用规则后回到 503", res.status === 503, `${res.status}`);
    check("停用规则后不退款", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
  }

  // R6 401 / 403 / 429 没有规则时一律 unknown
  for (const [label, channelId] of [
    ["401", ch.e401],
    ["403", ch.e403],
    ["429", ch.e429],
  ]) {
    await useChannel(channelId);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, `${label} 无规则`);
    check(`${label} 无规则 → 503 未知`, res.status === 503 && res.json?.error?.code === "task_created_unknown", `${res.status}`);
    check(`${label} 无规则 → 不退款`, (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
  }

  // R7 中转层错误即使有规则也不采信
  {
    const { id } = await createRule({ statusMin: 400, statusMax: 400, errorType: "new_api_error" });
    await verifyRule(id);
    await useChannel(ch.relay400);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "中转层 400 有规则");
    check("中转层错误仍按未知处理（503）", res.status === 503, `${res.status}`);
    check("中转层错误不退款", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
  }

  // R8 规则接口的入参校验
  {
    const badRange = await admin.post("/api/admin/provider-error-rules", {
      scope: "provider",
      providerType: "mock",
      statusMin: 500,
      statusMax: 400,
      semantics: "not_accepted",
    });
    check("非法区间被拒（400）", badRange.status === 400, String(badRange.status));
    const badProvider = await admin.post("/api/admin/provider-error-rules", {
      scope: "provider",
      providerType: "not-a-provider",
      statusMin: 400,
      statusMax: 400,
      semantics: "not_accepted",
    });
    check("非法 Provider 被拒（400）", badProvider.status === 400, String(badProvider.status));
    const { id } = await createRule({ statusMin: 418, statusMax: 418, errorType: "teapot" });
    const noEvidence = await admin.post(`/api/admin/provider-error-rules/${id}/verify`, { status: "verified", evidence: "短" });
    check("验证缺证据被拒（400）", noEvidence.status === 400 && noEvidence.json?.error?.code === "evidence_required", `${noEvidence.status}`);
    const list = await admin.get("/api/admin/provider-error-rules?providerType=mock");
    check("规则列表可用", list.status === 200 && Array.isArray(data(list)?.items), `${list.status}`);
    check("列表带验证状态统计", typeof data(list)?.hasVerifiedRejectionRules === "boolean", JSON.stringify(data(list)?.hasVerifiedRejectionRules));
    const user = await newUser();
    const forbidden = await user.client.get("/api/admin/provider-error-rules");
    check("普通用户无权查看规则（403）", forbidden.status === 403, String(forbidden.status));
  }
}

async function feeScenarios(ch) {
  console.log("\n[F] 费用币种 / 单位 / 最终性");

  // F1 非人民币：金额存在但不可结算
  {
    await useChannel(ch.usd);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    await submit(u.client, "美元费用");
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("美元费用 → charge_unknown", data(cancel)?.chargeOutcome === "charge_unknown", JSON.stringify(data(cancel)));
    check("币种不支持时不结算", data(cancel)?.moneyStatus === "review", JSON.stringify(data(cancel)));
    check("余额保持预扣", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
    const comp = await queryOne(`SELECT provider_result FROM task_compensations WHERE task_id = ?`, [task.id]);
    const result = comp?.provider_result ? JSON.parse(comp.provider_result) : null;
    check("补偿记录写明币种不支持", /currency/.test(String(result?.chargeEvidence ?? "")) || result?.chargeOutcome === "charge_unknown", JSON.stringify(result));
  }

  // F2 人民币元 → 换算成分并入账
  {
    await useChannel(ch.yuan);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    await submit(u.client, "人民币元");
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("人民币元被识别为可结算", data(cancel)?.chargeOutcome === "full_charge_confirmed", JSON.stringify(data(cancel)));
    check("按 12 分结算（0.12 元）", data(cancel)?.chargedCents === 12 && data(cancel)?.moneyStatus === "settled", JSON.stringify(data(cancel)));
    check("余额 = 预扣后 + (预扣-12)", (await balanceOf(u.userId)) === before - 12, `${before} → ${await balanceOf(u.userId)}`);
    const usage = await usageOfTask(task.id);
    check("流水金额为 12 分", Number(usage?.cost_cents) === 12, String(usage?.cost_cents));
  }

  // F3 金额未最终确定 → review
  {
    await useChannel(ch.nonfinal);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    await submit(u.client, "费用未定");
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("未最终确定 → charge_unknown", data(cancel)?.chargeOutcome === "charge_unknown", JSON.stringify(data(cancel)));
    check("未最终确定不结算", data(cancel)?.moneyStatus === "review", JSON.stringify(data(cancel)));
    check("余额未变", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
  }

  // F4 重复结算：条件迁移保证只入账一次
  {
    const u = await newUser();
    const rec = await billing.reserve({ userId: u.userId, cents: 100, model: "demo-video", endpoint: "fee-test" });
    await billing.settle(rec.recordId, { costCents: 30 });
    const second = await billing.settle(rec.recordId, { costCents: 90 });
    check("重复结算不改金额", Number((await queryOne(`SELECT cost_cents AS c FROM usage_records WHERE id = ?`, [rec.recordId]))?.c) === 30);
    check("重复结算返回当前余额", typeof second.balanceCents === "number");
    const refunded = await billing.refund(rec.recordId, "after_settled");
    check("已结算记录不可再退款", refunded === 0, String(refunded));
  }
}

async function contractMatrixScenarios(ch) {
  console.log("\n[V] 能力矩阵：未验证不得标记 verified");

  // V1 mock 渠道初始状态：适配器实现但未验证
  {
    const res = await admin.get(`/api/admin/channels/${ch.ok}/contract`);
    check("契约矩阵接口可用", res.status === 200, `${res.status}`);
    const caps = data(res)?.capabilities ?? [];
    check("覆盖 7 项能力", caps.length === 7, String(caps.length));
    const create = caps.find((c) => c.capability === "video_create");
    check("创建能力未验证 → not_tested", create?.level === "not_tested", JSON.stringify(create));
    const fee = caps.find((c) => c.capability === "video_fee_query");
    check("费用能力默认不是 verified", fee?.level !== "verified", JSON.stringify(fee));
    check("费用字段不可查询", data(res)?.fee?.queryable === false, JSON.stringify(data(res)?.fee));
  }

  // V2 记录验证后费用能力才变 verified
  {
    const verify = await admin.post(`/api/admin/channels/${ch.ok}/capabilities/video_fee_query/verify`, {
      status: "verified",
      evidence: "隔离环境实测：取消响应返回 cost_cents 字段，单位分、币种 CNY、final=true",
    });
    check("可记录费用能力验证", verify.status === 201, `${verify.status}`);
    const res = await admin.get(`/api/admin/channels/${ch.ok}/contract`);
    const fee = (data(res)?.capabilities ?? []).find((c) => c.capability === "video_fee_query");
    check("验证后费用能力为 verified", fee?.level === "verified", JSON.stringify(fee));
    check("费用可查询标记为 true", data(res)?.fee?.queryable === true, JSON.stringify(data(res)?.fee));
  }

  // V3 不支持的 Provider：anthropic 没有视频能力
  {
    const created = await admin.post("/api/admin/channels", {
      name: `contract-anthropic-${Date.now().toString(36)}`,
      providerType: "anthropic",
      baseUrl: "https://example.invalid",
      apiKey: "test-key-not-used",
      status: "disabled",
    });
    const id = data(created)?.id;
    check("可以创建非视频 Provider 渠道", created.status === 201 && Boolean(id), `${created.status} ${created.text.slice(0, 120)}`);
    const res = await admin.get(`/api/admin/channels/${id}/contract`);
    const caps = data(res)?.capabilities ?? [];
    const create = caps.find((c) => c.capability === "video_create");
    check("不支持的 Provider 标记 unsupported", create?.level === "unsupported", JSON.stringify(create));
    check("费用能力同样 unsupported", caps.find((c) => c.capability === "video_fee_query")?.level === "unsupported", JSON.stringify(caps));
  }

  // V4 声明幂等但未验证：不能重放
  {
    const res = await admin.get(`/api/admin/channels/${ch.declaredIdem}/contract`);
    const idem = (data(res)?.capabilities ?? []).find((c) => c.capability === "video_idempotent_create");
    check("声明幂等但未验证 → not_tested", idem?.level === "not_tested", JSON.stringify(idem));
  }
}

async function reviewOpsScenarios() {
  console.log("\n[S] Review 运营统计一致性");

  const u = await newUser(100000);
  const reasons = ["create_unconfirmed:create", "cancel_unconfirmed:unsupported", "persist_unconfirmed:failed"];
  for (let i = 0; i < 3; i += 1) {
    const rec = await billing.reserve({ userId: u.userId, cents: 10, model: "demo-video", endpoint: "ops-seed" });
    await execute(
      `UPDATE usage_records SET status = 'review', review_reason = ?, channel_id = ?, created_at = ? WHERE id = ?`,
      [reasons[i], i === 0 ? "ch_x" : "ch_y", Math.floor(Date.now() / 1000) - (i === 2 ? 7200 : 120), rec.recordId],
    );
  }

  const stats = data(await admin.get("/api/admin/usage-reviews/stats"));
  const dbPending = Number((await queryOne(`SELECT COUNT(*) AS n FROM usage_records WHERE status = 'review'`))?.n ?? 0);
  check("待处理数与数据库一致", stats.pending === dbPending, `${stats.pending} vs ${dbPending}`);

  const dbReason = await queryAll(
    `SELECT COALESCE(review_reason,'unknown') AS reason, COUNT(*) AS n FROM usage_records WHERE status='review' GROUP BY review_reason`,
  );
  const statsReason = new Map((stats.byReason ?? []).map((r) => [r.reason, r.count]));
  check(
    "按原因分组与数据库一致",
    dbReason.every((row) => statsReason.get(row.reason) === Number(row.n)),
    JSON.stringify([...statsReason.entries()]),
  );

  const dbOver1h = Number(
    (await queryOne(`SELECT COUNT(*) AS n FROM usage_records WHERE status='review' AND created_at <= ?`, [
      Math.floor(Date.now() / 1000) - 3600,
    ]))?.n ?? 0,
  );
  const bucket1h = (stats.ageBuckets ?? []).find((b) => b.overHours === 1)?.count;
  check("1 小时分桶与数据库一致", bucket1h === dbOver1h, `${bucket1h} vs ${dbOver1h}`);

  const dbOldest = Number((await queryOne(`SELECT MIN(created_at) AS t FROM usage_records WHERE status='review'`))?.t ?? 0);
  check("最长等待时间与数据库一致", Math.abs(stats.maxWaitSeconds - (Math.floor(Date.now() / 1000) - dbOldest)) <= 2, `${stats.maxWaitSeconds}`);

  check("历史未归因计数存在", typeof stats.handled?.unattributed === "number", JSON.stringify(stats.handled));

  // 告警只读：调用前后账务不变
  const before = await queryOne(`SELECT COUNT(*) AS n FROM usage_records WHERE status='review'`);
  const alerts = await admin.get("/api/admin/review-alerts");
  const after = await queryOne(`SELECT COUNT(*) AS n FROM usage_records WHERE status='review'`);
  check("告警接口返回结构正确", alerts.status === 200 && Array.isArray(data(alerts)?.alerts), `${alerts.status}`);
  check("告警不修改账务", Number(before?.n) === Number(after?.n), `${before?.n} vs ${after?.n}`);
  check("待处理超阈值触发告警", (data(alerts)?.alerts ?? []).some((a) => a.code === "review_pending_high"), JSON.stringify((data(alerts)?.alerts ?? []).map((a) => a.code)));

  // 重复处理：并发结算只有一次生效
  const target = (data(await admin.get("/api/admin/usage-reviews?status=review"))?.items ?? [])[0];
  const outcomes = await Promise.allSettled([
    billing.settleReviewed(target.id, { costCents: 5, note: "并发结算-1", operatorId: 1 }),
    billing.settleReviewed(target.id, { costCents: 5, note: "并发结算-2", operatorId: 1 }),
  ]);
  check("并发人工结算只有一次成功", outcomes.filter((o) => o.status === "fulfilled").length === 1, outcomes.map((o) => o.status).join(","));
  const afterSettle = data(await admin.get("/api/admin/usage-reviews/stats"));
  check("处理后再处理数量 -1", afterSettle.pending === stats.pending - 1, `${stats.pending} → ${afterSettle.pending}`);
  check("结算金额计入汇总", Number(afterSettle.handled.settledAmountCents) >= 5, JSON.stringify(afterSettle.handled));
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  if (!(await waitHealth())) {
    console.error("服务未能启动：\n" + serverLog.slice(-3000));
    process.exit(1);
  }
  console.log(`驱动：${DRIVER}`);

  admin = await new Client().init();
  const login = await admin.post("/api/auth/login", { username: "admin", password: "Admin-Passw0rd!" });
  check("管理员登录成功", login.status === 200, String(login.status));
  price = Number((await queryOne(`SELECT cents_per_call AS cents FROM generation_prices WHERE model = 'demo-video'`))?.cents ?? 0);
  check("demo-video 单价已配置", price > 0, String(price));

  const ch = {
    e400: await createChannel("e400", { mockCreateBehavior: "error400" }),
    e401: await createChannel("e401", { mockCreateBehavior: "auth_error" }),
    e403: await createChannel("e403", { mockCreateBehavior: "error403" }),
    e429: await createChannel("e429", { mockCreateBehavior: "error429" }),
    relay400: await createChannel("relay400", { mockCreateBehavior: "error400_relay" }),
    ok: await createChannel("ok", { mockCreateBehavior: "ok", mockPollBehavior: "poll_running" }),
    usd: await createChannel("usd", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_ok_usd", mockPollBehavior: "poll_running" }),
    yuan: await createChannel("yuan", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_ok_yuan", mockPollBehavior: "poll_running" }),
    nonfinal: await createChannel("nonfinal", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_ok_nonfinal", mockPollBehavior: "poll_running" }),
    declaredIdem: await createChannel("declaredIdem", { mockCreateBehavior: "ok", videoIdempotentCreate: true }),
  };
  check("测试渠道创建完成", Object.values(ch).every(Boolean), String(Object.keys(ch).length));

  await ruleGatingScenarios(ch);
  await feeScenarios(ch);
  await contractMatrixScenarios(ch);
  await reviewOpsScenarios();

  check("服务端无未捕获异常", !/UnhandledPromiseRejection|async_tx_conflict/.test(serverLog), serverLog.slice(-400));
}

try {
  await main();
} catch (error) {
  console.error("\n5.3J 契约测试异常：", error);
  fail += 1;
} finally {
  server.kill("SIGTERM");
  await sleep(500);
  try {
    server.kill("SIGKILL");
  } catch {
    /* 已退出 */
  }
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
    try {
      closeDb();
    } catch {
      /* 已关闭 */
    }
    try {
      rmSync(DIR, { recursive: true, force: true });
    } catch {
      /* Windows 句柄 */
    }
  }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) console.log("失败项：\n  - " + failures.join("\n  - "));
process.exit(fail === 0 ? 0 : 1);
