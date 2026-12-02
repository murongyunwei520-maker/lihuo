#!/usr/bin/env node
/**
 * Phase 5.3G：任务并发准入的**完整创建流程**测试。
 *
 * 不直接调用内部函数，而是真的起服务、真的发 HTTP：
 *   名额上限 3 + 上游创建耗时 800ms，同时发 6 个请求
 *   → 必须恰好 3 个 202、3 个 429，且余额只扣 3 次。
 *
 * 覆盖：并发上限、429 语义、名额占用与释放、上游失败释放、幂等键不重复占位。
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/task-admission-test.mjs --driver sqlite|postgres
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUN = process.argv.indexOf("--driver");
const DRIVER = RUN > 0 ? process.argv[RUN + 1] : "sqlite";
const PORT = Number(process.env.ADMISSION_PORT || (DRIVER === "postgres" ? 3251 : 3252));
const BASE = `http://127.0.0.1:${PORT}`;
const LIMIT = 3;
const BURST = LIMIT * 2;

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
  pgEnv = new PostgresTestEnv({ port: Number(process.env.ADMISSION_PG_PORT || 55490) });
  await pgEnv.start();
  Object.assign(process.env, pgEnv.env);
} else {
  DIR = mkdtempSync(join(tmpdir(), "lihuo-admission-"));
  process.env.LIHUO_DB_DRIVER = "sqlite";
  process.env.LIHUO_DATA_DIR = DIR;
  process.env.LIHUO_DB_FILE = "admission.db";
}

const { queryOne } = await import("../src/dal/index.ts");
const { seedMockNotAcceptedRule } = await import("./lib/provider-rules.mjs");

const { PostgresTestEnv } = await import("./pg-test-env.mjs");
const server = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", join(ROOT, "src/index.ts")], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...(DRIVER === "postgres"
      ? { LIHUO_DB_DRIVER: "postgres", LIHUO_DB_AUTO_MIGRATE: "true", ...(pgEnv?.env ?? {}) }
      : { LIHUO_DB_DRIVER: "sqlite", LIHUO_DATA_DIR: DIR, LIHUO_DB_FILE: "admission.db" }),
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
    MAX_CONCURRENT_PER_USER: String(LIMIT),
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
    // 登录会重发 CSRF Cookie，必须同步，否则后续写请求 403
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

async function activeTaskCount(userId) {
  const row = await queryOne(
    `SELECT COUNT(*) AS n FROM tasks WHERE user_id = ? AND status IN ('creating','queued','running','cancel_requested')`,
    [userId],
  );
  return Number(row?.n ?? 0);
}

async function taskStatusCounts(userId) {
  const rows = await queryOne(
    `SELECT
       SUM(CASE WHEN status = 'creating' THEN 1 ELSE 0 END) AS creating,
       SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
       SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
       SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
       COUNT(*) AS total
     FROM tasks WHERE user_id = ?`,
    [userId],
  );
  return {
    creating: Number(rows?.creating ?? 0),
    running: Number(rows?.running ?? 0),
    succeeded: Number(rows?.succeeded ?? 0),
    failed: Number(rows?.failed ?? 0),
    total: Number(rows?.total ?? 0),
  };
}

async function waitAllFinished(userId, timeoutMs = 90_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if ((await activeTaskCount(userId)) === 0) return true;
    await sleep(500);
  }
  return false;
}

/* ------------------------------ 用例 ------------------------------ */

async function main() {
  const healthy = await waitHealth();
  if (!healthy) {
    console.error("服务未能启动：\n" + serverLog.slice(-2000));
    process.exit(1);
  }
  console.log(`驱动：${DRIVER} · 上限 ${LIMIT} · 并发 ${BURST}`);

  const admin = await new Client().init();
  const login = await admin.post("/api/auth/login", { username: "admin", password: "Admin-Passw0rd!" });
  check("管理员登录成功", login.status === 200, String(login.status));

  // Phase 5.3J：4xx 默认 unknown，自动退款必须依赖已验证的 Provider 规则
  const rule = await seedMockNotAcceptedRule(admin);
  check("已写入并验证 mock 拒绝规则", rule.verified, `${rule.createStatus}/${rule.verifyStatus}`);

  // 视频渠道：mock 成功 + 800ms 延迟（拉长上游窗口，确保并发都能撞上名额）
  const channel = await admin.post("/api/admin/channels", {
    name: "Admission Mock",
    providerType: "mock",
    providerOptions: { mockBehavior: "ok", mockDelayMs: 800 },
    priority: 300,
  });
  const channelId = data(channel)?.id;
  check("创建 mock 渠道", channel.status === 201 && Boolean(channelId), JSON.stringify(data(channel)));
  const bind = await admin.post(`/api/admin/channels/${channelId}/models`, {
    modelId: "demo-video",
    providerModel: "mock-video",
    supportsVideo: true,
  });
  check("绑定 demo-video（含视频能力）", bind.status === 201, JSON.stringify(data(bind)));

  // 故障渠道：只在 [D] 里启用，用来验证「上游失败 → 释放名额 + 退款」
  const broken = await admin.post("/api/admin/channels", {
    name: "Admission Broken",
    providerType: "mock",
    providerOptions: { mockBehavior: "error500" },
    priority: 100,
    status: "disabled",
  });
  const brokenId = data(broken)?.id;
  const brokenBind = await admin.post(`/api/admin/channels/${brokenId}/models`, {
    modelId: "demo-video",
    providerModel: "mock-video-broken",
    supportsVideo: true,
  });
  check("创建故障渠道并绑定视频模型", broken.status === 201 && brokenBind.status === 201, JSON.stringify([data(broken), data(brokenBind)]));

  const username = `adm_${DRIVER}_${Date.now().toString(36)}`;
  const created = await admin.post("/api/admin/users", {
    username,
    password: "User-Passw0rd!",
    quotaCents: 100000,
  });
  const userId = data(created)?.id;
  check("创建测试用户（额度 100000 分）", created.status === 201 && Number(userId) > 0, JSON.stringify(data(created)));

  const user = await new Client().init();
  const userLogin = await user.post("/api/auth/login", { username, password: "User-Passw0rd!" });
  check("测试用户登录成功", userLogin.status === 200, String(userLogin.status));

  const priceRow = await queryOne(`SELECT cents_per_call AS cents FROM generation_prices WHERE model = 'demo-video'`);
  const price = Number(priceRow?.cents ?? 0);
  check("demo-video 单价已配置", price > 0, String(price));

  const summaryBefore = data(await user.get("/api/me/summary"))?.balanceCents;
  check("初始余额 100000", Number(summaryBefore) === 100000, String(summaryBefore));

  console.log("\n[A] 2N 并发申请：只能成功 N 个");
  const burst = await Promise.all(
    Array.from({ length: BURST }, (_, i) =>
      user.post(
        "/api/generate/video-generations",
        { model: "demo-video", prompt: `并发准入 ${i}` },
        { headers: { "idempotency-key": `adm-${DRIVER}-${Date.now()}-${i}` } },
      ),
    ),
  );
  const ok = burst.filter((r) => r.status === 202);
  const limited = burst.filter((r) => r.status === 429);
  check(`恰好 ${LIMIT} 个请求成功`, ok.length === LIMIT, burst.map((r) => r.status).join(","));
  check(`其余 ${BURST - LIMIT} 个返回 429`, limited.length === BURST - LIMIT, burst.map((r) => r.status).join(","));
  check("429 错误码明确", limited.every((r) => r.json?.error?.code === "too_many_concurrent" || r.json?.code === "too_many_concurrent"), JSON.stringify(limited[0]?.json));
  check("突发期间无 5xx", burst.every((r) => r.status < 500), burst.map((r) => r.status).join(","));

  check("数据库活跃任务数等于上限", (await activeTaskCount(userId)) === LIMIT, String(await activeTaskCount(userId)));
  const reserved = await queryOne(
    `SELECT COUNT(*) AS n FROM usage_records WHERE user_id = ? AND status = 'reserved'`,
    [userId],
  );
  check("预扣记录数等于上限", Number(reserved?.n) === LIMIT, String(reserved?.n));
  check("余额只扣了 3 份", Number(data(await user.get("/api/me/summary"))?.balanceCents) === 100000 - price * LIMIT, String(data(await user.get("/api/me/summary"))?.balanceCents));

  console.log("\n[B] 任务完成后名额释放");
  const drained = await waitAllFinished(userId, 90_000);
  check("任务全部结束", drained, JSON.stringify(await taskStatusCounts(userId)));
  check("活跃任务数归零", (await activeTaskCount(userId)) === 0, String(await activeTaskCount(userId)));
  const afterDone = data(await user.get("/api/me/summary"))?.balanceCents;
  check("结算后余额 = 初始 - 3×单价", Number(afterDone) === 100000 - price * LIMIT, String(afterDone));
  const counts = await taskStatusCounts(userId);
  check("3 个任务成功", counts.succeeded === LIMIT, JSON.stringify(counts));

  console.log("\n[C] 重复 Idempotency-Key 返回原任务，不重复占名额");
  {
    const key = `dup-${DRIVER}-${Date.now()}`;
    const first = await user.post("/api/generate/video-generations", { model: "demo-video", prompt: "幂等" }, { headers: { "idempotency-key": key } });
    check("首次提交 202", first.status === 202, `${first.status} ${first.text.slice(0, 80)}`);
    check("首次提交占用 1 个名额", (await activeTaskCount(userId)) === 1, String(await activeTaskCount(userId)));
    const firstTaskId = data(first)?.taskId;

    // Phase 5.3I：同键同参重试必须返回原任务（而不是 409 让客户端换新键重来）
    const second = await user.post("/api/generate/video-generations", { model: "demo-video", prompt: "幂等" }, { headers: { "idempotency-key": key } });
    check("重复提交返回 202", second.status === 202, `${second.status} ${second.text.slice(0, 120)}`);
    check("重复提交返回同一个任务", data(second)?.taskId === firstTaskId, `${data(second)?.taskId} vs ${firstTaskId}`);
    check("重复提交标记为 replayed", data(second)?.replayed === true, JSON.stringify(data(second)));
    check("重复提交没有额外占名额", (await activeTaskCount(userId)) === 1, String(await activeTaskCount(userId)));

    // 同键不同参数必须 409，不能静默复用
    const conflict = await user.post(
      "/api/generate/video-generations",
      { model: "demo-video", prompt: "完全不同的提示词" },
      { headers: { "idempotency-key": key } },
    );
    check("同键不同参数返回 409", conflict.status === 409 && conflict.json?.error?.code === "idempotency_key_reused", `${conflict.status} ${conflict.text.slice(0, 120)}`);

    // 幂等状态查询接口
    const statusQuery = await user.get(`/api/idempotency/${encodeURIComponent(key)}`);
    check("可按幂等键查询请求状态", statusQuery.status === 200 && data(statusQuery)?.taskId === firstTaskId, `${statusQuery.status} ${statusQuery.text.slice(0, 120)}`);
    await waitAllFinished(userId, 90_000);
  }

  console.log("\n[D] 上游 5xx：结果未知，不退款（5.3I）");
  {
    // 只留故障渠道：健康渠道停用，故障渠道启用
    await admin.patch(`/api/admin/channels/${channelId}`, { status: "disabled" });
    const enableBroken = await admin.patch(`/api/admin/channels/${brokenId}`, { status: "enabled" });
    check("切换到故障渠道", enableBroken.status === 200, String(enableBroken.status));
    // 种子数据里还有默认 mock 渠道，必须一起停掉，否则路由仍会选到健康渠道
    const allChannels = data(await admin.get("/api/admin/channels"))?.items ?? [];
    for (const item of allChannels) {
      if (item.id !== brokenId && item.status === "enabled") {
        await admin.patch(`/api/admin/channels/${item.id}`, { status: "disabled" });
      }
    }
    const enabledNow = (data(await admin.get("/api/admin/channels"))?.items ?? []).filter((c) => c.status === "enabled");
    check("只剩故障渠道启用", enabledNow.length === 1 && enabledNow[0].id === brokenId, JSON.stringify(enabledNow.map((c) => c.name)));

    const before = Number(data(await user.get("/api/me/summary"))?.balanceCents);
    const failed = await user.post("/api/generate/video-generations", { model: "demo-video", prompt: "上游 5xx" });
    check(
      "5xx 按结果未知处理（503）",
      failed.status === 503 && failed.json?.error?.code === "task_created_unknown",
      `${failed.status} ${failed.text.slice(0, 140)}`,
    );
    check("失败后名额已释放", (await activeTaskCount(userId)) === 0, String(await activeTaskCount(userId)));
    const after = Number(data(await user.get("/api/me/summary"))?.balanceCents);
    check("结果未知不自动退款", after === before - price, `${before} → ${after}`);
    const usage = await queryOne(
      `SELECT status, review_reason FROM usage_records WHERE user_id = ? ORDER BY id DESC LIMIT 1`,
      [userId],
    );
    check("预扣转入 review", usage?.status === "review", JSON.stringify(usage));
    const failedTasks = await taskStatusCounts(userId);
    check("留下一条 failed 任务记录", failedTasks.failed >= 1, JSON.stringify(failedTasks));

    // 明确拒绝（400 + Provider 错误类型）才允许退款
    await admin.patch(`/api/admin/channels/${brokenId}`, { providerOptions: { mockBehavior: "error400" } });
    const beforeReject = Number(data(await user.get("/api/me/summary"))?.balanceCents);
    const rejected = await user.post("/api/generate/video-generations", { model: "demo-video", prompt: "上游明确拒绝" });
    check("明确拒绝返回 400", rejected.status === 400, `${rejected.status} ${rejected.text.slice(0, 120)}`);
    const afterReject = Number(data(await user.get("/api/me/summary"))?.balanceCents);
    check("明确拒绝才退款", afterReject === beforeReject, `${beforeReject} → ${afterReject}`);

    await admin.patch(`/api/admin/channels/${brokenId}`, { providerOptions: { mockBehavior: "error500" }, status: "disabled" });
    await admin.patch(`/api/admin/channels/${channelId}`, { status: "enabled" });
  }

  check("服务端无未捕获异常", !/UnhandledPromiseRejection|async_tx_conflict/.test(serverLog), serverLog.slice(-300));
}

try {
  await main();
} catch (error) {
  console.error("\n任务准入测试异常：", error);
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
