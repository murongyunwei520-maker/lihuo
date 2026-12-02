#!/usr/bin/env node
/**
 * Phase 5.3H：上游任务补偿与账务一致性专项测试。
 *
 * 覆盖三组行为：
 *   [C] 取消：成功退款 / 不支持 / 失败 / 超时 / 上游已完成 / 重复取消
 *   [K] 创建：明确失败 / 响应丢失（无幂等）/ 响应丢失（有幂等，重放恢复）/ 2xx 无 ID
 *   [P] 落库失败与崩溃恢复：取消结论决定钱怎么走 / 幂等重放恢复 / 明确拒绝退款
 *   [R] 补偿核对：多 Worker、与人工复核并发、上游缺失、余额一致性
 *
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/upstream-compensation-test.mjs --driver sqlite|postgres
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUN = process.argv.indexOf("--driver");
const DRIVER = RUN > 0 ? process.argv[RUN + 1] : "sqlite";
const PORT = Number(process.env.COMP_PORT || (DRIVER === "postgres" ? 3272 : 3271));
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
  pgEnv = new PostgresTestEnv({ port: Number(process.env.COMP_PG_PORT || 55491) });
  await pgEnv.start();
  Object.assign(process.env, pgEnv.env);
} else {
  DIR = mkdtempSync(join(tmpdir(), "lihuo-comp-"));
  process.env.LIHUO_DB_DRIVER = "sqlite";
  process.env.LIHUO_DATA_DIR = DIR;
  process.env.LIHUO_DB_FILE = "comp.db";
}

const { execute, queryOne, queryAll } = await import("../src/dal/index.ts");
const { seedMockNotAcceptedRule, seedFeeContractVerified } = await import("./lib/provider-rules.mjs");
const tasksMod = await import("../src/modules/tasks.ts");
const billing = await import("../src/modules/billing.ts");
const compensation = await import("../src/modules/task-compensation.ts");

const server = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", join(ROOT, "src/index.ts")], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...(DRIVER === "postgres"
      ? { LIHUO_DB_DRIVER: "postgres", LIHUO_DB_AUTO_MIGRATE: "true", ...(pgEnv?.env ?? {}) }
      : { LIHUO_DB_DRIVER: "sqlite", LIHUO_DATA_DIR: DIR, LIHUO_DB_FILE: "comp.db" }),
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
    MAX_CONCURRENT_PER_USER: "20",
    // 取消要快；补偿核对只在测试里手动跑，避免后台节奏干扰断言
    VIDEO_CANCEL_TIMEOUT_MS: "1500",
    VIDEO_COMPENSATION_INTERVAL_SECONDS: "3600",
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

/* ------------------------------ HTTP 客户端 ------------------------------ */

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

/* ------------------------------ 断言辅助 ------------------------------ */

let admin = null;
let price = 0;
const channelIds = [];
/** R3 故意制造的"本地已退款但上游已完成"账户：它的余额与流水本来就不守恒 */
const moneyRiskUserIds = [];

async function createChannel(label, providerOptions, priority = 200) {
  const res = await admin.post("/api/admin/channels", {
    name: `comp-${label}-${Date.now().toString(36)}`,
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
  if (bind.status !== 201) throw new Error(`绑定模型失败：${label} ${bind.status} ${bind.text.slice(0, 200)}`);
  channelIds.push(id);
  return id;
}

/** 只保留一个启用渠道：避免选路漂移导致断言不稳定 */
async function useChannel(channelId) {
  const items = data(await admin.get("/api/admin/channels"))?.items ?? [];
  for (const item of items) {
    const want = item.id === channelId ? "enabled" : "disabled";
    if (item.status !== want) await admin.patch(`/api/admin/channels/${item.id}`, { status: want });
  }
}

/** 记录一次幂等能力验证：只有 verified 才允许自动重放创建请求 */
async function verifyIdempotency(channelId, status = "verified") {
  const res = await admin.post(`/api/admin/channels/${channelId}/capabilities/video_idempotent_create/verify`, {
    status,
    evidence:
      status === "verified"
        ? "手工验证：同一 Idempotency-Key 连续两次 POST /v1/videos，返回同一 provider task id，且第二次带 idempotent_reuse=true"
        : "手工验证：同一 Idempotency-Key 重放返回了新的 task id，说明上游未去重",
    note: "5.3I 自动化测试",
  });
  return res;
}

async function newUser(quotaCents = 100000) {
  const username = `cmp_${DRIVER}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const created = await admin.post("/api/admin/users", { username, password: "User-Passw0rd!", quotaCents });
  const userId = data(created)?.id;
  const client = await new Client().init();
  await client.post("/api/auth/login", { username, password: "User-Passw0rd!" });
  return { userId: Number(userId), client, username };
}

const balanceOf = async (userId) =>
  Number((await queryOne(`SELECT quota_cents AS q FROM users WHERE id = ?`, [userId]))?.q ?? 0);

const usageRow = (recordId) => queryOne(`SELECT * FROM usage_records WHERE id = ?`, [recordId]);

const latestTask = (userId) =>
  queryOne(`SELECT * FROM tasks WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`, [userId]);

const compensationsOf = (taskId) =>
  queryAll(`SELECT * FROM task_compensations WHERE task_id = ? ORDER BY created_at`, [taskId]);

async function submit(client, prompt, headers = {}) {
  return client.post("/api/generate/video-generations", { model: "demo-video", prompt }, { headers });
}

/* ------------------------------ 用例 ------------------------------ */

async function cancelScenarios(ch) {
  console.log("\n[C] 取消结果决定账务");

  // C1 取消成功：上游确认停止 → 全额退款
  {
    await useChannel(ch.cancelOk);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "取消成功");
    check("创建任务 202", res.status === 202, `${res.status} ${res.text.slice(0, 120)}`);
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("取消接口 200", cancel.status === 200, `${cancel.status} ${cancel.text.slice(0, 120)}`);
    check("结论 cancelled", data(cancel)?.outcome === "cancelled", JSON.stringify(data(cancel)));
    check("账务为已退款", data(cancel)?.moneyStatus === "refunded", JSON.stringify(data(cancel)));
    check("余额全额退回", (await balanceOf(u.userId)) === before, `${before} → ${await balanceOf(u.userId)}`);
    const usage = await usageRow(task.usage_record_id);
    check("预扣状态 refunded", usage?.status === "refunded", JSON.stringify(usage?.status));
    const after = await queryOne(`SELECT status FROM tasks WHERE id = ?`, [task.id]);
    check("任务状态 canceled", after?.status === "canceled", JSON.stringify(after));
  }

  // C2 Provider 不支持取消 → review（不退款）
  {
    await useChannel(ch.cancelUnsupported);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "不支持取消");
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("不支持取消仍返回 200", cancel.status === 200, `${cancel.status}`);
    check("结论 unsupported", data(cancel)?.outcome === "unsupported", JSON.stringify(data(cancel)));
    check("账务转 review", data(cancel)?.moneyStatus === "review", JSON.stringify(data(cancel)));
    check("余额未被自动退回", (await balanceOf(u.userId)) === before - price, `${before} → ${await balanceOf(u.userId)}`);
    const usage = await usageRow(task.usage_record_id);
    check(
      "预扣状态 review 且原因可追溯",
      usage?.status === "review" && /cancel_unconfirmed:unsupported/.test(String(usage?.review_reason)),
      JSON.stringify([usage?.status, usage?.review_reason]),
    );
    const comps = await compensationsOf(task.id);
    check(
      "留下 cancel_unconfirmed 补偿",
      comps.length === 1 && comps[0].kind === "cancel_unconfirmed" && comps[0].provider_task_id === task.provider_task_id,
      JSON.stringify(comps.map((c) => [c.kind, c.status, c.provider_task_id])),
    );
  }

  // C3 取消请求失败（500）→ review
  {
    await useChannel(ch.cancelFail);
    const u = await newUser();
    const res = await submit(u.client, "取消失败");
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("取消失败结论 failed", data(cancel)?.outcome === "failed", JSON.stringify(data(cancel)));
    const usage = await usageRow(task.usage_record_id);
    check("取消失败转 review", usage?.status === "review", String(usage?.status));
    const audits = await queryAll(`SELECT action FROM audit_logs WHERE target = ?`, [`task:${task.id}`]);
    check("写入取消未确认审计", audits.some((a) => a.action === "video.cancel_unconfirmed"), JSON.stringify(audits.map((a) => a.action)));
  }

  // C4 取消超时 → unknown → review
  {
    await useChannel(ch.cancelTimeout);
    const u = await newUser();
    const res = await submit(u.client, "取消超时");
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("取消超时结论 unknown", data(cancel)?.outcome === "unknown", JSON.stringify(data(cancel)));
    const usage = await usageRow(task.usage_record_id);
    check("取消超时转 review", usage?.status === "review", String(usage?.status));
  }

  // C5 上游表示任务已完成 → 不得按失败退款
  {
    await useChannel(ch.cancelCompleted);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "已完成");
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("已完成结论 already_finished", data(cancel)?.outcome === "already_finished", JSON.stringify(data(cancel)));
    check("已完成不自动退款", data(cancel)?.moneyStatus === "review", JSON.stringify(data(cancel)));
    check("余额仍为预扣后金额", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
    const comps = await compensationsOf(task.id);
    const result = comps[0]?.provider_result ? JSON.parse(comps[0].provider_result) : null;
    check(
      "补偿里记录了上游最终状态",
      result?.cancelOutcome === "already_finished" && Boolean(result?.providerState),
      JSON.stringify(result),
    );
  }

  // C6 重复取消：只退一次
  {
    await useChannel(ch.cancelOk);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "重复取消");
    const task = await latestTask(u.userId);
    const first = await u.client.post(`/api/tasks/${task.id}/cancel`);
    const second = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("首次取消成功", first.status === 200, String(first.status));
    check("重复取消被拒（409）", second.status === 409, `${second.status} ${second.text.slice(0, 100)}`);
    check("余额只退一次", (await balanceOf(u.userId)) === before, `${before} → ${await balanceOf(u.userId)}`);
    const refunds = await queryAll(
      `SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'billing.review.refund' AND target = ?`,
      [`usage:${task.usage_record_id}`],
    );
    check("没有额外人工退款记录", Number(refunds[0]?.n ?? 0) === 0, JSON.stringify(refunds));
  }

  // C7 取消成功但费用未知 → 不得退款，转 review
  {
    await useChannel(ch.cancelOkUnknownCharge);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    await submit(u.client, "取消但费用未知");
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("取消成功但费用未知 → charge_unknown", data(cancel)?.chargeOutcome === "charge_unknown", JSON.stringify(data(cancel)));
    check("费用未知不自动退款", data(cancel)?.moneyStatus === "review", JSON.stringify(data(cancel)));
    check("余额保持预扣后金额", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
    const usage = await usageRow(task.usage_record_id);
    check("预扣转 review", usage?.status === "review", String(usage?.status));
  }

  // C8 取消成功 + 部分费用 → 按实际费用结算
  {
    await useChannel(ch.cancelPartial);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    await submit(u.client, "取消但产生部分费用");
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("部分费用被识别", data(cancel)?.chargeOutcome === "partial_charge_confirmed", JSON.stringify(data(cancel)));
    check("按实际费用结算", data(cancel)?.moneyStatus === "settled" && data(cancel)?.chargedCents === 12, JSON.stringify(data(cancel)));
    check("余额 = 预扣后 + (预扣-12)", (await balanceOf(u.userId)) === before - 12, `${before} → ${await balanceOf(u.userId)}`);
    const usage = await usageRow(task.usage_record_id);
    check("预扣状态 settled 且金额为 12", usage?.status === "settled" && Number(usage?.cost_cents) === 12, JSON.stringify([usage?.status, usage?.cost_cents]));
  }

  // C9 取消成功 + 完整费用 → 按实际费用结算（不退差额）
  {
    await useChannel(ch.cancelFull);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    await submit(u.client, "取消但全额计费");
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("完整费用被识别", data(cancel)?.chargeOutcome === "full_charge_confirmed", JSON.stringify(data(cancel)));
    check("按完整费用结算", data(cancel)?.moneyStatus === "settled" && data(cancel)?.chargedCents === 30, JSON.stringify(data(cancel)));
    check("余额保持预扣后金额", (await balanceOf(u.userId)) === before - price, `${before} → ${await balanceOf(u.userId)}`);
  }

  // C10 取消成功 + 明确无费用 → 自动全额退款（唯一允许的自动退款场景）
  {
    await useChannel(ch.cancelOk);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    await submit(u.client, "取消且确认免费");
    const task = await latestTask(u.userId);
    const cancel = await u.client.post(`/api/tasks/${task.id}/cancel`);
    check("明确无费用被识别", data(cancel)?.chargeOutcome === "no_charge_confirmed", JSON.stringify(data(cancel)));
    check("明确无费用才自动退款", data(cancel)?.moneyStatus === "refunded", JSON.stringify(data(cancel)));
    check("余额全额退回", (await balanceOf(u.userId)) === before, `${before} → ${await balanceOf(u.userId)}`);
  }

  /**
   * C11–C16 共用同一个用户：登录接口有 20 次/分钟的限流，
   * 每个用例单独注册会把整轮测试推过阈值（表现为后续用例 401）。
   * 余额按「每次操作前」重新读取，断言依然成立；taskId 一律取提交响应，
   * 不依赖「最后一条任务」的排序。
   */
  const zero = await newUser();
  const cancelWithZeroSignal = async (label) => {
    const before = await balanceOf(zero.userId);
    const created = await submit(zero.client, label);
    const taskId = data(created)?.taskId;
    const task = taskId ? await queryOne(`SELECT * FROM tasks WHERE id = ?`, [taskId]) : undefined;
    const cancel = taskId ? await zero.client.post(`/api/tasks/${taskId}/cancel`) : null;
    return { before, created, taskId, task, cancel };
  };

  // C11 零费用字段完整，但渠道费用合同未验证 → 只能 review（5.3J 修正的核心）
  {
    await useChannel(ch.cancelZeroUnverified);
    const r = await cancelWithZeroSignal("未验证渠道宣称免费");
    check("未验证渠道提交成功", r.created.status === 202, `${r.created.status} ${r.created.text.slice(0, 120)}`);
    check("未验证渠道零费用 → charge_unknown", data(r.cancel)?.chargeOutcome === "charge_unknown", JSON.stringify(data(r.cancel)));
    check("未验证渠道不自动退款", data(r.cancel)?.moneyStatus === "review", JSON.stringify(data(r.cancel)));
    check("余额保持预扣后金额", (await balanceOf(zero.userId)) === r.before - price, `${r.before} → ${await balanceOf(zero.userId)}`);
    const usage = await usageRow(r.task.usage_record_id);
    check("预扣转 review", usage?.status === "review", String(usage?.status));
    const comp = await queryOne(`SELECT provider_result FROM task_compensations WHERE task_id = ?`, [r.taskId]);
    const result = comp?.provider_result ? JSON.parse(comp.provider_result) : null;
    check("补偿记录写明合同未验证", String(result?.chargeReason ?? "") === "fee_contract_unverified", JSON.stringify(result));
  }

  // C12 合同已验证，但零费用是美元 → 不换算、不退款
  {
    await useChannel(ch.cancelZeroUsd);
    const r = await cancelWithZeroSignal("美元零费用");
    check("零费用 + USD → charge_unknown", data(r.cancel)?.chargeOutcome === "charge_unknown", JSON.stringify(data(r.cancel)));
    check("零费用 + USD 不退款", data(r.cancel)?.moneyStatus === "review", JSON.stringify(data(r.cancel)));
    check("余额未变", (await balanceOf(zero.userId)) === r.before - price, String(await balanceOf(zero.userId)));
  }

  // C13 合同已验证，但零费用缺币种 → 不得默认 CNY
  {
    await useChannel(ch.cancelZeroNoCurrency);
    const r = await cancelWithZeroSignal("缺币种零费用");
    check("零费用缺币种 → charge_unknown", data(r.cancel)?.chargeOutcome === "charge_unknown", JSON.stringify(data(r.cancel)));
    check("缺币种不退款", data(r.cancel)?.moneyStatus === "review", JSON.stringify(data(r.cancel)));
    check("余额未变", (await balanceOf(zero.userId)) === r.before - price, String(await balanceOf(zero.userId)));
    const comp = await queryOne(`SELECT provider_result FROM task_compensations WHERE task_id = ?`, [r.taskId]);
    const result = comp?.provider_result ? JSON.parse(comp.provider_result) : null;
    check("补偿记录写明币种缺失", String(result?.chargeReason ?? "") === "currency_missing", JSON.stringify(result));
  }

  // C14 合同已验证，但零费用声明 final=false → 金额还会变，不得退款
  {
    await useChannel(ch.cancelZeroNonFinal);
    const r = await cancelWithZeroSignal("未最终确定零费用");
    check("零费用 + final=false → charge_unknown", data(r.cancel)?.chargeOutcome === "charge_unknown", JSON.stringify(data(r.cancel)));
    check("final=false 不退款", data(r.cancel)?.moneyStatus === "review", JSON.stringify(data(r.cancel)));
    check("余额未变", (await balanceOf(zero.userId)) === r.before - price, String(await balanceOf(zero.userId)));
  }

  // C15 合同已验证，但零费用未声明最终性 → 不得当作已确认
  {
    await useChannel(ch.cancelZeroUnconfirmed);
    const r = await cancelWithZeroSignal("最终性未知零费用");
    check("零费用缺 final → charge_unknown", data(r.cancel)?.chargeOutcome === "charge_unknown", JSON.stringify(data(r.cancel)));
    check("最终性未知不退款", data(r.cancel)?.moneyStatus === "review", JSON.stringify(data(r.cancel)));
    check("余额未变", (await balanceOf(zero.userId)) === r.before - price, String(await balanceOf(zero.userId)));
  }

  // C16 合同已验证，但 cost_cents=0 缺币种 → 不得默认 CNY
  {
    await useChannel(ch.cancelZeroCentsNoCurrency);
    const r = await cancelWithZeroSignal("分字段零费用缺币种");
    check("cost_cents=0 缺币种 → charge_unknown", data(r.cancel)?.chargeOutcome === "charge_unknown", JSON.stringify(data(r.cancel)));
    check("cost_cents=0 缺币种不退款", data(r.cancel)?.moneyStatus === "review", JSON.stringify(data(r.cancel)));
    check("余额未变", (await balanceOf(zero.userId)) === r.before - price, String(await balanceOf(zero.userId)));
  }
}

async function createScenarios(ch) {
  console.log("\n[K] 创建结果未知不得直接退款");

  // K1 明确创建失败（4xx）→ 退款
  {
    await useChannel(ch.createRejected);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "参数错误");
    check("明确失败返回 4xx", res.status === 400, `${res.status} ${res.text.slice(0, 120)}`);
    check("明确失败已退款", (await balanceOf(u.userId)) === before, `${before} → ${await balanceOf(u.userId)}`);
    const task = await latestTask(u.userId);
    check(
      "任务标记为上游拒绝",
      task?.status === "failed" && String(task?.error_code).startsWith("provider_create_rejected"),
      JSON.stringify([task?.status, task?.error_code]),
    );
    const comps = await compensationsOf(task.id);
    check("明确失败不产生补偿", comps.length === 0, String(comps.length));
  }

  // K2 响应丢失 + 渠道不支持幂等 → 不退款、转 review、不重试
  {
    await useChannel(ch.createUnknownNoIdem);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "响应丢失");
    check("返回 503 且错误码明确", res.status === 503 && res.json?.error?.code === "task_created_unknown", `${res.status} ${res.text.slice(0, 160)}`);
    check("未自动退款", (await balanceOf(u.userId)) === before - price, `${before} → ${await balanceOf(u.userId)}`);
    const task = await latestTask(u.userId);
    const usage = await usageRow(task.usage_record_id);
    check("任务置失败（释放名额）", task?.status === "failed", JSON.stringify(task?.status));
    check("预扣转 review", usage?.status === "review" && /create_unconfirmed/.test(String(usage?.review_reason)), JSON.stringify([usage?.status, usage?.review_reason]));
    const comps = await compensationsOf(task.id);
    check(
      "补偿直接进人工队列（无上游 ID 无法自动核对）",
      comps.length === 1 && comps[0].kind === "create_unknown" && comps[0].status === "needs_attention",
      JSON.stringify(comps.map((c) => [c.kind, c.status])),
    );
    const attempts = await queryOne(
      `SELECT COUNT(*) AS n FROM route_decisions WHERE endpoint = 'video-generations' AND user_id = ?`,
      [u.userId],
    );
    check("不支持幂等时只尝试一次（不盲目重试）", Number(attempts?.n) === 1, String(attempts?.n));
    check("名额已释放", (await tasksMod.activeTaskCount(u.userId)) === 0, String(await tasksMod.activeTaskCount(u.userId)));
  }

  // K3 响应丢失 + 渠道已**验证**幂等 → 用同一个键重放并恢复
  {
    await useChannel(ch.createUnknownIdem);
    const verified = await verifyIdempotency(ch.createUnknownIdem);
    check("记录幂等能力验证", verified.status === 201 && data(verified)?.level === "verified", `${verified.status} ${verified.text.slice(0, 160)}`);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "幂等恢复");
    check("重放后恢复为 202", res.status === 202, `${res.status} ${res.text.slice(0, 160)}`);
    check("返回上游任务 ID", Boolean(data(res)?.providerTaskId), JSON.stringify(data(res)));
    check("预扣继续保持（任务在跑）", (await balanceOf(u.userId)) === before - price, `${before} → ${await balanceOf(u.userId)}`);
    const task = await latestTask(u.userId);
    check("任务处于 running", task?.status === "running" && Boolean(task?.provider_task_id), JSON.stringify([task?.status, task?.provider_task_id]));
    const attempts = await queryOne(
      `SELECT COUNT(*) AS n FROM route_decisions WHERE endpoint = 'video-generations' AND user_id = ?`,
      [u.userId],
    );
    check("恰好两次创建尝试（首次 + 一次重放）", Number(attempts?.n) === 2, String(attempts?.n));
    const audit = await queryAll(`SELECT action, detail FROM audit_logs WHERE target = ?`, [`task-idem:${tasksMod.createIdempotencyKey(task.id)}`]);
    const replay = audit.find((a) => a.action === "video.create_replay");
    const detail = replay?.detail ? JSON.parse(replay.detail) : null;
    check("审计记录重放命中同一任务", detail?.secondKind === "accepted" && detail?.reused === true, JSON.stringify(detail));
  }

  // K4 2xx 但没有任务 ID → 结果未知
  {
    await useChannel(ch.createNoId);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "没有任务ID");
    check("缺 ID 返回 503", res.status === 503 && res.json?.error?.code === "task_created_unknown", `${res.status} ${res.text.slice(0, 160)}`);
    check("缺 ID 不退款", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
    const task = await latestTask(u.userId);
    const usage = await usageRow(task.usage_record_id);
    check("缺 ID 转 review", usage?.status === "review", String(usage?.status));
  }
}

async function persistScenarios(ch) {
  console.log("\n[P] 上游已创建但本地落库失败");

  // P1 取消失败 → review（保留上游任务 ID）
  {
    await useChannel(ch.cancelFail);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const rec = await billing.reserve({ userId: u.userId, cents: price, model: "demo-video", endpoint: "video-generations" });
    const taskId = await tasksMod.admitTaskSlot({
      userId: u.userId,
      projectId: null,
      nodeId: null,
      modelId: "demo-video",
      requestJson: "{}",
      usageRecordId: rec.recordId,
    });
    const attempt = await tasksMod.handlePersistFailure({
      taskId,
      userId: u.userId,
      recordId: rec.recordId,
      modelId: "demo-video",
      requestId: null,
      providerTaskId: "vid_persist_1",
      providerRequestId: "req_1",
      channelId: ch.cancelFail,
      providerModel: "mock-cancelFail",
      providerType: "mock",
      idempotencyKey: tasksMod.createIdempotencyKey(taskId),
      cause: "test: local insert failed",
    });
    check("取消未确认", attempt.outcome === "failed", attempt.outcome);
    const task = await queryOne(`SELECT * FROM tasks WHERE id = ?`, [taskId]);
    check("任务失败并标注未确认", task?.status === "failed" && String(task?.error_code).startsWith("persist_unconfirmed"), JSON.stringify([task?.status, task?.error_code]));
    check("上游任务 ID 保留在任务结果里", /vid_persist_1/.test(String(task?.result)), String(task?.result));
    const usage = await usageRow(rec.recordId);
    check("预扣转 review 而非退款", usage?.status === "review", String(usage?.status));
    check("余额未被退回", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
    const comps = await compensationsOf(taskId);
    check(
      "补偿保留 providerTaskId / 请求 ID / 原因",
      comps.length === 1 &&
        comps[0].provider_task_id === "vid_persist_1" &&
        comps[0].provider_request_id === "req_1" &&
        /local insert failed/.test(String(comps[0].last_error)),
      JSON.stringify(comps[0] && { id: comps[0].provider_task_id, req: comps[0].provider_request_id, err: comps[0].last_error }),
    );
  }

  // P2 取消成功 → 允许全额退款
  {
    await useChannel(ch.cancelOk);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const rec = await billing.reserve({ userId: u.userId, cents: price, model: "demo-video", endpoint: "video-generations" });
    const taskId = await tasksMod.admitTaskSlot({
      userId: u.userId,
      projectId: null,
      nodeId: null,
      modelId: "demo-video",
      requestJson: "{}",
      usageRecordId: rec.recordId,
    });
    const attempt = await tasksMod.handlePersistFailure({
      taskId,
      userId: u.userId,
      recordId: rec.recordId,
      modelId: "demo-video",
      requestId: null,
      providerTaskId: "vid_persist_2",
      providerRequestId: null,
      channelId: ch.cancelOk,
      providerModel: "mock-cancelOk",
      providerType: "mock",
      idempotencyKey: tasksMod.createIdempotencyKey(taskId),
      cause: "test: local insert failed",
    });
    check("取消确认成功", attempt.outcome === "cancelled", attempt.outcome);
    check("落库失败但取消成功 → 全额退款", (await balanceOf(u.userId)) === before, `${before} → ${await balanceOf(u.userId)}`);
    const usage = await usageRow(rec.recordId);
    check("预扣已退款", usage?.status === "refunded", String(usage?.status));
  }

  // P3 取消成功但费用未知 → 落库失败也不能自动退款（5.3J 修正）
  {
    await useChannel(ch.cancelOkUnknownCharge);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const rec = await billing.reserve({ userId: u.userId, cents: price, model: "demo-video", endpoint: "video-generations" });
    const taskId = await tasksMod.admitTaskSlot({
      userId: u.userId,
      projectId: null,
      nodeId: null,
      modelId: "demo-video",
      requestJson: "{}",
      usageRecordId: rec.recordId,
    });
    const attempt = await tasksMod.handlePersistFailure({
      taskId,
      userId: u.userId,
      recordId: rec.recordId,
      modelId: "demo-video",
      requestId: null,
      providerTaskId: "vid_persist_3",
      providerRequestId: null,
      channelId: ch.cancelOkUnknownCharge,
      providerModel: "mock-cancelOkUnknown",
      providerType: "mock",
      idempotencyKey: tasksMod.createIdempotencyKey(taskId),
      cause: "test: local insert failed",
    });
    check("取消结论仍为 cancelled", attempt.outcome === "cancelled", attempt.outcome);
    check("但费用为 charge_unknown", attempt.charge.outcome === "charge_unknown", attempt.charge.outcome);
    check("取消成功但费用未知 → 不退款", (await balanceOf(u.userId)) === before - price, `${before} → ${await balanceOf(u.userId)}`);
    const usage = await usageRow(rec.recordId);
    check("预扣转 review", usage?.status === "review", String(usage?.status));
    const task = await queryOne(`SELECT status, error_code FROM tasks WHERE id = ?`, [taskId]);
    check(
      "任务标注费用未确认",
      task?.status === "failed" && String(task?.error_code).startsWith("persist_charge_unverified"),
      JSON.stringify(task),
    );
  }
}

async function reapScenarios(ch) {
  console.log("\n[D] 进程崩溃后的 creating 占位");

  const insertCreating = async (userId, recordId, ageSeconds, forcedId) => {
    const id = forcedId ?? `t_crash_${Math.random().toString(36).slice(2, 10)}`;
    await execute(
      `INSERT INTO tasks (id, user_id, type, model, status, request, attempts, usage_record_id, created_at)
       VALUES (?, ?, 'video', 'demo-video', 'creating', '{"prompt":"crash"}', 0, ?, ?)`,
      [id, userId, recordId, Math.floor(Date.now() / 1000) - ageSeconds],
    );
    return id;
  };

  // D1 幂等渠道 → 重放确认已创建 → 恢复任务（不退款）
  {
    await useChannel(ch.createUnknownIdem);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const rec = await billing.reserve({ userId: u.userId, cents: price, model: "demo-video", endpoint: "video-generations" });
    const taskId = `t_crash_${Math.random().toString(36).slice(2, 10)}`;
    const key = tasksMod.createIdempotencyKey(taskId);

    // 先让「上游」真的建好任务但响应丢失（模拟进程在写回 taskId 之前崩溃）
    const { createVideoTask } = await import("../src/core/channel/executor.ts");
    let timedOut = false;
    try {
      await createVideoTask({
        modelId: "demo-video",
        params: { prompt: "crash" },
        idempotencyKey: key,
        legacy: () => {
          throw new Error("legacy 不应该被调用");
        },
      });
    } catch {
      timedOut = true;
    }
    check("模拟上游已创建但响应丢失", timedOut, String(timedOut));

    const inserted = await insertCreating(u.userId, rec.recordId, 3600, taskId);
    const report = await tasksMod.reapAbandonedAdmissions();
    const task = await queryOne(`SELECT * FROM tasks WHERE id = ?`, [inserted]);
    check("重放恢复为 running", task?.status === "running" && Boolean(task?.provider_task_id), JSON.stringify([task?.status, task?.provider_task_id]));
    check("恢复计入报告", report.recovered >= 1, JSON.stringify(report));
    check("恢复后不退款", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
    const usage = await usageRow(rec.recordId);
    check("预扣保持 reserved", usage?.status === "reserved", String(usage?.status));
  }

  // D2 幂等渠道 + 上游明确拒绝 → 判定从未创建 → 退款
  {
    await useChannel(ch.createRejectedIdem);
    await verifyIdempotency(ch.createRejectedIdem);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const rec = await billing.reserve({ userId: u.userId, cents: price, model: "demo-video", endpoint: "video-generations" });
    const taskId = await insertCreating(u.userId, rec.recordId, 3600);
    await tasksMod.reapAbandonedAdmissions();
    const task = await queryOne(`SELECT * FROM tasks WHERE id = ?`, [taskId]);
    check("明确拒绝后才置失败", task?.status === "failed" && String(task?.error_code).startsWith("provider_create_rejected"), JSON.stringify([task?.status, task?.error_code]));
    check("明确未创建才退款", (await balanceOf(u.userId)) === before, `${before} → ${await balanceOf(u.userId)}`);
    const usage = await usageRow(rec.recordId);
    check("预扣 refunded", usage?.status === "refunded", String(usage?.status));
  }

  // D3 幂等渠道 + 仍然未知 → review
  {
    await useChannel(ch.createUnknownIdem);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const rec = await billing.reserve({ userId: u.userId, cents: price, model: "demo-video", endpoint: "video-generations" });
    // 先把渠道切成"创建超时"，让重放也拿不到确定答案
    await admin.patch(`/api/admin/channels/${ch.createUnknownIdem}`, {
      providerOptions: { mockCreateBehavior: "create_then_timeout", videoIdempotentCreate: true, mockPollBehavior: "poll_running" },
    });
    const taskId = await insertCreating(u.userId, rec.recordId, 3600);
    await tasksMod.reapAbandonedAdmissions();
    const usage = await usageRow(rec.recordId);
    check("重放后仍未知 → review", usage?.status === "review", String(usage?.status));
    check("仍未知不退款", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
    const comps = await compensationsOf(taskId);
    check("补偿记录进入人工队列", comps.length === 1 && comps[0].status === "needs_attention", JSON.stringify(comps.map((c) => c.status)));
    // 还原渠道行为，避免影响后续用例
    await admin.patch(`/api/admin/channels/${ch.createUnknownIdem}`, {
      providerOptions: { mockCreateBehavior: "create_then_timeout", videoIdempotentCreate: true },
    });
  }
}

async function reconcileScenarios(ch) {
  console.log("\n[R] 补偿核对与账务一致性");

  // R1 多个 Worker 同时核对同一条补偿：只执行一次
  {
    await useChannel(ch.pollRunning);
    const u = await newUser();
    const rec = await billing.reserve({ userId: u.userId, cents: price, model: "demo-video", endpoint: "video-generations" });
    const taskId = await tasksMod.admitTaskSlot({
      userId: u.userId,
      projectId: null,
      nodeId: null,
      modelId: "demo-video",
      requestJson: "{}",
      usageRecordId: rec.recordId,
    });
    await tasksMod.handlePersistFailure({
      taskId,
      userId: u.userId,
      recordId: rec.recordId,
      modelId: "demo-video",
      requestId: null,
      providerTaskId: "vid_reconcile_1",
      providerRequestId: null,
      channelId: ch.pollRunning,
      providerModel: "mock-pollRunning",
      providerType: "mock",
      idempotencyKey: tasksMod.createIdempotencyKey(taskId),
      cause: "test: reconcile",
    });
    const comp = (await compensationsOf(taskId))[0];
    await execute(`UPDATE task_compensations SET next_check_at = ? WHERE id = ?`, [Math.floor(Date.now() / 1000) - 1, comp.id]);

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => compensation.runCompensationPass({ owner: `w${i}`, actor: `w${i}` })),
    );
    const scanned = results.reduce((sum, r) => sum + r.scanned, 0);
    check("五路并发只认领一次", scanned === 1, `scanned=${scanned}`);
    const after = await compensation.getCompensation(comp.id);
    check("只增加一次尝试", Number(after?.attempts) === 1, String(after?.attempts));
    check("上游仍在跑 → 继续等待", after?.status === "pending", String(after?.status));
  }

  // R2 上游任务不存在 → 人工队列（不自动退款）
  {
    await useChannel(ch.pollMissing);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const rec = await billing.reserve({ userId: u.userId, cents: price, model: "demo-video", endpoint: "video-generations" });
    const taskId = await tasksMod.admitTaskSlot({
      userId: u.userId,
      projectId: null,
      nodeId: null,
      modelId: "demo-video",
      requestJson: "{}",
      usageRecordId: rec.recordId,
    });
    await tasksMod.handlePersistFailure({
      taskId,
      userId: u.userId,
      recordId: rec.recordId,
      modelId: "demo-video",
      requestId: null,
      providerTaskId: "vid_missing_1",
      providerRequestId: null,
      channelId: ch.pollMissing,
      providerModel: "mock-pollMissing",
      providerType: "mock",
      idempotencyKey: tasksMod.createIdempotencyKey(taskId),
      cause: "test: missing",
    });
    const comp = (await compensationsOf(taskId))[0];
    await execute(`UPDATE task_compensations SET next_check_at = ? WHERE id = ?`, [Math.floor(Date.now() / 1000) - 1, comp.id]);
    await compensation.runCompensationPass({ owner: "r2" });
    const after = await compensation.getCompensation(comp.id);
    const result = after?.provider_result ? JSON.parse(after.provider_result) : null;
    check("上游无此任务 → 人工队列", after?.status === "needs_attention", String(after?.status));
    check("证据里记录 missing", result?.state === "missing", JSON.stringify(result));
    check("核对器不动账", (await balanceOf(u.userId)) === before - price, String(await balanceOf(u.userId)));
    const usage = await usageRow(rec.recordId);
    check("预扣仍在 review 等人工", usage?.status === "review", String(usage?.status));
  }

  // R3 本地已退款但上游已完成 → 标记资金风险
  {
    await useChannel(ch.pollSucceeded);
    const u = await newUser();
    const rec = await billing.reserve({ userId: u.userId, cents: price, model: "demo-video", endpoint: "video-generations" });
    const taskId = await tasksMod.admitTaskSlot({
      userId: u.userId,
      projectId: null,
      nodeId: null,
      modelId: "demo-video",
      requestJson: "{}",
      usageRecordId: rec.recordId,
    });
    await tasksMod.handlePersistFailure({
      taskId,
      userId: u.userId,
      recordId: rec.recordId,
      modelId: "demo-video",
      requestId: null,
      providerTaskId: "vid_money_risk",
      providerRequestId: null,
      channelId: ch.pollSucceeded,
      providerModel: "mock-pollSucceeded",
      providerType: "mock",
      idempotencyKey: tasksMod.createIdempotencyKey(taskId),
      cause: "test: money risk",
    });
    // 人为制造「本地已退款」的历史状态，验证核对器能识别资金风险
    await execute(`UPDATE usage_records SET status = 'refunded', error = 'test_money_risk' WHERE id = ?`, [rec.recordId]);
    moneyRiskUserIds.push(u.userId);
    const comp = (await compensationsOf(taskId))[0];
    await execute(`UPDATE task_compensations SET next_check_at = ? WHERE id = ?`, [Math.floor(Date.now() / 1000) - 1, comp.id]);
    await compensation.runCompensationPass({ owner: "r3" });
    const after = await compensation.getCompensation(comp.id);
    const result = after?.provider_result ? JSON.parse(after.provider_result) : null;
    check("上游已完成被识别", result?.state === "succeeded", JSON.stringify(result));
    check("标记资金风险", result?.moneyRisk === true, JSON.stringify(result));
    const audits = await queryAll(`SELECT action FROM audit_logs WHERE target = ?`, [`compensation:${comp.id}`]);
    check("写入资金风险审计", audits.some((a) => a.action === "compensation.money_risk"), JSON.stringify(audits.map((a) => a.action)));
  }

  // R4 补偿与人工退款并发：不重复退款
  {
    await useChannel(ch.pollSucceeded);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const rec = await billing.reserve({ userId: u.userId, cents: price, model: "demo-video", endpoint: "video-generations" });
    await billing.markUsageReview(rec.recordId, "test_concurrent_review");
    const taskId = await tasksMod.admitTaskSlot({
      userId: u.userId,
      projectId: null,
      nodeId: null,
      modelId: "demo-video",
      requestJson: "{}",
      usageRecordId: rec.recordId,
    });
    await tasksMod.handlePersistFailure({
      taskId,
      userId: u.userId,
      recordId: rec.recordId,
      modelId: "demo-video",
      requestId: null,
      providerTaskId: "vid_concurrent",
      providerRequestId: null,
      channelId: ch.pollSucceeded,
      providerModel: "mock-pollSucceeded",
      providerType: "mock",
      idempotencyKey: tasksMod.createIdempotencyKey(taskId),
      cause: "test: concurrent",
    });
    const comp = (await compensationsOf(taskId))[0];
    await execute(`UPDATE task_compensations SET next_check_at = ? WHERE id = ?`, [Math.floor(Date.now() / 1000) - 1, comp.id]);

    const outcomes = await Promise.allSettled([
      compensation.runCompensationPass({ owner: "r4" }),
      billing.refundReviewed(rec.recordId, { note: "人工核对后退款", operatorId: 1 }),
      billing.refundReviewed(rec.recordId, { note: "重复提交", operatorId: 1 }),
    ]);
    const refundOk = outcomes.filter((o) => o.status === "fulfilled").length;
    check("三次并发只有一次真正退款", refundOk === 2, `fulfilled=${refundOk}`);
    check("余额只恢复一次", (await balanceOf(u.userId)) === before, `${before} → ${await balanceOf(u.userId)}`);
    const usage = await usageRow(rec.recordId);
    check("预扣状态 refunded", usage?.status === "refunded", String(usage?.status));
  }

  // R5 管理端可以查到补偿记录
  {
    const res = await admin.get("/api/admin/task-compensations?status=needs_attention&limit=50");
    check("补偿列表接口可用", res.status === 200, `${res.status} ${res.text.slice(0, 100)}`);
    const items = data(res)?.items ?? [];
    check("列表包含需要人工的记录", items.length >= 1, String(items.length));
    check(
      "列表字段可用于人工核对",
      items.every((i) => typeof i.kind === "string" && typeof i.usageRecordId === "number" || i.usageRecordId === null),
      JSON.stringify(items[0] ?? null),
    );
  }

  // R6 余额 + 预扣 + review 的守恒关系
  {
    const rows = await queryAll(
      `SELECT u.id,
              u.quota_cents AS balance,
              COALESCE((SELECT SUM(CASE WHEN r.status IN ('reserved','review') THEN r.reserved_cents ELSE 0 END)
                          FROM usage_records r WHERE r.user_id = u.id), 0) AS held,
              COALESCE((SELECT SUM(CASE WHEN r.status = 'settled' THEN r.cost_cents ELSE 0 END)
                          FROM usage_records r WHERE r.user_id = u.id), 0) AS spent
         FROM users u WHERE u.username LIKE 'cmp_%'`,
    );
    const broken = rows.filter(
      (r) => !moneyRiskUserIds.includes(Number(r.id)) && Number(r.balance) + Number(r.held) + Number(r.spent) !== 100000,
    );
    check("每个用户 余额 + 冻结 + 已花费 = 初始额度", broken.length === 0, JSON.stringify(broken.slice(0, 3)));
    check("参与校验的账户数量足够", rows.length - moneyRiskUserIds.length >= 8, String(rows.length));
  }
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  const healthy = await waitHealth();
  if (!healthy) {
    console.error("服务未能启动：\n" + serverLog.slice(-3000));
    process.exit(1);
  }
  console.log(`驱动：${DRIVER}`);

  admin = await new Client().init();
  const login = await admin.post("/api/auth/login", { username: "admin", password: "Admin-Passw0rd!" });
  check("管理员登录成功", login.status === 200, String(login.status));

  // Phase 5.3J：4xx 自动退款必须依赖已验证的 Provider 规则
  const rule = await seedMockNotAcceptedRule(admin);
  check("已写入并验证 mock 拒绝规则", rule.verified, `${rule.createStatus}/${rule.verifyStatus}`);

  price = Number(
    (await queryOne(`SELECT cents_per_call AS cents FROM generation_prices WHERE model = 'demo-video'`))?.cents ?? 0,
  );
  check("demo-video 单价已配置", price > 0, String(price));

  const ch = {
    cancelOk: await createChannel("cancelOk", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_ok_no_charge", mockPollBehavior: "poll_running" }),
    cancelUnsupported: await createChannel("cancelUnsupported", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_unsupported", mockPollBehavior: "poll_running" }),
    cancelFail: await createChannel("cancelFail", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_fail", mockPollBehavior: "poll_running" }),
    cancelTimeout: await createChannel("cancelTimeout", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_timeout", mockPollBehavior: "poll_running" }),
    cancelCompleted: await createChannel("cancelCompleted", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_completed", mockPollBehavior: "poll_running" }),
    createRejected: await createChannel("createRejected", { mockCreateBehavior: "error400" }),
    createUnknownNoIdem: await createChannel("createUnknownNoIdem", { mockCreateBehavior: "create_then_timeout" }),
    createUnknownIdem: await createChannel("createUnknownIdem", { mockCreateBehavior: "create_then_timeout", videoIdempotentCreate: true }),
    createNoId: await createChannel("createNoId", { mockCreateBehavior: "no_id" }),
    createRejectedIdem: await createChannel("createRejectedIdem", { mockCreateBehavior: "error400", videoIdempotentCreate: true }),
    pollRunning: await createChannel("pollRunning", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_fail", mockPollBehavior: "poll_running" }),
    pollMissing: await createChannel("pollMissing", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_fail", mockPollBehavior: "poll_missing" }),
    pollSucceeded: await createChannel("pollSucceeded", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_fail", mockPollBehavior: "poll_succeeded" }),
    cancelOkUnknownCharge: await createChannel("cancelOkUnknown", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_ok", mockPollBehavior: "poll_running" }),
    cancelZeroUnverified: await createChannel("cancelZeroUnverified", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_ok_no_charge", mockPollBehavior: "poll_running" }),
    cancelZeroUsd: await createChannel("cancelZeroUsd", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_zero_usd", mockPollBehavior: "poll_running" }),
    cancelZeroNoCurrency: await createChannel("cancelZeroNoCurrency", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_zero_no_currency", mockPollBehavior: "poll_running" }),
    cancelZeroNonFinal: await createChannel("cancelZeroNonFinal", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_zero_nonfinal", mockPollBehavior: "poll_running" }),
    cancelZeroUnconfirmed: await createChannel("cancelZeroUnconfirmed", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_zero_unconfirmed", mockPollBehavior: "poll_running" }),
    cancelZeroCentsNoCurrency: await createChannel("cancelZeroCentsNoCurrency", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_zero_cents_no_currency", mockPollBehavior: "poll_running" }),
    cancelPartial: await createChannel("cancelPartial", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_ok_partial", mockPollBehavior: "poll_running" }),
    cancelFull: await createChannel("cancelFull", { mockCreateBehavior: "ok", mockCancelBehavior: "cancel_ok_full", mockPollBehavior: "poll_running" }),
  };
  check("测试渠道全部创建完成", Object.values(ch).every(Boolean), String(Object.keys(ch).length));

  // Phase 5.3J 修正：零费用自动退款必须先验证渠道费用合同。
  // 这里只给 cancelOk 登记；cancelZeroUnverified 故意不登记，用于验证「未验证只能 review」。
  const feeContract = await seedFeeContractVerified(admin, ch.cancelOk);
  check("已登记 cancelOk 费用合同", feeContract.verified && feeContract.level === "verified", JSON.stringify(feeContract));
  for (const id of [
    ch.cancelOkUnknownCharge,
    ch.cancelZeroUsd,
    ch.cancelZeroNoCurrency,
    ch.cancelZeroNonFinal,
    ch.cancelZeroUnconfirmed,
    ch.cancelZeroCentsNoCurrency,
  ]) {
    const seeded = await seedFeeContractVerified(admin, id);
    check(`已登记费用合同：${id.slice(0, 20)}`, seeded.verified, JSON.stringify(seeded));
  }

  await cancelScenarios(ch);
  await createScenarios(ch);
  await persistScenarios(ch);
  await reapScenarios(ch);
  await reconcileScenarios(ch);

  check("服务端无未捕获异常", !/UnhandledPromiseRejection|async_tx_conflict/.test(serverLog), serverLog.slice(-500));
}

try {
  await main();
} catch (error) {
  console.error("\n5.3H 专项测试异常：", error);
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
