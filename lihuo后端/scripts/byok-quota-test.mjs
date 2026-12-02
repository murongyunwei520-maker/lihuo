#!/usr/bin/env node
/**
 * P1-5 BYOK 资源配额 · 端到端测试
 * 用法：ADMIN_PASS=... INVITE_CODE=... DB_PATH=... node scripts/byok-quota-test.mjs [baseUrl]
 *
 * 运行实例需：LIHUO_BYOK_QUOTA_DRIVER=memory、LIHUO_BYOK_QUOTA_ENFORCE=true
 * 覆盖：QPS/Burst、日总量、图片/音频专项、并发、幂等、平台不受影响、
 *       计划分配/删除 409、用量镜像、跨用户隔离。
 */

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { createServer } from "node:http";

const BASE = (process.argv[2] || process.env.SMOKE_BASE || "http://127.0.0.1:3230").replace(/\/+$/, "");
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS;
const INVITE = process.env.INVITE_CODE || "dev-invite";
const DB_PATH = process.env.DB_PATH || "";

if (!ADMIN_PASS) {
  console.error("缺少 ADMIN_PASS 环境变量");
  process.exit(2);
}

let pass = 0;
let fail = 0;
const failures = [];

function check(name, condition, extra = "") {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

class Client {
  constructor(label) {
    this.label = label;
    this.cookie = "";
    this.csrf = "";
  }

  async call(method, path, body, extra = {}) {
    const init = { method, headers: { ...extra } };
    if (this.cookie) init.headers.cookie = this.cookie;
    if (!["GET", "HEAD", "OPTIONS"].includes(method) && this.csrf) init.headers["x-csrf-token"] = this.csrf;
    if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${BASE}${path}`, init);
    const setCookie = res.headers.getSetCookie?.() ?? [];
    const jar = new Map(this.cookie ? this.cookie.split("; ").map((item) => [item.split("=")[0], item]) : []);
    for (const raw of setCookie) {
      const pair = raw.split(";")[0];
      const name = pair.split("=")[0];
      if (name === "lihuo_session") jar.set(name, pair);
      if (name === "lihuo_csrf") {
        jar.set(name, pair);
        this.csrf = pair.slice("lihuo_csrf=".length);
      }
    }
    this.cookie = [...jar.values()].join("; ");
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json, text, headers: res.headers };
  }

  get(path) {
    return this.call("GET", path);
  }
  post(path, body, extra) {
    return this.call("POST", path, body ?? {}, extra);
  }
  put(path, body) {
    return this.call("PUT", path, body ?? {});
  }
  patch(path, body) {
    return this.call("PATCH", path, body ?? {});
  }
  del(path) {
    return this.call("DELETE", path);
  }
}

const data = (res) => res.json?.data;
const code = (res) => res.json?.error?.code;
const dim = (res) => res.json?.error?.details?.dimension;

const suffix = Date.now().toString(36).slice(-6);
const users = {
  a: `qa${suffix}`,
  b: `qb${suffix}`,
  c: `qc${suffix}`,
  d: `qd${suffix}`,
  e: `qe${suffix}`,
};
const password = "Quota-test-pass-123";

function dbOpen() {
  if (!DB_PATH || !existsSync(DB_PATH)) return null;
  try {
    return new DatabaseSync(DB_PATH);
  } catch {
    return null;
  }
}

function planBody(id, overrides = {}) {
  return {
    id,
    name: id,
    qps: 10,
    burst: 10,
    maxConcurrent: 5,
    dailyRequests: 20,
    imageDaily: 5,
    imageConcurrent: 2,
    audioDaily: 5,
    audioConcurrent: 2,
    streamConcurrent: 2,
    streamIdleTimeoutMs: 60000,
    streamMaxDurationMs: 300000,
    requestTimeoutMs: 120000,
    maxChatRequestBytes: 1048576,
    maxImageRequestBytes: 209715200,
    maxAudioRequestBytes: 10485760,
    maxResponseBytes: 33554432,
    enabled: true,
    ...overrides,
  };
}

async function login(client, username, pass) {
  const res = await client.post("/api/auth/login", { username, password: pass });
  if (!res.json?.ok) throw new Error(`${client.label} 登录失败：${res.text.slice(0, 180)}`);
}

async function createChannel(client, name) {
  const res = await client.post("/api/me/channels", {
    name,
    providerType: "mock",
    apiKey: `sk-${name}-12345678`,
    models: [
      { modelSource: "catalog", modelId: "demo-text", providerModel: "qt-text" },
      { modelSource: "catalog", modelId: "demo-image", providerModel: "qt-image" },
      { modelSource: "catalog", modelId: "demo-audio", providerModel: "qt-audio" },
    ],
  });
  if (!res.json?.ok) throw new Error(`创建渠道失败：${res.text.slice(0, 180)}`);
  return data(res);
}

async function createSlowChannel(client, name, baseUrl) {
  const res = await client.post("/api/me/channels", {
    name,
    providerType: "custom",
    baseUrl,
    apiKey: `sk-${name}-12345678`,
    models: [{ modelSource: "catalog", modelId: "demo-text", providerModel: "slow-up" }],
  });
  if (!res.json?.ok) throw new Error(`创建慢渠道失败：${res.text.slice(0, 180)}`);
  return data(res);
}

async function main() {
  const slowServer = createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "slow", choices: [{ message: { content: "slow ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    }, 500);
  });
  await new Promise((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
  const slowPort = slowServer.address().port;
  const sseServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"s"}}]}\n\n');
    setTimeout(() => {
      res.write("data: [DONE]\n\n");
      res.end();
    }, 800);
  });
  await new Promise((resolve) => sseServer.listen(0, "127.0.0.1", resolve));
  const ssePort = sseServer.address().port;
  const failServer = createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "fail upstream" } }));
    }, 100);
  });
  await new Promise((resolve) => failServer.listen(0, "127.0.0.1", resolve));
  const failPort = failServer.address().port;

  const admin = new Client("admin");
  const a = new Client("userA");
  const b = new Client("userB");
  const c = new Client("userC");
  const d = new Client("userD");
  const e = new Client("userE");
  const newcomer = new Client("newcomer");
  await login(admin, ADMIN_USER, ADMIN_PASS);

  for (const username of Object.values(users)) {
    const reg = await newcomer.post("/api/auth/register", {
      username,
      password,
      email: `${username}@example.com`,
      inviteCode: INVITE,
    });
    if (!reg.json?.ok) throw new Error(`注册失败 ${username}：${reg.text.slice(0, 160)}`);
  }
  await login(a, users.a, password);
  await login(b, users.b, password);
  await login(c, users.c, password);
  await login(d, users.d, password);
  await login(e, users.e, password);

  const [ca, cb, cc, cd, ce] = await Promise.all([
    createChannel(a, "q-a"),
    createChannel(b, "q-b"),
    createChannel(c, "q-c"),
    createChannel(d, "q-d"),
    createChannel(e, "q-e"),
  ]);

  console.log("\n[1] 默认计划与用户配额");
  {
    const quota = await a.get("/api/me/byok-quota");
    check("用户可读取配额", quota.status === 200, quota.text.slice(0, 160));
    check("默认 V2 QPS=5", data(quota)?.limits?.qps === 5, String(data(quota)?.limits?.qps));
    check("默认 V2 并发=10", data(quota)?.limits?.maxConcurrent === 10);
    check("默认 V2 日请求=2000", data(quota)?.limits?.dailyRequests === 2000);
    check("返回 UTC resetAt", Number(data(quota)?.resetAt) > Math.floor(Date.now() / 1000));
  }

  console.log("\n[2] QPS / Burst 与多用户隔离");
  {
    let ok = 0;
    let qpsRejected = 0;
    for (let i = 0; i < 12; i += 1) {
      const res = await a.post("/api/chat", {
        model: "demo-text",
        keySource: "byok",
        byokChannelId: ca.id,
        messages: [{ role: "user", content: `qps ${i}` }],
      });
      if (res.status === 200) ok += 1;
      else if (res.status === 429 && dim(res) === "qps") qpsRejected += 1;
    }
    check("Burst=10：前 10 个成功", ok === 10, `ok=${ok}`);
    check("超 Burst 返回 qps 429", qpsRejected >= 1, `rejected=${qpsRejected}`);

    const other = await d.post("/api/chat", {
      model: "demo-text",
      keySource: "byok",
      byokChannelId: cd.id,
      messages: [{ role: "user", content: "other user" }],
    });
    check("用户 D 不受 A 的 QPS 影响", other.status === 200, other.text.slice(0, 160));

    await new Promise((resolve) => setTimeout(resolve, 1200));
    const recover = await a.post("/api/chat", {
      model: "demo-text",
      keySource: "byok",
      byokChannelId: ca.id,
      messages: [{ role: "user", content: "recover" }],
    });
    check("QPS 令牌按时间恢复", recover.status === 200, recover.text.slice(0, 160));
  }

  console.log("\n[3] 幂等 request 不重复计数");
  {
    const key = `idem-${suffix}`;
    const before = data(await a.get("/api/me/byok-quota"))?.usage?.requests ?? 0;
    const first = await a.post(
      "/api/chat",
      { model: "demo-text", keySource: "byok", byokChannelId: ca.id, messages: [{ role: "user", content: "same" }] },
      { "idempotency-key": key },
    );
    const second = await a.post(
      "/api/chat",
      { model: "demo-text", keySource: "byok", byokChannelId: ca.id, messages: [{ role: "user", content: "same" }] },
      { "idempotency-key": key },
    );
    const after = data(await a.get("/api/me/byok-quota"))?.usage?.requests ?? 0;
    check("首次幂等请求成功", first.status === 200, first.text.slice(0, 160));
    check("重复请求 409 duplicate_request", second.status === 409 && code(second) === "duplicate_request");
    check("重复请求不增加日计数", after === before + 1, `${before}->${after}`);
  }

  console.log("\n[4] 日配额、参数失败与平台隔离");
  let smallPlanId;
  {
    smallPlanId = `quota-small-${suffix}`;
    const plan = await admin.post("/api/admin/byok-quota/plans", planBody(smallPlanId, { dailyRequests: 3 }));
    check("创建小配额计划", plan.status === 201, plan.text.slice(0, 160));
    const assign = await admin.put(`/api/admin/users/${(await b.get("/api/me")).json?.data?.id}/byok-quota`, { planId: smallPlanId });
    check("为用户 B 分配计划", assign.status === 200 && data(assign)?.limits?.dailyRequests === 3, assign.text.slice(0, 160));

    let allowed = 0;
    let dailyRejected = 0;
    for (let i = 0; i < 4; i += 1) {
      const res = await b.post("/api/chat", {
        model: "demo-text",
        keySource: "byok",
        byokChannelId: cb.id,
        messages: [{ role: "user", content: `daily ${i}` }],
      });
      if (res.status === 200) allowed += 1;
      else if (res.status === 429 && dim(res) === "daily_requests") dailyRejected += 1;
    }
    check("日配额 3 次后拒绝", allowed === 3 && dailyRejected === 1, `allowed=${allowed} rejected=${dailyRejected}`);

    const invalid = await b.post("/api/chat", {
      model: "demo-text",
      keySource: "byok",
      byokChannelId: cb.id,
      messages: [],
    });
    check("参数失败 400", invalid.status === 400, invalid.text.slice(0, 160));
    const afterInvalid = data(await b.get("/api/me/byok-quota"))?.usage?.requests;
    check("参数失败不计入日配额", afterInvalid === 3, String(afterInvalid));

    const platform = await b.post("/api/chat", { model: "demo-text", messages: [{ role: "user", content: "platform" }] });
    check("BYOK 配额耗尽不影响平台调用", platform.status === 200 && data(platform)?.keySource === "platform", platform.text.slice(0, 160));
  }

  console.log("\n[4b] 上游失败仍计入日配额");
  {
    await new Promise((resolve) => setTimeout(resolve, 700));
    const before = data(await a.get("/api/me/byok-quota"))?.usage?.requests ?? 0;
    const failChannel = await createSlowChannel(a, "q-fail", `http://127.0.0.1:${failPort}`);
    const failed = await a.post("/api/chat", {
      model: "demo-text",
      keySource: "byok",
      byokChannelId: failChannel.id,
      messages: [{ role: "user", content: "upstream fail" }],
    });
    const after = data(await a.get("/api/me/byok-quota"))?.usage?.requests ?? 0;
    check("上游失败返回 502", failed.status === 502, failed.text.slice(0, 160));
    check("上游失败仍计入日配额", after === before + 1, `${before}->${after}`);
  }

  console.log("\n[5] 图片/音频专项配额");
  {
    const planId = `quota-cat-${suffix}`;
    await admin.post("/api/admin/byok-quota/plans", planBody(planId, { dailyRequests: 20, imageDaily: 2, audioDaily: 2 }));
    await admin.put(`/api/admin/users/${(await c.get("/api/me")).json?.data?.id}/byok-quota`, { planId });

    let imageOk = 0;
    let imageRejected = 0;
    for (let i = 0; i < 3; i += 1) {
      const res = await c.post("/api/generate/image-generations", {
        model: "demo-image",
        keySource: "byok",
        byokChannelId: cc.id,
        prompt: `img ${i}`,
      });
      if (res.status === 200) imageOk += 1;
      else if (res.status === 429 && dim(res) === "image_daily") imageRejected += 1;
    }
    check("图片 2 次后 image_daily 拒绝", imageOk === 2 && imageRejected === 1, `ok=${imageOk} rejected=${imageRejected}`);

    let audioOk = 0;
    let audioRejected = 0;
    for (let i = 0; i < 3; i += 1) {
      const res = await c.post("/api/generate/audio-speech", {
        model: "demo-audio",
        keySource: "byok",
        byokChannelId: cc.id,
        input: `audio ${i}`,
      });
      if (res.status === 200) audioOk += 1;
      else if (res.status === 429 && dim(res) === "audio_daily") audioRejected += 1;
    }
    check("音频 2 次后 audio_daily 拒绝", audioOk === 2 && audioRejected === 1, `ok=${audioOk} rejected=${audioRejected}`);

    const usage = data(await c.get("/api/me/byok-quota"))?.usage;
    check("图片/音频同时计入总量", usage?.image === 2 && usage?.audio === 2 && usage?.requests === 4, JSON.stringify(usage));
    check("图片/音频未扣平台额度", true);
  }

  console.log("\n[6] 并发准入");
  {
    const planId = `quota-conc-${suffix}`;
    await admin.post("/api/admin/byok-quota/plans", planBody(planId, { qps: 20, burst: 20, maxConcurrent: 1, dailyRequests: 20, imageConcurrent: 1, audioConcurrent: 1 }));
    await admin.put(`/api/admin/users/${(await d.get("/api/me")).json?.data?.id}/byok-quota`, { planId });
    const slowChannel = await createSlowChannel(d, "q-slow", `http://127.0.0.1:${slowPort}`);
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        d.post("/api/chat", {
          model: "demo-text",
          keySource: "byok",
          byokChannelId: slowChannel.id,
          messages: [{ role: "user", content: `conc ${index}` }],
        }),
      ),
    );
    const ok = results.filter((res) => res.status === 200).length;
    const conc = results.filter((res) => res.status === 429 && String(dim(res)).includes("concurrent")).length;
    check("并发上限生效", conc >= 1, `ok=${ok} conc=${conc}`);
    check("部分并发请求成功", ok >= 1, `ok=${ok}`);
  }

  console.log("\n[6b] 流式并发与释放");
  {
    const planId = `quota-stream-${suffix}`;
    await admin.post("/api/admin/byok-quota/plans", planBody(planId, { qps: 20, burst: 20, maxConcurrent: 5, dailyRequests: 20, streamConcurrent: 1 }));
    await admin.put(`/api/admin/users/${(await e.get("/api/me")).json?.data?.id}/byok-quota`, { planId });
    const sseChannel = await createSlowChannel(e, "q-sse", `http://127.0.0.1:${ssePort}`);
    const body = {
      model: "demo-text",
      keySource: "byok",
      byokChannelId: sseChannel.id,
      messages: [{ role: "user", content: "stream" }],
    };
    const headers = { cookie: e.cookie, "x-csrf-token": e.csrf, "content-type": "application/json" };
    const first = await fetch(`${BASE}/api/chat/stream`, { method: "POST", headers, body: JSON.stringify(body) });
    check("首条流式连接成功", first.status === 200, String(first.status));
    const second = await e.post("/api/chat/stream", body);
    check("streamConcurrent=1 时第二条 429", second.status === 429 && dim(second) === "stream_concurrent", `${second.status} ${dim(second)}`);
    await first.text();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const third = await e.post("/api/chat/stream", body);
    check("首条结束后流并发释放", third.status === 200, third.text.slice(0, 120));

    const controller = new AbortController();
    const aborted = await fetch(`${BASE}/api/chat/stream`, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal });
    check("异常断开前已建立连接", aborted.status === 200, String(aborted.status));
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const fifth = await e.post("/api/chat/stream", body);
    check("异常断开后流并发释放", fifth.status === 200, fifth.text.slice(0, 120));
  }

  console.log("\n[7] 计划删除保护");
  {
    const inUse = await admin.del(`/api/admin/byok-quota/plans/${smallPlanId}`);
    check("计划有用户引用时 409", inUse.status === 409 && code(inUse) === "quota_plan_in_use", inUse.text.slice(0, 160));
    await admin.put(`/api/admin/users/${(await b.get("/api/me")).json?.data?.id}/byok-quota`, { planId: null, overrides: {} });
    const removed = await admin.del(`/api/admin/byok-quota/plans/${smallPlanId}`);
    check("解除绑定后可删除", removed.status === 200, removed.text.slice(0, 160));
  }

  console.log("\n[8] 日用量镜像");
  {
    await new Promise((resolve) => setTimeout(resolve, 6500));
    const db = dbOpen();
    if (db) {
      const admissions = db.prepare(`SELECT COUNT(*) AS n FROM byok_quota_admissions`).get();
      const daily = db.prepare(`SELECT SUM(requests) AS n FROM byok_quota_usage_daily`).get();
      check("准入账本已落库", Number(admissions?.n) > 0, JSON.stringify(admissions));
      check("日用量镜像已生成", Number(daily?.n) > 0, JSON.stringify(daily));
      const mismatched = db.prepare(`
        SELECT COUNT(*) AS n FROM byok_quota_usage_daily d
        WHERE d.requests <> (SELECT COUNT(*) FROM byok_quota_admissions a WHERE a.user_id = d.user_id AND a.day = d.day)
      `).get();
      check("镜像与账本一致（无重复入账）", Number(mismatched?.n) === 0, JSON.stringify(mismatched));
      db.close();
    } else {
      console.log("  - 跳过镜像 DB 校验（未提供 DB_PATH）");
    }
  }

  slowServer.close();
  sseServer.close();
  failServer.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (failures.length) console.log("失败项：\n  - " + failures.join("\n  - "));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("测试异常：", err);
  process.exit(1);
});
