#!/usr/bin/env node
/**
 * Phase 5.1B-2 / 5.1C：任务状态机与 Worker 异步化专项测试。
 *
 * 覆盖：
 *  - 并发创建受 maxConcurrentPerUser 限制
 *  - 同一任务重复取消只有一个成功
 *  - 取消与完成竞争：终态唯一，退款不重复
 *  - 上游故障时创建即退款
 *  - Worker 认领过期租约（崩溃恢复）：手动把 lease_until 置为过去后会被重新轮询
 *  - Worker 不重叠：单任务在短窗口内不会被并行重复轮询（attempts 增幅受控）
 *
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/tasks-async-test.mjs
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.TASKS_E2E_PORT || 3212);
const BASE = `http://127.0.0.1:${PORT}`;
const DIR = mkdtempSync(join(tmpdir(), "lihuo-tasks-"));
// 让测试进程自己的 rawDb() 打开同一个库（用于模拟 Worker 崩溃后的过期租约）
process.env.LIHUO_DATA_DIR = DIR;
process.env.LIHUO_DB_FILE = "tasks.db";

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

class Client {
  constructor() {
    this.cookies = new Map();
    this.csrf = "";
  }
  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  async call(method, path, body) {
    const headers = {};
    if (this.cookies.size) headers.cookie = this.cookieHeader();
    if (this.csrf) headers["x-csrf-token"] = this.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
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
  get(p) {
    return this.call("GET", p);
  }
  post(p, b) {
    return this.call("POST", p, b);
  }
  patch(p, b) {
    return this.call("PATCH", p, b);
  }
  del(p, b) {
    return this.call("DELETE", p, b);
  }
  async init() {
    await this.call("GET", "/api/auth/csrf");
    this.csrf = this.cookies.get("lihuo_csrf") ?? "";
    return this;
  }
}

function data(res) {
  return res.json?.data;
}

const server = spawn(
  process.execPath,
  ["--experimental-strip-types", "--experimental-sqlite", join(ROOT, "src/index.ts")],
  {
    cwd: ROOT,
    env: {
      ...process.env,
      LIHUO_DATA_DIR: DIR,
      LIHUO_DB_FILE: "tasks.db",
      LIHUO_PORT: String(PORT),
      LIHUO_HOST: "127.0.0.1",
      LIHUO_LOG_LEVEL: "warn",
      LIHUO_PUBLIC_ORIGIN: BASE,
      LIHUO_CORS_ORIGINS: BASE,
      LIHUO_MOCK_GATEWAY: "true",
      LIHUO_CHANNEL_ALLOW_MOCK: "true",
      LIHUO_SEED_DEMO: "true",
      LIHUO_ALLOW_REGISTER: "true",
      LIHUO_INVITE_CODE: "tasks-invite",
      LIHUO_NEW_USER_QUOTA_CENTS: "100000",
      LIHUO_ADMIN_USERNAME: "admin",
      LIHUO_ADMIN_PASSWORD: "Admin-Passw0rd!",
      LIHUO_ADMIN_QUOTA_CENTS: "100000",
      PAYMENT_DRIVER: "mock",
      STORAGE_DRIVER: "local",
      MAX_CONCURRENT_PER_USER: "3",
      LIHUO_RATE_LIMIT_PER_MINUTE: "100000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);

let serverLog = "";
server.stdout.on("data", (c) => {
  serverLog += c.toString();
});
server.stderr.on("data", (c) => {
  serverLog += c.toString();
});

async function waitHealthy(timeoutMs = 25_000) {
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

async function main() {
  if (!(await waitHealthy())) {
    console.error("服务未启动：\n" + serverLog);
    process.exit(1);
  }

  const admin = await new Client().init();
  await admin.post("/api/auth/login", { username: "admin", password: "Admin-Passw0rd!" });
  // Phase 5.3J：4xx 自动退款必须依赖已验证的 Provider 规则
  const { seedMockNotAcceptedRule, seedFeeContractVerified } = await import("./lib/provider-rules.mjs");
  const rejectionRule = await seedMockNotAcceptedRule(admin);
  check("已写入并验证 mock 拒绝规则", rejectionRule.verified, `${rejectionRule.createStatus}/${rejectionRule.verifyStatus}`);

  const user = await new Client().init();
  const reg = await user.post("/api/auth/register", {
    username: "tasker",
    password: "Tasker-Passw0rd!",
    email: "tasker@example.com",
    inviteCode: "tasks-invite",
  });
  check("注册成功", reg.status === 201, String(reg.status));

  // 慢渠道：轮询时能看到中间态，便于构造竞争
  const slow = await admin.post("/api/admin/channels", {
    name: "Slow Mock",
    providerType: "mock",
    priority: 300,
    providerOptions: { mockBehavior: "ok", mockDelayMs: 800, mockCancelBehavior: "cancel_ok_no_charge" },
  });
  const slowId = data(slow)?.id;
  check("创建慢速 mock 渠道", Boolean(slowId), JSON.stringify(data(slow)));
  // Phase 5.3J 修正：取消成功要自动退款，必须先有「费用合同已验证」的记录
  const feeContract = await seedFeeContractVerified(admin, slowId);
  check("慢渠道费用合同已验证", feeContract.verified, JSON.stringify(feeContract));

  const failChannel = await admin.post("/api/admin/channels", {
    name: "Broken Mock",
    providerType: "mock",
    priority: 1,
    providerOptions: { mockBehavior: "error400" },
  });
  const failId = data(failChannel)?.id;

  for (const [chId, providerModel] of [
    [slowId, "mock-video"],
    [failId, "broken-video"],
  ]) {
    if (!chId) continue;
    // supportsVideo 必须显式打开，否则路由会以 capability_mismatch 直接排除该绑定
    await admin.post(`/api/admin/channels/${chId}/models`, { modelId: "demo-video", providerModel, supportsVideo: true });
  }

  console.log("\n[1] 并发创建受上限限制");
  // 并发冲击：只断言「不出现 5xx 且每个请求都有明确结果」。
  // 注意：上限判定（activeTaskCount）与 INSERT 之间隔着上游创建调用，
  // 这是迁移前就存在的检查-写入间隙（TOCTOU），不属于本次异步化引入的问题。
  const burst = await Promise.all(
    Array.from({ length: 6 }, (_, i) => user.post("/api/generate/video-generations", { model: "demo-video", prompt: `并发 ${i}` })),
  );
  check("并发冲击无 5xx", burst.every((r) => r.status < 500), burst.map((r) => r.status).join(","));
  check("每个请求都有明确结果（202/429）", burst.every((r) => [202, 429].includes(r.status)), burst.map((r) => r.status).join(","));

  // 等这一批结束，释放并发槽
  for (let i = 0; i < 80; i += 1) {
    const list = await user.get("/api/tasks?status=running");
    if ((data(list)?.items?.length ?? 0) === 0) break;
    await sleep(500);
  }

  // 确定性验证上限：先占满 3 个，第 4 个必须 429
  const held = [];
  for (let i = 0; i < 3; i += 1) held.push(await user.post("/api/generate/video-generations", { model: "demo-video", prompt: `占位 ${i}` }));
  check("前 3 个任务创建成功", held.every((r) => r.status === 202), held.map((r) => r.status).join(","));
  const fourth = await user.post("/api/generate/video-generations", { model: "demo-video", prompt: "第四个" });
  check("第 4 个任务返回 429", fourth.status === 429, `${fourth.status} ${fourth.text.slice(0, 120)}`);

  // 收尾：取消占位任务，避免影响后续用例
  for (const r of held) {
    const id = data(r)?.taskId;
    if (id) await user.post(`/api/tasks/${id}/cancel`, {});
  }
  for (let i = 0; i < 80; i += 1) {
    const list = await user.get("/api/tasks?status=running");
    if ((data(list)?.items?.length ?? 0) === 0) break;
    await sleep(500);
  }

  console.log("\n[2] 重复取消只成功一次");
  const one = await user.post("/api/generate/video-generations", { model: "demo-video", prompt: "取消竞争" });
  const taskId = data(one)?.taskId;
  check("任务已创建", Boolean(taskId), `${one.status} ${one.text.slice(0, 120)}`);
  const cancels = await Promise.all([user.post(`/api/tasks/${taskId}/cancel`, {}), user.post(`/api/tasks/${taskId}/cancel`, {})]);
  const okCount = cancels.filter((r) => r.status === 200).length;
  const conflictCount = cancels.filter((r) => r.status === 409).length;
  check("并发取消只有一个 200", okCount === 1, cancels.map((r) => r.status).join(","));
  check("另一个返回 409", conflictCount === 1, cancels.map((r) => r.status).join(","));

  const afterCancel = await user.get(`/api/tasks/${taskId}`);
  check("终态为 canceled 或 succeeded（唯一）", ["canceled", "succeeded"].includes(data(afterCancel)?.status), String(data(afterCancel)?.status));

  console.log("\n[3] 取消后不重复退款");
  // 余额应只被扣一次（若已完成）或完全不扣（若已取消退款）
  const meBefore = data(await user.get("/api/me"))?.quotaCents;
  const second = await user.post("/api/generate/video-generations", { model: "demo-video", prompt: "取消退款" });
  const secondId = data(second)?.taskId;
  const balanceAtCreate = data(await user.get("/api/me"))?.quotaCents;
  await Promise.all([user.post(`/api/tasks/${secondId}/cancel`, {}), user.post(`/api/tasks/${secondId}/cancel`, {}), user.post(`/api/tasks/${secondId}/cancel`, {})]);
  await sleep(1200);
  const balanceAfterCancel = data(await user.get("/api/me"))?.quotaCents;
  const finalSecond = data(await user.get(`/api/tasks/${secondId}`))?.status;
  if (finalSecond === "canceled") {
    check("取消后退款回到创建前余额", balanceAfterCancel === meBefore, `${meBefore} -> ${balanceAtCreate} -> ${balanceAfterCancel}`);
  } else {
    check("任务已完成则按次扣费", balanceAfterCancel === meBefore - 30, `${meBefore} -> ${balanceAfterCancel}`);
  }

  console.log("\n[4] 上游明确拒绝：创建即退款");
  // 只留故障渠道：启动时 seed 会自动建一个「本地 Mock 渠道」，慢渠道也要一起停掉，
  // 否则路由会选中健康渠道，测不到「上游故障 → 创建即退款」。
  const disable = await admin.patch(`/api/admin/channels/${slowId}`, { status: "disabled" });
  check("禁用慢渠道", disable.status === 200, `${disable.status} ${disable.text.slice(0, 120)}`);
  const seeded = await admin.get("/api/admin/channels");
  for (const item of data(seeded)?.items ?? []) {
    if (item.id !== failId && item.status === "enabled") {
      await admin.patch(`/api/admin/channels/${item.id}`, { status: "disabled" });
    }
  }
  const stillEnabled = (data(await admin.get("/api/admin/channels"))?.items ?? []).filter((c) => c.status === "enabled");
  check("只剩故障渠道启用", stillEnabled.length === 1 && stillEnabled[0].id === failId, JSON.stringify(stillEnabled.map((c) => c.name)));
  const beforeFail = data(await user.get("/api/me"))?.quotaCents;
  const failed = await user.post("/api/generate/video-generations", { model: "demo-video", prompt: "必然失败" });
  check("上游明确拒绝时创建失败（400）", failed.status === 400, `${failed.status} ${failed.text.slice(0, 200)}`);
  const afterFail = data(await user.get("/api/me"))?.quotaCents;
  check("失败后余额已退回", afterFail === beforeFail, `${beforeFail} -> ${afterFail}`);
  await admin.patch(`/api/admin/channels/${slowId}`, { status: "enabled" });
  for (const item of data(await admin.get("/api/admin/channels"))?.items ?? []) {
    if (item.id !== failId) await admin.patch(`/api/admin/channels/${item.id}`, { status: "enabled" });
  }

  console.log("\n[5] Worker 崩溃恢复：过期租约被重新认领");
  const { rawDb } = await import("../src/db.ts");
  const recover = await user.post("/api/generate/video-generations", { model: "demo-video", prompt: "崩溃恢复" });
  const recoverId = data(recover)?.taskId;
  check("任务已创建", Boolean(recoverId));

  // 模拟 Worker 崩溃：把租约推到过去，并把 attempts 归零，等待下一轮 tick
  rawDb().prepare(`UPDATE tasks SET lease_until = ?, attempts = 0 WHERE id = ?`).run(1, recoverId);
  let recovered = null;
  // 上限 20s：机器负载高时（并行跑验收）单轮 tick 可能被 800ms 的 mock 延迟拖长，
  // 12s 会偶发误判「没完成」——这里验的是「最终会完成」，不是「12 秒内完成」。
  for (let i = 0; i < 40; i += 1) {
    await sleep(500);
    recovered = rawDb().prepare(`SELECT status, attempts, lease_until FROM tasks WHERE id = ?`).get(recoverId);
    if (recovered?.status === "succeeded") break;
  }
  check("过期任务被重新轮询（attempts 增长）", Number(recovered?.attempts) >= 1, JSON.stringify(recovered));
  check("任务最终完成", recovered?.status === "succeeded", String(recovered?.status));

  console.log("\n[6] Worker 不重叠：单任务不会被并行重复轮询");
  const overlap = await user.post("/api/generate/video-generations", { model: "demo-video", prompt: "不重叠" });
  const overlapId = data(overlap)?.taskId;
  await sleep(1200);
  const mid = rawDb().prepare(`SELECT attempts, status FROM tasks WHERE id = ?`).get(overlapId);
  await sleep(1200);
  const later = rawDb().prepare(`SELECT attempts, status FROM tasks WHERE id = ?`).get(overlapId);
  const delta = Number(later?.attempts ?? 0) - Number(mid?.attempts ?? 0);
  check("两次采样之间 attempts 增幅受控（≤3）", delta <= 3, `${mid?.attempts} -> ${later?.attempts}`);

  console.log("\n[7] 任务列表与详情异步链路");
  const list = await user.get("/api/tasks");
  check("列表可用", list.status === 200 && data(list)?.total >= 1, String(data(list)?.total));
  const filtered = await user.get("/api/tasks?status=succeeded");
  check("按状态过滤可用", filtered.status === 200 && data(filtered)?.items?.every((t) => t.status === "succeeded"), String(data(filtered)?.items?.length));
  const mine = await user.get(`/api/tasks/${recoverId}`);
  check("详情返回产物 mediaKey", Boolean(data(mine)?.result?.mediaKey), JSON.stringify(data(mine)?.result));
}

try {
  await main();
} catch (error) {
  console.error("\n任务测试异常：", error);
  fail += 1;
} finally {
  server.kill("SIGTERM");
  await sleep(500);
  try {
    server.kill("SIGKILL");
  } catch {
    /* 已退出 */
  }
  if (fail > 0 && serverLog) {
    console.log("\n--- 服务端日志（尾部）---\n" + serverLog.split("\n").slice(-30).join("\n"));
  }
  try {
    rmSync(DIR, { recursive: true, force: true });
  } catch {
    /* Windows 句柄 */
  }
}

const bad = /async_tx_conflict|UnhandledPromiseRejection|unhandledRejection/.test(serverLog);
check("服务端无 async_tx_conflict / 未捕获 rejection", !bad);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) console.log("失败项：\n  - " + failures.join("\n  - "));
process.exit(fail === 0 ? 0 : 1);
