#!/usr/bin/env node
/**
 * Phase 5.3I：客户端请求幂等 + 受理状态判定 + 能力验证 + Review 运营统计。
 *
 * 覆盖需求第九节的分组：
 *   [I] 客户端幂等：同键同参 / 同键不同参 / 同键并发 / 不同用户 / 跨接口 / 键格式 / 崩溃恢复
 *   [A] 受理判定：JSON 500 但上游已创建 / 中转层 400 / declared 不重放
 *   [V] 能力验证：unknown → declared → verified，证据校验与权限
 *   [S] Review 统计与告警：口径、阈值、权限、筛选
 *
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/idempotency-billing-safety-test.mjs --driver sqlite|postgres
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUN = process.argv.indexOf("--driver");
const DRIVER = RUN > 0 ? process.argv[RUN + 1] : "sqlite";
const PORT = Number(process.env.IDEM_PORT || (DRIVER === "postgres" ? 3292 : 3291));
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
  pgEnv = new PostgresTestEnv({ port: Number(process.env.IDEM_PG_PORT || 55493) });
  await pgEnv.start();
  Object.assign(process.env, pgEnv.env);
} else {
  DIR = mkdtempSync(join(tmpdir(), "lihuo-idem-"));
  process.env.LIHUO_DB_DRIVER = "sqlite";
  process.env.LIHUO_DATA_DIR = DIR;
  process.env.LIHUO_DB_FILE = "idem.db";
}

const { execute, queryAll, queryOne } = await import("../src/dal/index.ts");
const { seedMockNotAcceptedRule } = await import("./lib/provider-rules.mjs");

const server = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", join(ROOT, "src/index.ts")], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...(DRIVER === "postgres"
      ? { LIHUO_DB_DRIVER: "postgres", LIHUO_DB_AUTO_MIGRATE: "true", ...(pgEnv?.env ?? {}) }
      : { LIHUO_DB_DRIVER: "sqlite", LIHUO_DATA_DIR: DIR, LIHUO_DB_FILE: "idem.db" }),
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
    // 阈值调到很小，便于在测试里触发告警
    REVIEW_ALERT_PENDING_THRESHOLD: "1",
    REVIEW_ALERT_MAX_WAIT_HOURS: "1",
    REVIEW_AGE_BUCKETS_HOURS: "1,24,72",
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

/* ------------------------------ 辅助 ------------------------------ */

let admin = null;
let price = 0;

async function createChannel(label, providerOptions, priority = 200) {
  const res = await admin.post("/api/admin/channels", {
    name: `idem-${label}-${Date.now().toString(36)}`,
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
  if (bind.status !== 201) throw new Error(`绑定模型失败：${label} ${bind.status}`);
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
  const username = `idem_${DRIVER}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const created = await admin.post("/api/admin/users", { username, password: "User-Passw0rd!", quotaCents });
  const userId = Number(data(created)?.id);
  const client = await new Client().init();
  await client.post("/api/auth/login", { username, password: "User-Passw0rd!" });
  return { userId, client, username };
}

const balanceOf = async (userId) => Number((await queryOne(`SELECT quota_cents AS q FROM users WHERE id = ?`, [userId]))?.q ?? 0);

const latestTask = (userId) =>
  queryOne(`SELECT * FROM tasks WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`, [userId]);

const taskCount = async (userId) =>
  Number((await queryOne(`SELECT COUNT(*) AS n FROM tasks WHERE user_id = ?`, [userId]))?.n ?? 0);

const recordOf = (userId, key, endpoint = "video-generations") =>
  queryOne(`SELECT * FROM request_idempotency WHERE user_id = ? AND endpoint = ? AND idempotency_key = ?`, [
    userId,
    endpoint,
    key,
  ]);

async function submit(client, prompt, key, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (key) headers["idempotency-key"] = key;
  return client.post("/api/generate/video-generations", { model: "demo-video", prompt }, { headers });
}

const newKey = (prefix) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/* ------------------------------ 用例 ------------------------------ */

async function idempotencyScenarios(ch) {
  console.log("\n[I] 客户端请求幂等");

  // I1 同键同参：返回原任务，只扣一次钱
  {
    await useChannel(ch.ok);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const key = newKey("same");
    const first = await submit(u.client, "同一请求", key);
    check("首次创建 202", first.status === 202, `${first.status} ${first.text.slice(0, 120)}`);
    const second = await submit(u.client, "同一请求", key);
    check("同键重试 202", second.status === 202, `${second.status} ${second.text.slice(0, 120)}`);
    check("返回同一个 taskId", data(second)?.taskId === data(first)?.taskId, `${data(second)?.taskId} vs ${data(first)?.taskId}`);
    check("标记 replayed", data(second)?.replayed === true, JSON.stringify(data(second)));
    check("只创建了一个任务", (await taskCount(u.userId)) === 1, String(await taskCount(u.userId)));
    check("只扣了一次钱", (await balanceOf(u.userId)) === before - price, `${before} → ${await balanceOf(u.userId)}`);
    const rec = await recordOf(u.userId, key);
    check("幂等记录为 accepted", rec?.status === "accepted" && rec?.acceptance === "accepted", JSON.stringify([rec?.status, rec?.acceptance]));
  }

  // I2 同键不同参：409
  {
    await useChannel(ch.ok);
    const u = await newUser();
    const key = newKey("conflict");
    const first = await submit(u.client, "参数 A", key);
    check("首次成功", first.status === 202, String(first.status));
    const conflict = await submit(u.client, "参数 B", key);
    check("同键不同参 409", conflict.status === 409 && conflict.json?.error?.code === "idempotency_key_reused", `${conflict.status} ${conflict.text.slice(0, 120)}`);
    check("冲突时不创建第二个任务", (await taskCount(u.userId)) === 1, String(await taskCount(u.userId)));
  }

  // I3 同键并发：只创建一个任务
  {
    await useChannel(ch.ok);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const key = newKey("burst");
    const burst = await Promise.all(Array.from({ length: 8 }, () => submit(u.client, "并发的同一请求", key)));
    const accepted = burst.filter((r) => r.status === 202);
    const inProgress = burst.filter((r) => r.status === 409 && r.json?.error?.code === "request_in_progress");
    check("全部请求都有明确结果", accepted.length + inProgress.length === 8, burst.map((r) => r.status).join(","));
    check("至少一个 202", accepted.length >= 1, String(accepted.length));
    check("并发下只创建一个任务", (await taskCount(u.userId)) === 1, String(await taskCount(u.userId)));
    check("并发下只扣一次钱", (await balanceOf(u.userId)) === before - price, `${before} → ${await balanceOf(u.userId)}`);
    const sameTask = new Set(accepted.map((r) => data(r)?.taskId));
    check("所有 202 指向同一任务", sameTask.size === 1, JSON.stringify([...sameTask]));
  }

  // I4 不同用户同键：互不冲突
  {
    await useChannel(ch.ok);
    const a = await newUser();
    const b = await newUser();
    const key = newKey("cross-user");
    const ra = await submit(a.client, "用户 A", key);
    const rb = await submit(b.client, "用户 B", key);
    check("不同用户同键都能创建", ra.status === 202 && rb.status === 202, `${ra.status}/${rb.status}`);
    check("两个用户的任务不同", data(ra)?.taskId !== data(rb)?.taskId, `${data(ra)?.taskId} / ${data(rb)?.taskId}`);
  }

  // I5 不同接口不共享：同键可在另一个 endpoint 独立存在
  {
    const u = await newUser();
    const key = newKey("scope");
    await submit(u.client, "作用域测试", key);
    const other = await execute(
      `INSERT INTO request_idempotency
         (id, user_id, endpoint, idempotency_key, fingerprint, status, attempts, created_at, updated_at)
       VALUES (?, ?, 'chat', ?, 'fp', 'accepted', 1, ?, ?)`,
      [`idem_test_${Math.random().toString(36).slice(2, 10)}`, u.userId, key, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000)],
    );
    check("同键在另一个接口可以独立存在", other.affectedRows === 1, String(other.affectedRows));
  }

  // I6 Key 格式校验
  {
    const u = await newUser();
    const short = await submit(u.client, "短键", "short");
    check("过短 Key 被拒（400）", short.status === 400 && short.json?.error?.code === "invalid_idempotency_key", `${short.status} ${short.text.slice(0, 100)}`);
    const bad = await submit(u.client, "非法字符", "bad key with spaces!!");
    check("非法字符被拒（400）", bad.status === 400 && bad.json?.error?.code === "invalid_idempotency_key", `${bad.status}`);
    const long = await submit(u.client, "超长键", "a".repeat(200));
    check("超长 Key 被拒（400）", long.status === 400 && long.json?.error?.code === "invalid_idempotency_key", `${long.status}`);
    check("非法 Key 不产生任务", (await taskCount(u.userId)) === 0, String(await taskCount(u.userId)));
  }

  // I7 处理中：返回 409 request_in_progress
  {
    await useChannel(ch.ok);
    const u = await newUser();
    const key = newKey("inflight");
    await submit(u.client, "处理中", key);
    await execute(`UPDATE request_idempotency SET status = 'creating', updated_at = ? WHERE user_id = ? AND idempotency_key = ?`, [
      Math.floor(Date.now() / 1000),
      u.userId,
      key,
    ]);
    const res = await submit(u.client, "处理中", key);
    check("处理中重试 409", res.status === 409 && res.json?.error?.code === "request_in_progress", `${res.status} ${res.text.slice(0, 120)}`);
    check("处理中不创建新任务", (await taskCount(u.userId)) === 1, String(await taskCount(u.userId)));
  }

  // I8 崩溃恢复：creating + 已有 task_id + 过期 → unknown，不重新创建
  {
    await useChannel(ch.ok);
    const u = await newUser();
    const key = newKey("crash-task");
    const first = await submit(u.client, "崩溃已建任务", key);
    const taskId = data(first)?.taskId;
    await execute(
      `UPDATE request_idempotency SET status = 'creating', updated_at = ? WHERE user_id = ? AND idempotency_key = ?`,
      [Math.floor(Date.now() / 1000) - 7200, u.userId, key],
    );
    const retry = await submit(u.client, "崩溃已建任务", key);
    check(
      "崩溃后同键重试返回结果未知（503）",
      retry.status === 503 && retry.json?.error?.code === "task_created_unknown",
      `${retry.status} ${retry.text.slice(0, 140)}`,
    );
    check("重试指向原任务", retry.json?.error?.details?.taskId === taskId, JSON.stringify(retry.json?.error?.details));
    check("没有创建第二个任务", (await taskCount(u.userId)) === 1, String(await taskCount(u.userId)));
    const rec = await recordOf(u.userId, key);
    check("记录收敛为 unknown", rec?.status === "unknown" && rec?.unknown_reason === "claim_timeout_with_task", JSON.stringify([rec?.status, rec?.unknown_reason]));
  }

  // I9 崩溃恢复：creating 但无 task_id + 过期 → 可安全重新占用
  {
    await useChannel(ch.ok);
    const u = await newUser();
    const key = newKey("crash-notask");
    // 先制造一条「本地拒绝、无任务」的记录，再把它改成过期的 creating
    await admin.patch(`/api/admin/channels/${ch.ok}`, { providerOptions: { mockCreateBehavior: "error400", mockPollBehavior: "poll_running" } });
    await submit(u.client, "无任务崩溃", key);
    const failedRec = await recordOf(u.userId, key);
    check("明确拒绝记录为 not_accepted", failedRec?.status === "not_accepted", String(failedRec?.status));
    await execute(`UPDATE request_idempotency SET status = 'creating', task_id = NULL, updated_at = ? WHERE id = ?`, [
      Math.floor(Date.now() / 1000) - 7200,
      failedRec.id,
    ]);
    await admin.patch(`/api/admin/channels/${ch.ok}`, { providerOptions: { mockCreateBehavior: "ok", mockPollBehavior: "poll_running" } });
    const retry = await submit(u.client, "无任务崩溃", key);
    check("无任务的过期记录可重新占用", retry.status === 202, `${retry.status} ${retry.text.slice(0, 120)}`);
    // 不假设「最后一条 = 新任务」：created_at 只到秒，两个驱动的排序可能不同
    const runningTask = await queryOne(
      `SELECT id, status FROM tasks WHERE user_id = ? AND status = 'running' ORDER BY created_at DESC LIMIT 1`,
      [u.userId],
    );
    check("重新占用后存在运行中的新任务", Boolean(runningTask), JSON.stringify(runningTask));
  }

  // I10 余额不足：占用被释放，充值后同键可重试
  {
    await useChannel(ch.ok);
    const u = await newUser(0);
    const key = newKey("poor");
    const poor = await submit(u.client, "余额不足", key);
    check("余额不足返回 402", poor.status === 402, `${poor.status} ${poor.text.slice(0, 100)}`);
    const rec = await recordOf(u.userId, key);
    check("余额不足时释放幂等占用", rec?.status === "abandoned", String(rec?.status));
    const billing = await import("../src/modules/billing.ts");
    await billing.credit({ userId: u.userId, amountCents: 1000, kind: "grant", reason: "测试充值" });
    const retry = await submit(u.client, "余额不足", key);
    check("充值后同键可以成功", retry.status === 202, `${retry.status} ${retry.text.slice(0, 120)}`);
  }
}

async function acceptanceScenarios(ch) {
  console.log("\n[A] 受理状态判定（端到端）");

  // A1 JSON 500 但上游已创建，渠道只有 declared（未验证）→ 不退款、不重放
  {
    await useChannel(ch.declared500);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const key = newKey("json500");
    const res = await submit(u.client, "JSON 500 但已创建", key);
    check("JSON 500 返回 503 未知", res.status === 503 && res.json?.error?.code === "task_created_unknown", `${res.status} ${res.text.slice(0, 140)}`);
    check("不自动退款", (await balanceOf(u.userId)) === before - price, `${before} → ${await balanceOf(u.userId)}`);
    const rec = await recordOf(u.userId, key);
    check("幂等记录 acceptance=unknown", rec?.status === "unknown" && rec?.acceptance === "unknown", JSON.stringify([rec?.status, rec?.acceptance]));
    const attempts = await queryOne(
      `SELECT COUNT(*) AS n FROM route_decisions WHERE endpoint = 'video-generations' AND user_id = ?`,
      [u.userId],
    );
    check("declared 未验证时只尝试一次（不重放）", Number(attempts?.n) === 1, String(attempts?.n));
    const comps = await queryAll(`SELECT kind, status FROM task_compensations WHERE user_id = ?`, [u.userId]);
    check("进入人工补偿队列", comps.length === 1 && comps[0].status === "needs_attention", JSON.stringify(comps));
  }

  // A2 同一渠道 verified 后 → JSON 500 也能通过重放恢复
  {
    await useChannel(ch.verified500);
    const verify = await admin.post(`/api/admin/channels/${ch.verified500}/capabilities/video_idempotent_create/verify`, {
      status: "verified",
      evidence: "实测：同一 Idempotency-Key 连续两次 POST /v1/videos 返回同一 task id（第二次 idempotent_reuse=true）",
      note: "5.3I 测试",
    });
    check("A2 前置：记录 verified", verify.status === 201 && data(verify)?.level === "verified", `${verify.status}`);
    const u = await newUser();
    const key = newKey("json500-verified");
    const res = await submit(u.client, "已验证幂等的 JSON 500", key);
    check("验证后可重放恢复（202）", res.status === 202, `${res.status} ${res.text.slice(0, 140)}`);
    check("返回上游任务 ID", Boolean(data(res)?.providerTaskId), JSON.stringify(data(res)));
    const rec = await recordOf(u.userId, key);
    check("幂等记录收敛为 accepted", rec?.status === "accepted" && Boolean(rec?.provider_task_id), JSON.stringify([rec?.status, rec?.provider_task_id]));
    const attempts = await queryOne(
      `SELECT COUNT(*) AS n FROM route_decisions WHERE endpoint = 'video-generations' AND user_id = ?`,
      [u.userId],
    );
    check("恰好两次尝试（首次 + 一次重放）", Number(attempts?.n) === 2, String(attempts?.n));
  }

  // A3 中转层 400（通用错误码）→ 未知，不退款
  {
    await useChannel(ch.relay400);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "中转层 400");
    check("中转层 400 按未知处理（503）", res.status === 503 && res.json?.error?.code === "task_created_unknown", `${res.status} ${res.text.slice(0, 140)}`);
    check("中转层 400 不退款", (await balanceOf(u.userId)) === before - price, `${before} → ${await balanceOf(u.userId)}`);
    const usage = await queryOne(`SELECT status FROM usage_records WHERE user_id = ? ORDER BY id DESC LIMIT 1`, [u.userId]);
    check("预扣转 review", usage?.status === "review", String(usage?.status));
  }

  // A4 明确拒绝（400 + Provider 错误类型）→ 退款
  {
    await useChannel(ch.provider400);
    const u = await newUser();
    const before = await balanceOf(u.userId);
    const res = await submit(u.client, "Provider 明确拒绝");
    check("Provider 明确拒绝返回 400", res.status === 400, `${res.status} ${res.text.slice(0, 120)}`);
    check("明确拒绝才退款", (await balanceOf(u.userId)) === before, `${before} → ${await balanceOf(u.userId)}`);
  }
}

async function capabilityScenarios(ch) {
  console.log("\n[V] Provider 幂等能力验证");

  {
    const channelId = ch.declared500;
    const initial = await admin.get(`/api/admin/channels/${channelId}/capabilities`);
    check("能力接口可用", initial.status === 200, `${initial.status}`);
    check("声明状态为 declared（不是 verified）", data(initial)?.level === "declared", String(data(initial)?.level));
    check("声明字段为 true", data(initial)?.declared === true, JSON.stringify(data(initial)?.declared));
    check("初始没有验证记录", Array.isArray(data(initial)?.history) && data(initial).history.length === 0, JSON.stringify(data(initial)?.history));

    const weak = await admin.post(`/api/admin/channels/${channelId}/capabilities/video_idempotent_create/verify`, {
      status: "verified",
      evidence: "太短",
    });
    check("证据不足被拒（400）", weak.status === 400 && weak.json?.error?.code === "evidence_required", `${weak.status} ${weak.text.slice(0, 100)}`);

    const user = await newUser();
    const forbidden = await user.client.get(`/api/admin/channels/${channelId}/capabilities`);
    check("普通用户无权查看能力（403）", forbidden.status === 403, String(forbidden.status));
    const forbiddenVerify = await user.client.post(`/api/admin/channels/${channelId}/capabilities/video_idempotent_create/verify`, {
      status: "verified",
      evidence: "普通用户尝试写入验证记录",
    });
    check("普通用户无权写入验证（403）", forbiddenVerify.status === 403, String(forbiddenVerify.status));

    const failedRecord = await admin.post(`/api/admin/channels/${ch.relay400}/capabilities/video_idempotent_create/verify`, {
      status: "failed",
      evidence: "实测：同一 Idempotency-Key 重放返回了新的 task id，上游未去重",
    });
    check("可以记录失败验证", failedRecord.status === 201 && data(failedRecord)?.level === "unsupported", `${failedRecord.status} ${JSON.stringify(data(failedRecord))}`);

    const verified = await admin.post(`/api/admin/channels/${ch.verified500}/capabilities/video_idempotent_create/verify`, {
      status: "verified",
      evidence: "实测：同一 Idempotency-Key 连续两次 POST /v1/videos 返回同一 task id（第二次 idempotent_reuse=true）",
      note: "5.3I 测试",
    });
    check("记录 verified 成功", verified.status === 201 && data(verified)?.level === "verified", `${verified.status} ${JSON.stringify(data(verified))}`);

    const after = await admin.get(`/api/admin/channels/${ch.verified500}/capabilities`);
    check("能力等级变为 verified", data(after)?.level === "verified", String(data(after)?.level));
    check("保留验证历史", (data(after)?.history ?? []).length >= 1, JSON.stringify((data(after)?.history ?? []).length));
    check(
      "验证记录带证据与操作人",
      Boolean(data(after)?.latest?.evidence) && Number(data(after)?.latest?.verifiedBy) > 0,
      JSON.stringify(data(after)?.latest),
    );

    const audits = await queryAll(`SELECT action FROM audit_logs WHERE target = ?`, [`channel:${ch.verified500}`]);
    check("写入验证审计", audits.some((a) => a.action === "channel.capability.verify"), JSON.stringify(audits.map((a) => a.action)));
  }
}

async function reviewScenarios() {
  console.log("\n[S] Review 运营统计与告警");

  const baseline = data(await admin.get("/api/admin/usage-reviews/stats"));

  // 造几条 review：不同原因、不同渠道、不同时间
  const u = await newUser(100000);
  const reasons = ["create_unconfirmed:create", "cancel_unconfirmed:unsupported", "persist_unconfirmed:failed"];
  for (let i = 0; i < 3; i += 1) {
    const rec = await import("../src/modules/billing.ts").then((m) =>
      m.reserve({ userId: u.userId, cents: 10, model: "demo-video", endpoint: "review-seed" }),
    );
    await execute(
      `UPDATE usage_records SET status = 'review', review_reason = ?, channel_id = ?, created_at = ? WHERE id = ?`,
      [reasons[i], i === 0 ? "ch_a" : "ch_b", Math.floor(Date.now() / 1000) - (i === 2 ? 3 * 3600 : 60), rec.recordId],
    );
  }

  const stats = await admin.get("/api/admin/usage-reviews/stats");
  check("统计接口可用", stats.status === 200, `${stats.status}`);
  const s = data(stats);
  check("待处理总数按增量增加 3 条", s?.pending === baseline.pending + 3, `${baseline.pending} → ${s?.pending}`);
  const seededReasons = new Set((s?.byReason ?? []).map((r) => r.reason));
  check("按原因分组包含新增原因", reasons.every((r) => seededReasons.has(r)), JSON.stringify(s?.byReason));
  const channelCounts = Object.fromEntries((s?.byChannel ?? []).map((r) => [r.channelId, r.count]));
  check("按渠道分组统计到测试渠道", channelCounts.ch_a >= 1 && channelCounts.ch_b >= 2, JSON.stringify(s?.byChannel));
  check("年龄分桶为累计口径", (s?.ageBuckets ?? []).length === 3 && s.ageBuckets[0].count >= s.ageBuckets[1].count, JSON.stringify(s?.ageBuckets));
  check("超过 1 小时的记录数不少于 3 小时桶", s?.ageBuckets?.[0]?.count >= s?.ageBuckets?.[2]?.count, JSON.stringify(s?.ageBuckets));
  check("最长等待时间有值", Number(s?.maxWaitSeconds) >= 3600, String(s?.maxWaitSeconds));
  check("已处理统计存在", typeof s?.handled?.settled === "number" && typeof s?.handled?.refunded === "number", JSON.stringify(s?.handled));
  check("窗口统计存在", typeof s?.window?.created === "number", JSON.stringify(s?.window));

  const alerts = await admin.get("/api/admin/review-alerts");
  check("告警接口可用", alerts.status === 200, `${alerts.status}`);
  const codes = (data(alerts)?.alerts ?? []).map((a) => a.code);
  check("待处理超阈值告警", codes.includes("review_pending_high"), JSON.stringify(codes));
  check("最长等待超阈值告警", codes.includes("review_wait_exceeded"), JSON.stringify(codes));
  check("告警阈值来自配置", data(alerts)?.thresholds?.pending === 1, JSON.stringify(data(alerts)?.thresholds));

  const daily = await admin.get("/api/admin/usage-reviews/daily");
  check("每日汇总接口可用", daily.status === 200 && data(daily)?.windowHours === 24, `${daily.status}`);

  const byReason = await admin.get("/api/admin/usage-reviews?reason=cancel_unconfirmed");
  check(
    "按原因筛选",
    byReason.status === 200 && (data(byReason)?.items ?? []).every((i) => String(i.reviewReason ?? "").includes("cancel_unconfirmed")),
    `${byReason.status}`,
  );
  const byChannel = await admin.get("/api/admin/usage-reviews?channelId=ch_a");
  check(
    "按渠道筛选",
    byChannel.status === 200 && (data(byChannel)?.items ?? []).length >= 1 && (data(byChannel)?.items ?? []).every((i) => i.channelId === "ch_a"),
    `${byChannel.status} ${byChannel.text.slice(0, 120)}`,
  );

  const user = await newUser();
  const forbiddenStats = await user.client.get("/api/admin/usage-reviews/stats");
  check("普通用户无权查看统计（403）", forbiddenStats.status === 403, String(forbiddenStats.status));
  const forbiddenAlerts = await user.client.get("/api/admin/review-alerts");
  check("普通用户无权查看告警（403）", forbiddenAlerts.status === 403, String(forbiddenAlerts.status));

  // 人工处理一条：统计应该随之变化，且不会自动清空其余记录
  const target = (data(await admin.get("/api/admin/usage-reviews?status=review"))?.items ?? [])[0];
  const refunded = await admin.post(`/api/admin/usage-reviews/${target.id}/refund`, { note: "测试：确认未产生费用" });
  check("人工退款成功", refunded.status === 200, `${refunded.status} ${refunded.text.slice(0, 100)}`);
  const after = data(await admin.get("/api/admin/usage-reviews/stats"));
  check("处理后退回 queue 数量 -1", after.pending === s.pending - 1, `${s.pending} → ${after.pending}`);
  check("已退款金额计入汇总", Number(after.handled.refundedAmountCents) >= 10, JSON.stringify(after.handled));
  check("其余记录仍保留（不自动清空）", after.pending > 0, String(after.pending));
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

  // Phase 5.3J：4xx 自动退款必须依赖已验证的 Provider 规则（A4 用例）
  const rule = await seedMockNotAcceptedRule(admin);
  check("已写入并验证 mock 拒绝规则", rule.verified, `${rule.createStatus}/${rule.verifyStatus}`);

  price = Number((await queryOne(`SELECT cents_per_call AS cents FROM generation_prices WHERE model = 'demo-video'`))?.cents ?? 0);
  check("demo-video 单价已配置", price > 0, String(price));

  const ch = {
    ok: await createChannel("ok", { mockCreateBehavior: "ok", mockPollBehavior: "poll_running" }),
    declared500: await createChannel("declared500", { mockCreateBehavior: "error500_created", videoIdempotentCreate: true }),
    verified500: await createChannel("verified500", { mockCreateBehavior: "error500_created", videoIdempotentCreate: true }),
    relay400: await createChannel("relay400", { mockCreateBehavior: "error400_relay" }),
    provider400: await createChannel("provider400", { mockCreateBehavior: "error400" }),
  };
  check("测试渠道全部创建完成", Object.values(ch).every(Boolean), String(Object.keys(ch).length));

  await idempotencyScenarios(ch);
  await acceptanceScenarios(ch);
  await capabilityScenarios(ch);
  await reviewScenarios();

  check("服务端无未捕获异常", !/UnhandledPromiseRejection|async_tx_conflict/.test(serverLog), serverLog.slice(-500));
}

try {
  await main();
} catch (error) {
  console.error("\n5.3I 专项测试异常：", error);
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
