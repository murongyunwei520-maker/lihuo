#!/usr/bin/env node
/**
 * Phase 5.3G：Review 管理端接口测试。
 *
 * 覆盖：
 *  - 权限：普通用户不能列/看/处理；
 *  - 查询：状态筛选、按用户、按任务、按时间、分页；
 *  - 详情：预扣 + 关联任务 + 审计；
 *  - 处理：人工结算/退款，参数校验，重复与并发处理只成功一次；
 *  - 审计：每次处理都有 operator / 时间 / 原因 / 原状态 → 目标状态。
 *
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/review-admin-test.mjs --driver sqlite|postgres
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUN = process.argv.indexOf("--driver");
const DRIVER = RUN > 0 ? process.argv[RUN + 1] : "sqlite";
const PORT = Number(process.env.REVIEW_PORT || (DRIVER === "postgres" ? 3261 : 3262));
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
  pgEnv = new PostgresTestEnv({ port: Number(process.env.REVIEW_PG_PORT || 55492) });
  await pgEnv.start();
  Object.assign(process.env, pgEnv.env);
} else {
  DIR = mkdtempSync(join(tmpdir(), "lihuo-review-"));
  process.env.LIHUO_DB_DRIVER = "sqlite";
  process.env.LIHUO_DATA_DIR = DIR;
  process.env.LIHUO_DB_FILE = "review.db";
}

const { queryOne, queryAll, execute } = await import("../src/dal/index.ts");
const billing = await import("../src/modules/billing.ts");

/** SQLite 与服务进程共用文件：偶发 SQLITE_BUSY 时重试，不掩盖真实错误 */
async function dbRetry(fn, tries = 6) {
  let last;
  for (let i = 0; i < tries; i += 1) {
    try {
      return await fn();
    } catch (error) {
      last = error;
      if (!/SQLITE_BUSY|database is locked/i.test(String(error?.message ?? ""))) throw error;
      await sleep(80 * (i + 1));
    }
  }
  throw last;
}

const server = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", join(ROOT, "src/index.ts")], {
  cwd: ROOT,
  env: {
    ...process.env,
    ...(DRIVER === "postgres"
      ? { LIHUO_DB_DRIVER: "postgres", LIHUO_DB_AUTO_MIGRATE: "true", ...(pgEnv?.env ?? {}) }
      : { LIHUO_DB_DRIVER: "sqlite", LIHUO_DATA_DIR: DIR, LIHUO_DB_FILE: "review.db" }),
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

/* ------------------------------ 客户端 ------------------------------ */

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
      if (!pair.slice(idx + 1)) this.cookies.delete(pair.slice(0, idx));
      else this.cookies.set(pair.slice(0, idx), pair.slice(idx + 1));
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
  get(p) {
    return this.raw("GET", p);
  }
  post(p, b) {
    return this.raw("POST", p, { body: b });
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

/** 造一条 review 记录：真实预扣 → 置 review（模拟回收器的结果） */
async function makeReviewRecord(userId, cents = 100, opts = {}) {
  const rec = await dbRetry(() => billing.reserve({ userId, cents, model: "demo-video", endpoint: "video-generations" }));
  await dbRetry(() =>
    execute(
      `UPDATE usage_records SET status = 'review', review_reason = ?, created_at = ? WHERE id = ?`,
      [opts.reason ?? "orphan_review:task_succeeded_unsettled", opts.createdAt ?? Math.floor(Date.now() / 1000), rec.recordId],
    ),
  );
  let taskId = null;
  if (opts.withTask !== false) {
    taskId = `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    await dbRetry(() =>
      execute(
        `INSERT INTO tasks (id, user_id, type, model, status, request, attempts, lease_until, usage_record_id, created_at)
         VALUES (?, ?, 'video', 'demo-video', 'succeeded', '{}', 1, NULL, ?, ?)`,
        [taskId, userId, rec.recordId, Math.floor(Date.now() / 1000)],
      ),
    );
  }
  return { recordId: rec.recordId, taskId };
}

async function balanceOf(userId) {
  return Number((await queryOne(`SELECT quota_cents FROM users WHERE id = ?`, [userId]))?.quota_cents ?? 0);
}

/* ------------------------------ 用例 ------------------------------ */

async function main() {
  if (!(await waitHealth())) {
    console.error("服务未能启动：\n" + serverLog.slice(-2000));
    process.exit(1);
  }
  console.log(`驱动：${DRIVER}`);

  const admin = await new Client().init();
  const adminLogin = await admin.post("/api/auth/login", { username: "admin", password: "Admin-Passw0rd!" });
  check("管理员登录", adminLogin.status === 200, String(adminLogin.status));

  const username = `rev_${DRIVER}_${Date.now().toString(36)}`;
  const created = await admin.post("/api/admin/users", { username, password: "User-Passw0rd!", quotaCents: 10000 });
  const userId = data(created)?.id;
  check("创建普通用户", created.status === 201 && Number(userId) > 0, JSON.stringify(data(created)));

  const user = await new Client().init();
  const userLogin = await user.post("/api/auth/login", { username, password: "User-Passw0rd!" });
  check("普通用户登录", userLogin.status === 200, String(userLogin.status));

  const first = await makeReviewRecord(userId, 100, { withTask: true });
  const second = await makeReviewRecord(userId, 100, { withTask: false });
  check("准备两条 review 记录", Boolean(first.recordId && second.recordId));

  console.log("\n[P] 权限边界");
  {
    const list = await user.get("/api/admin/usage-reviews");
    check("普通用户列表被拒绝（403）", list.status === 403, String(list.status));
    const detail = await user.get(`/api/admin/usage-reviews/${first.recordId}`);
    check("普通用户详情被拒绝（403）", detail.status === 403, String(detail.status));
    const settle = await user.post(`/api/admin/usage-reviews/${first.recordId}/settle`, { costCents: 1, note: "越权" });
    check("普通用户结算被拒绝（403）", settle.status === 403, String(settle.status));
    const refund = await user.post(`/api/admin/usage-reviews/${first.recordId}/refund`, { note: "越权" });
    check("普通用户退款被拒绝（403）", refund.status === 403, String(refund.status));
    const still = await queryOne(`SELECT status FROM usage_records WHERE id = ?`, [first.recordId]);
    check("越权尝试未改状态", still?.status === "review", String(still?.status));
  }

  console.log("\n[L] 列表与筛选");
  {
    const list = await admin.get("/api/admin/usage-reviews?status=review&limit=10");
    check("管理员可列出 review", list.status === 200, String(list.status));
    const items = data(list)?.items ?? [];
    check("列表包含目标记录", items.some((i) => i.id === first.recordId), JSON.stringify(items.map((i) => i.id)));
    const firstItem = items.find((i) => i.id === first.recordId);
    check("返回预扣金额/模型/原因", firstItem?.reservedCents === 100 && firstItem?.model === "demo-video" && /succeeded_unsettled/.test(String(firstItem?.reviewReason)), JSON.stringify(firstItem));
    check("返回关联任务状态", firstItem?.taskId === first.taskId && firstItem?.taskStatus === "succeeded", JSON.stringify({ taskId: firstItem?.taskId, taskStatus: firstItem?.taskStatus }));

    const byUser = await admin.get(`/api/admin/usage-reviews?status=review&userId=${userId}`);
    check("按用户筛选", byUser.status === 200 && (data(byUser)?.items ?? []).every((i) => i.userId === userId), String(byUser.status));

    const byTask = await admin.get(`/api/admin/usage-reviews?status=review&taskId=${first.taskId}`);
    check("按任务筛选", (data(byTask)?.items ?? []).length === 1 && data(byTask).items[0].id === first.recordId, JSON.stringify(data(byTask)?.items));

    const future = Math.floor(Date.now() / 1000) + 3600;
    const byTime = await admin.get(`/api/admin/usage-reviews?status=review&from=${future}`);
    check("按时间筛选生效", (data(byTime)?.items ?? []).length === 0, String((data(byTime)?.items ?? []).length));

    const bad = await admin.get("/api/admin/usage-reviews?status=whatever");
    check("非法状态 400", bad.status === 400, String(bad.status));
  }

  console.log("\n[D] 详情与审计");
  {
    const detail = await admin.get(`/api/admin/usage-reviews/${first.recordId}`);
    check("详情可用", detail.status === 200, String(detail.status));
    check("详情含关联任务", data(detail)?.task?.id === first.taskId, JSON.stringify(data(detail)?.task?.id));
    check("详情含审计数组", Array.isArray(data(detail)?.audits), typeof data(detail)?.audits);
    const missing = await admin.get("/api/admin/usage-reviews/999999");
    check("不存在的记录 404", missing.status === 404, String(missing.status));
  }

  console.log("\n[H] 人工处理");
  {
    const badAmount = await admin.post(`/api/admin/usage-reviews/${first.recordId}/settle`, { note: "缺金额" });
    check("缺结算金额 400", badAmount.status === 400, String(badAmount.status));
    const negAmount = await admin.post(`/api/admin/usage-reviews/${first.recordId}/settle`, { costCents: -1, note: "负数" });
    check("负金额 400", negAmount.status === 400, String(negAmount.status));
    const noNote = await admin.post(`/api/admin/usage-reviews/${first.recordId}/settle`, { costCents: 60, note: "" });
    check("缺原因 400", noNote.status === 400, String(noNote.status));
    const unchanged = await queryOne(`SELECT status FROM usage_records WHERE id = ?`, [first.recordId]);
    check("校验失败未改状态", unchanged?.status === "review", String(unchanged?.status));

    const before = await balanceOf(userId);
    const settled = await admin.post(`/api/admin/usage-reviews/${first.recordId}/settle`, { costCents: 60, note: "人工核实：实际 60 分" });
    check("人工结算成功", settled.status === 200, `${settled.status} ${settled.text.slice(0, 100)}`);
    check("结算金额按人工输入", data(settled)?.costCents === 60 && data(settled)?.refundedCents === 40, JSON.stringify(data(settled)));
    check("余额增加差额 40", (await balanceOf(userId)) === before + 40, `${before} → ${await balanceOf(userId)}`);

    const again = await admin.post(`/api/admin/usage-reviews/${first.recordId}/settle`, { costCents: 60, note: "重复" });
    check("重复结算 409", again.status === 409, String(again.status));
    const refundAfterSettle = await admin.post(`/api/admin/usage-reviews/${first.recordId}/refund`, { note: "重复" });
    check("已结算不可退款 409", refundAfterSettle.status === 409, String(refundAfterSettle.status));

    const beforeRefund = await balanceOf(userId);
    const refunded = await admin.post(`/api/admin/usage-reviews/${second.recordId}/refund`, { note: "确认不应收费" });
    check("人工退款成功", refunded.status === 200, `${refunded.status} ${refunded.text.slice(0, 100)}`);
    check("退款金额等于预扣", data(refunded)?.refundedCents === 100, JSON.stringify(data(refunded)));
    check("余额回到 +100", (await balanceOf(userId)) === beforeRefund + 100, `${beforeRefund} → ${await balanceOf(userId)}`);
    const againRefund = await admin.post(`/api/admin/usage-reviews/${second.recordId}/refund`, { note: "重复" });
    check("重复退款 409", againRefund.status === 409, String(againRefund.status));
  }

  console.log("\n[C] 并发处理同一条记录");
  {
    const third = await makeReviewRecord(userId, 100, { withTask: false });
    const results = await Promise.all([
      admin.post(`/api/admin/usage-reviews/${third.recordId}/settle`, { costCents: 70, note: "并发 A" }),
      admin.post(`/api/admin/usage-reviews/${third.recordId}/settle`, { costCents: 80, note: "并发 B" }),
      admin.post(`/api/admin/usage-reviews/${third.recordId}/refund`, { note: "并发 C" }),
    ]);
    const succeeded = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);
    check("只有一个请求成功", succeeded.length === 1, results.map((r) => r.status).join(","));
    check("其余返回 409", conflicts.length === 2, results.map((r) => r.status).join(","));
    const row = await queryOne(`SELECT status, cost_cents FROM usage_records WHERE id = ?`, [third.recordId]);
    check("记录状态唯一且确定", ["settled", "refunded"].includes(String(row?.status)), JSON.stringify(row));
  }

  console.log("\n[F] 筛选已处理记录");
  {
    const settledList = await admin.get("/api/admin/usage-reviews?status=settled");
    const refundedList = await admin.get("/api/admin/usage-reviews?status=refunded");
    check("已结算列表包含目标记录", (data(settledList)?.items ?? []).some((i) => i.id === first.recordId), JSON.stringify((data(settledList)?.items ?? []).map((i) => i.id)));
    check("已退款列表包含目标记录", (data(refundedList)?.items ?? []).some((i) => i.id === second.recordId), JSON.stringify((data(refundedList)?.items ?? []).map((i) => i.id)));
    const all = await admin.get("/api/admin/usage-reviews?status=all&limit=100");
    const allIds = (data(all)?.items ?? []).map((i) => i.id);
    check("all 包含已处理记录", allIds.includes(first.recordId) && allIds.includes(second.recordId), JSON.stringify(allIds));
    const pending = await admin.get("/api/admin/usage-reviews?status=review&limit=100");
    check("待处理列表不含已处理记录", !(data(pending)?.items ?? []).some((i) => [first.recordId, second.recordId].includes(i.id)));
  }

  console.log("\n[A] 审计记录");
  {
    const audits = await queryAll(
      `SELECT action, detail FROM audit_logs WHERE target IN (?, ?) ORDER BY id`,
      [`usage:${first.recordId}`, `usage:${second.recordId}`],
    );
    const actions = audits.map((a) => a.action);
    check("写入结算审计", actions.includes("billing.review.settle"), actions.join(","));
    check("写入退款审计", actions.includes("billing.review.refund"), actions.join(","));
    const settleAudit = audits.find((a) => a.action === "billing.review.settle");
    const detail = JSON.parse(String(settleAudit?.detail ?? "{}"));
    check(
      "审计含原状态/目标状态/金额/原因",
      detail.from === "review" && detail.to === "settled" && detail.costCents === 60 && /人工核实/.test(String(detail.note)),
      JSON.stringify(detail).slice(0, 160),
    );
  }

  check("服务端无未捕获异常", !/UnhandledPromiseRejection|async_tx_conflict/.test(serverLog), serverLog.slice(-300));
}

try {
  await main();
} catch (error) {
  console.error("\nReview 管理端测试异常：", error);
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
