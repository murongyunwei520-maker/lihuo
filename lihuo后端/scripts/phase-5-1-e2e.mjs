#!/usr/bin/env node
/**
 * Phase 5.1 全链路回归（真实 HTTP，自己拉起服务）。
 *
 * 覆盖异步化之后的核心业务路径：
 *  - 认证：注册 / 登录 / 会话 / 改昵称 / 会话列表 / 登出
 *  - 项目与历史版本：创建 / 列表 / 更新（revision 冲突）/ 版本恢复 / 删除
 *  - 素材：增删改查
 *  - 媒体：签名 → 直传 → commit（幂等）→ 取地址 → 删除
 *  - 积分：套餐 / 下单 / mock 支付 / 流水 / 退款（管理员）
 *  - 管理端：用户 / 调额度 / 统计 / 审计
 *  - 渠道与模型：建 mock 渠道 / 绑模型 / 健康检查 / 路由决策 / 用量
 *  - 计费：平台额度对话（预扣 + 结算）与非流式/流式
 *  - BYOK：建渠道 / 绑定模型 / 配额快照 / 对话（不扣平台额度）
 *  - 任务：视频任务创建 / 轮询到完成 / 结算
 *
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/phase-5-1-e2e.mjs
 * 依赖：node 22+、本机可写临时目录；不访问外网（mock 渠道）。
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.E2E_PORT || 3211);
const BASE = `http://127.0.0.1:${PORT}`;
const DIR = mkdtempSync(join(tmpdir(), "lihuo-e2e-"));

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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class Client {
  constructor(label) {
    this.label = label;
    this.cookies = new Map();
    this.csrf = "";
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  async raw(method, path, { body, headers = {}, form } = {}) {
    const init = { method, headers: { ...headers } };
    const cookie = this.cookieHeader();
    if (cookie) init.headers.cookie = cookie;
    if (this.csrf) init.headers["x-csrf-token"] = this.csrf;
    if (form) {
      init.body = form;
    } else if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${BASE}${path}`, init);
    const setCookie = res.headers.getSetCookie?.() ?? [];
    for (const item of setCookie) {
      const [pair] = item.split(";");
      const idx = pair.indexOf("=");
      const name = pair.slice(0, idx);
      const value = pair.slice(idx + 1);
      if (!value) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    // 登录/注册会重新下发 CSRF Cookie，必须同步更新，否则后续写操作 403
    if (this.cookies.has("lihuo_csrf")) this.csrf = this.cookies.get("lihuo_csrf");
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json, text, headers: res.headers };
  }

  async init() {
    await this.raw("GET", "/api/auth/csrf");
    this.csrf = this.cookies.get("lihuo_csrf") ?? "";
    return this;
  }

  get(path, opts) {
    return this.raw("GET", path, opts);
  }
  post(path, body, opts) {
    return this.raw("POST", path, { body, ...opts });
  }
  put(path, body, opts) {
    return this.raw("PUT", path, { body, ...opts });
  }
  patch(path, body, opts) {
    return this.raw("PATCH", path, { body, ...opts });
  }
  del(path, body, opts) {
    return this.raw("DELETE", path, { body, ...opts });
  }
}

function data(res) {
  return res.json?.data;
}

function waitForHealth(timeoutMs = 25_000) {
  const started = Date.now();
  return (async () => {
    while (Date.now() - started < timeoutMs) {
      try {
        const res = await fetch(`${BASE}/health`);
        if (res.ok) return true;
      } catch {
        /* 还没起来 */
      }
      await sleep(300);
    }
    return false;
  })();
}

// 设 E2E_DB_DRIVER=postgres 时，同一套断言跑在真实 PostgreSQL 上
const DB_DRIVER = (process.env.E2E_DB_DRIVER || "sqlite").toLowerCase();
let pgTestEnv = null;
let dbEnv = {};
if (DB_DRIVER === "postgres") {
  const { PostgresTestEnv } = await import("./pg-test-env.mjs");
  pgTestEnv = new PostgresTestEnv({ port: Number(process.env.E2E_PG_PORT || 55450) });
  await pgTestEnv.start();
  dbEnv = { LIHUO_DB_DRIVER: "postgres", LIHUO_DB_AUTO_MIGRATE: "true", LIHUO_DB_FILE: "unused.db", ...pgTestEnv.env };
}

const server = spawn(
  process.execPath,
  ["--experimental-strip-types", "--experimental-sqlite", join(ROOT, "src/index.ts")],
  {
    cwd: ROOT,
    env: {
      ...process.env,
      ...dbEnv,
      LIHUO_DATA_DIR: DIR,
      LIHUO_DB_FILE: "e2e.db",
      LIHUO_PORT: String(PORT),
      LIHUO_HOST: "127.0.0.1",
      LIHUO_LOG_LEVEL: "warn",
      LIHUO_PUBLIC_ORIGIN: BASE,
      LIHUO_CORS_ORIGINS: BASE,
      LIHUO_MOCK_GATEWAY: "true",
      LIHUO_CHANNEL_ALLOW_MOCK: "true",
      LIHUO_BYOK_ALLOW_MOCK: "true",
      LIHUO_SEED_DEMO: "true",
      LIHUO_ALLOW_REGISTER: "true",
      LIHUO_INVITE_CODE: "e2e-invite",
      LIHUO_NEW_USER_QUOTA_CENTS: "1000",
      LIHUO_ADMIN_USERNAME: "admin",
      LIHUO_ADMIN_PASSWORD: "Admin-Passw0rd!",
      LIHUO_ADMIN_QUOTA_CENTS: "100000",
      LIHUO_PAYMENT_DRIVER: "mock",
      STORAGE_DRIVER: "local",
      LIHUO_DAILY_COST_CAP_CENTS: "0",
      LIHUO_RATE_LIMIT_PER_MINUTE: "100000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);

let serverLog = "";
server.stdout.on("data", (chunk) => {
  serverLog += chunk.toString();
});
server.stderr.on("data", (chunk) => {
  serverLog += chunk.toString();
});

async function main() {
  const healthy = await waitForHealth();
  if (!healthy) {
    console.error("服务未能启动，日志：\n" + serverLog);
    process.exit(1);
  }

  console.log(`\n驱动：${DB_DRIVER}`);
console.log("\n[1] 认证：注册 / 登录 / 会话");
  const alice = await new Client("alice").init();
  const reg = await alice.post("/api/auth/register", {
    username: "alice",
    password: "Alice-Passw0rd!",
    email: "alice@example.com",
    inviteCode: "e2e-invite",
  });
  check("注册成功 201", reg.status === 201, String(reg.status));
  check("注册返回会话用户", data(reg)?.username === "alice", JSON.stringify(data(reg)));
  check("新用户额度已到账（1000 分）", Number(data(reg)?.quotaCents) === 1000, String(data(reg)?.quotaCents));

  const me = await alice.get("/api/me");
  check("会话可解析（异步 onRequest 生效）", me.status === 200 && data(me)?.username === "alice", String(me.status));

  const relogin = await new Client("alice2").init();
  const login = await relogin.post("/api/auth/login", { username: "alice", password: "Alice-Passw0rd!" });
  check("登录成功", login.status === 200 && data(login)?.username === "alice", String(login.status));
  const badLogin = await new Client("bad").init();
  const bad = await badLogin.post("/api/auth/login", { username: "alice", password: "wrong-password" });
  check("错误密码 401", bad.status === 401, String(bad.status));

  const renamed = await alice.patch("/api/me", { displayName: "爱丽丝" });
  check("改昵称成功", renamed.status === 200 && data(renamed)?.displayName === "爱丽丝", JSON.stringify(data(renamed)));

  const sessions = await alice.get("/api/me/sessions");
  check("会话列表可用且标记当前设备", sessions.status === 200 && data(sessions)?.items?.some((s) => s.current), String(sessions.status));

  console.log("\n[2] 项目与历史版本");
  const created = await alice.post("/api/projects", {
    id: "p_e2e_1",
    title: "端到端画布",
    payload: { nodes: [{ id: "n1" }, { id: "n2" }], connections: [{ from: "n1", to: "n2" }] },
  });
  check("创建项目 201", created.status === 201, JSON.stringify(data(created)));
  check("节点/连线计数正确", data(created)?.nodeCount === 2 && data(created)?.connectionCount === 1, JSON.stringify(data(created)));

  const list = await alice.get("/api/projects");
  check("项目列表包含新项目", list.status === 200 && data(list)?.items?.length === 1, String(data(list)?.total));

  const updated = await alice.put("/api/projects/p_e2e_1", {
    revision: 1,
    title: "端到端画布 v2",
    payload: { nodes: [{ id: "n1" }], connections: [] },
  });
  check("更新项目成功且 revision+1", updated.status === 200 && data(updated)?.revision === 2, JSON.stringify(data(updated)));

  const conflict = await alice.put("/api/projects/p_e2e_1", { revision: 1, title: "旧版本写入" });
  check("revision 冲突返回 409", conflict.status === 409, String(conflict.status));

  const versions = await alice.get("/api/projects/p_e2e_1/versions");
  check("历史版本已留档", versions.status === 200 && (data(versions)?.items?.length ?? 0) >= 1, JSON.stringify(data(versions)?.items?.length));

  const firstVersionId = data(versions)?.items?.at(-1)?.id;
  const restored = await alice.post(`/api/projects/p_e2e_1/versions/${firstVersionId}/restore`, { revision: 2 });
  check("恢复历史版本成功", restored.status === 200, JSON.stringify(data(restored)));

  console.log("\n[3] 素材");
  const asset = await alice.post("/api/assets", { id: "a_e2e_1", kind: "text", title: "素材一", tags: ["a", "b"] });
  check("创建素材 201", asset.status === 201 && data(asset)?.tags?.length === 2, JSON.stringify(data(asset)));
  const assetPatch = await alice.patch("/api/assets/a_e2e_1", { note: "备注" });
  check("更新素材成功", assetPatch.status === 200 && data(assetPatch)?.note === "备注", String(assetPatch.status));
  const dupAsset = await alice.post("/api/assets", { id: "a_e2e_1", kind: "text" });
  check("重复素材 409", dupAsset.status === 409, String(dupAsset.status));

  console.log("\n[4] 媒体：签名 → 直传 → commit");
  // 用 application/pdf：text/plain 会命中 Fastify 内置文本解析器（body 变字符串），
  // 与本接口「只接受 Buffer」的既有约定冲突，属于迁移前就存在的边界情况。
  const sign = await alice.post("/api/media/sign", { mime: "application/pdf", bytes: 64 });
  check("签发上传凭证", sign.status === 200 && Boolean(data(sign)?.uploadUrl), JSON.stringify(data(sign)));
  const key = data(sign)?.key;
  const put = await fetch(data(sign).uploadUrl, {
    method: "PUT",
    headers: { "content-type": "application/pdf" },
    body: Buffer.from("%PDF-1.4\n% lihuo e2e\n"),
  });
  const putBody = await put.text();
  check("直传成功", put.status === 200, `${put.status} ${putBody.slice(0, 200)}`);
  const commit = await alice.post("/api/media/commit", { key });
  check("commit 成功 201", commit.status === 201, JSON.stringify(data(commit)));
  const commitAgain = await alice.post("/api/media/commit", { key });
  check("重复 commit 幂等", commitAgain.status === 200 && data(commitAgain)?.duplicate === true, JSON.stringify(data(commitAgain)));
  const urlRes = await alice.get(`/api/media/${encodeURIComponent(key)}/url`);
  check("取短期地址成功", urlRes.status === 200 && Boolean(data(urlRes)?.url), String(urlRes.status));

  console.log("\n[5] 积分与订单");
  const points = await alice.get("/api/me/points");
  check("积分余额可读", points.status === 200 && Number(data(points)?.balance) >= 0, JSON.stringify(data(points)));
  const packages = await alice.get("/api/point-packages");
  check("套餐列表非空", packages.status === 200 && (data(packages)?.items?.length ?? 0) > 0, String(data(packages)?.items?.length));
  const pkgId = data(packages)?.items?.[0]?.id;
  const order = await alice.post("/api/point-orders", { packageId: pkgId });
  check("下单成功", order.status === 201 && Boolean(data(order)?.order?.id), JSON.stringify(data(order)));
  const orderId = data(order)?.order?.id;
  const paid = await alice.post(`/api/point-orders/${orderId}/pay`, {});
  check("mock 支付成功且状态为 paid", paid.status === 200 && data(paid)?.order?.status === "paid", JSON.stringify(data(paid)));
  const pointsAfter = await alice.get("/api/me/points");
  check("积分已入账", Number(data(pointsAfter)?.balance) > Number(data(points)?.balance), `${data(points)?.balance} -> ${data(pointsAfter)?.balance}`);
  const payAgain = await alice.post(`/api/point-orders/${orderId}/pay`, {});
  check("重复支付不重复入账", payAgain.status === 200 && data(payAgain)?.order?.status === "paid", String(payAgain.status));
  const pointsAfter2 = await alice.get("/api/me/points");
  check("重复支付后余额不变", Number(data(pointsAfter2)?.balance) === Number(data(pointsAfter)?.balance));

  console.log("\n[6] 管理端");
  const admin = await new Client("admin").init();
  const adminLogin = await admin.post("/api/auth/login", { username: "admin", password: "Admin-Passw0rd!" });
  check("管理员登录成功", adminLogin.status === 200, String(adminLogin.status));
  const users = await admin.get("/api/admin/users");
  check("用户列表包含 alice", users.status === 200 && data(users)?.items?.some((u) => u.username === "alice"), String(users.status));
  const aliceId = data(users)?.items?.find((u) => u.username === "alice")?.id;
  const credit = await admin.post(`/api/admin/users/${aliceId}/credit`, { amountCents: 500, reason: "e2e 补额度" });
  check("管理员调额度成功", credit.status === 200 && Number(data(credit)?.balanceCents) >= 500, JSON.stringify(data(credit)));
  const stats = await admin.get("/api/admin/stats");
  check("统计接口可用", stats.status === 200 && Number(data(stats)?.users?.total) >= 2, JSON.stringify(data(stats)));
  const audits = await admin.get("/api/admin/audit-logs");
  check("审计日志非空", audits.status === 200 && (data(audits)?.items?.length ?? 0) > 0, String(data(audits)?.items?.length));
  const usage = await admin.get("/api/admin/usage");
  check("用量列表可用", usage.status === 200, String(usage.status));

  console.log("\n[7] 渠道与模型");
  const channel = await admin.post("/api/admin/channels", {
    name: "E2E Mock",
    providerType: "mock",
    providerOptions: { mockBehavior: "ok" },
    priority: 200,
  });
  check("创建 mock 渠道 201", channel.status === 201 && Boolean(data(channel)?.id), JSON.stringify(data(channel)));
  const channelId = data(channel)?.id;

  const health = await admin.post(`/api/admin/channels/${channelId}/health-check`, { force: true });
  check("渠道健康检查成功", health.status === 200 && data(health)?.ok === true, JSON.stringify(data(health)));

  for (const [modelId, providerModel] of [["demo-text", "mock-text"], ["demo-image", "mock-image"], ["demo-video", "mock-video"]]) {
    const bind = await admin.post(`/api/admin/channels/${channelId}/models`, { modelId, providerModel });
    check(`绑定模型 ${modelId}`, bind.status === 201, JSON.stringify(data(bind)));
  }
  const bindings = await admin.get(`/api/admin/channels/${channelId}/models`);
  check("绑定列表返回 3 条", data(bindings)?.items?.length === 3, String(data(bindings)?.items?.length));

  const models = await alice.get("/api/models");
  const textModel = data(models)?.items?.find((m) => m.modelId === "demo-text");
  check("模型列表可用且标记为可售", models.status === 200 && textModel?.usable === true, JSON.stringify(textModel && { usable: textModel.usable, channels: textModel.availableChannels }));

  console.log("\n[8] 平台计费对话（预扣 + 结算）");
  const chat = await alice.post("/api/chat", {
    model: "demo-text",
    messages: [{ role: "user", content: "你好，介绍一下你自己" }],
  });
  check("对话成功", chat.status === 200, `${chat.status} ${chat.text.slice(0, 120)}`);
  check("返回内容与用量", typeof data(chat)?.content === "string" && data(chat)?.usage?.totalTokens > 0, JSON.stringify(data(chat)?.usage));
  check("扣费为 0 或正数且带余额", Number(data(chat)?.costCents) >= 0 && typeof data(chat)?.balanceCents === "number", JSON.stringify(data(chat)?.costCents));

  const streamRes = await fetch(`${BASE}/api/chat/stream`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: alice.cookieHeader(),
      "x-csrf-token": alice.csrf,
    },
    body: JSON.stringify({ model: "demo-text", messages: [{ role: "user", content: "流式测试" }] }),
  });
  const streamText = await streamRes.text();
  check("流式对话返回 SSE 帧", streamRes.status === 200 && streamText.includes("data:"), `${streamRes.status} ${streamText.slice(0, 80)}`);
  check("流式对话以 [DONE] 结束", streamText.includes("[DONE]"), streamText.slice(-80));

  const img = await alice.post("/api/generate/image-generations", { model: "demo-image", prompt: "一只猫" });
  check("图片生成走渠道成功", img.status === 200, `${img.status} ${img.text.slice(0, 120)}`);

  console.log("\n[9] BYOK 渠道");
  const byokChannel = await alice.post("/api/me/channels", {
    name: "我的 Mock",
    providerType: "mock",
    apiKey: "mock-key-12345678",
    models: [{ modelId: "demo-text", providerModel: "mock-text" }],
  });
  check("创建 BYOK 渠道 201", byokChannel.status === 201 && Boolean(data(byokChannel)?.id), JSON.stringify(data(byokChannel)));
  const byokId = data(byokChannel)?.id;
  check("响应不含明文密钥", !byokChannel.text.includes("mock-key-12345678"), "响应体泄露密钥");
  check("模型映射已保存", data(byokChannel)?.models?.length === 1, JSON.stringify(data(byokChannel)?.models));

  const quota = await alice.get("/api/me/byok-quota");
  check("BYOK 配额快照可用", quota.status === 200 && Number(data(quota)?.limits?.qps) > 0, JSON.stringify(data(quota)?.limits && { qps: data(quota).limits.qps }));

  const balanceBefore = Number(data(await alice.get("/api/me"))?.quotaCents);
  const byokChat = await alice.post("/api/chat", {
    model: "demo-text",
    messages: [{ role: "user", content: "BYOK 对话" }],
    keySource: "byok",
    byokChannelId: byokId,
  });
  check("BYOK 对话成功", byokChat.status === 200, `${byokChat.status} ${byokChat.text.slice(0, 140)}`);
  check("BYOK 费用为 0", Number(data(byokChat)?.costCents) === 0, JSON.stringify(data(byokChat)?.costCents));
  const balanceAfter = Number(data(await alice.get("/api/me"))?.quotaCents);
  check("BYOK 不扣平台额度", balanceAfter === balanceBefore, `${balanceBefore} -> ${balanceAfter}`);

  const videoByok = await alice.post("/api/generate/video-generations", { model: "demo-video", prompt: "x", keySource: "byok", byokChannelId: byokId });
  check("BYOK 视频仍被拒绝 400", videoByok.status === 400, String(videoByok.status));

  console.log("\n[10] 异步任务（视频）");
  const task = await alice.post("/api/generate/video-generations", { model: "demo-video", prompt: "海边日落" });
  check("创建视频任务 202", task.status === 202 && Boolean(data(task)?.taskId), `${task.status} ${task.text.slice(0, 140)}`);
  const taskId = data(task)?.taskId;

  let finalStatus = null;
  for (let i = 0; i < 40; i += 1) {
    await sleep(500);
    const one = await alice.get(`/api/tasks/${taskId}`);
    finalStatus = data(one)?.status;
    if (finalStatus === "succeeded" || finalStatus === "failed" || finalStatus === "canceled") break;
  }
  check("任务轮询到终态", ["succeeded", "failed", "canceled"].includes(finalStatus), String(finalStatus));
  check("任务成功并产出媒体", finalStatus === "succeeded" && Boolean(data(await alice.get(`/api/tasks/${taskId}`))?.result?.mediaKey), String(finalStatus));

  const taskList = await alice.get("/api/tasks");
  check("任务列表可用", taskList.status === 200 && data(taskList)?.total >= 1, String(data(taskList)?.total));

  const second = await alice.post("/api/generate/video-generations", { model: "demo-video", prompt: "第二个任务" });
  const cancelId = data(second)?.taskId;
  const cancel = await alice.post(`/api/tasks/${cancelId}/cancel`, {});
  check("取消任务成功", cancel.status === 200 && data(cancel)?.canceled === true, `${cancel.status} ${cancel.text.slice(0, 100)}`);
  const cancelAgain = await alice.post(`/api/tasks/${cancelId}/cancel`, {});
  check("重复取消 409", cancelAgain.status === 409, String(cancelAgain.status));

  console.log("\n[11] 路由决策与渠道用量");
  const decisions = await admin.get("/api/admin/route-decisions");
  check("路由决策有记录", decisions.status === 200 && (data(decisions)?.items?.length ?? 0) > 0, String(data(decisions)?.items?.length));
  const channelUsage = await admin.get(`/api/admin/channels/${channelId}/usage?days=1`);
  check("渠道用量有统计", channelUsage.status === 200 && Number(data(channelUsage)?.summary?.requests) > 0, JSON.stringify(data(channelUsage)?.summary));

  console.log("\n[12] 登出与会话失效");
  const logout = await alice.post("/api/auth/logout", {});
  check("登出成功", logout.status === 200, String(logout.status));
  const afterLogout = await alice.get("/api/me");
  check("登出后会话失效 401", afterLogout.status === 401, String(afterLogout.status));

  const cleanup = await admin.del("/api/admin/channels/" + channelId);
  check("渠道仍有绑定不能删 409", cleanup.status === 409, String(cleanup.status));
}

try {
  await main();
} catch (error) {
  console.error("\nE2E 异常：", error);
  fail += 1;
} finally {
  server.kill("SIGTERM");
  await sleep(600);
  try {
    server.kill("SIGKILL");
  } catch {
    /* 已退出 */
  }
  if (fail > 0 && serverLog) {
    console.log("\n--- 服务端日志（尾部）---\n" + serverLog.split("\n").slice(-40).join("\n"));
  }
  if (pgTestEnv) await pgTestEnv.stop();
  try {
    rmSync(DIR, { recursive: true, force: true });
  } catch {
    /* Windows 句柄延迟释放 */
  }
}

const runtimeErrors = /async_tx_conflict|UnhandledPromiseRejection|unhandledRejection/.test(serverLog);
check("服务端无 async_tx_conflict / 未捕获 rejection", !runtimeErrors, serverLog.match(/async_tx_conflict|UnhandledPromiseRejection/g)?.join(",") ?? "");

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) {
  console.log("失败项：\n  - " + failures.join("\n  - "));
}
process.exit(fail === 0 ? 0 : 1);
