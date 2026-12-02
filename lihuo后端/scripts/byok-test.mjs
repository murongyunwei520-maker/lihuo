#!/usr/bin/env node
/**
 * P1-2 BYOK 用户自带密钥 · 端到端测试
 * 用法：node scripts/byok-test.mjs [baseUrl]
 * 环境变量：ADMIN_PASS（必填）、DB_PATH（可选，用于校验密文与账务隔离）、INVITE_CODE
 *
 * 覆盖：密钥增删改查与脱敏、跨用户隔离、默认密钥、换钥失效、加密存储、
 *       BYOK 不扣额度、不计渠道成本、Provider 与模型不匹配、上游 401、
 *       测试限流、请求体携带密钥被拒、并发、平台模式对照。
 */

import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";

const BASE = (process.argv[2] || process.env.SMOKE_BASE || "http://127.0.0.1:3218").replace(/\/+$/, "");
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

  async call(method, path, body, headers = {}) {
    const init = { method, headers: { ...headers } };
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
    return { status: res.status, json, text };
  }

  get(path) {
    return this.call("GET", path);
  }
  post(path, body) {
    return this.call("POST", path, body ?? {});
  }
  patch(path, body) {
    return this.call("PATCH", path, body ?? {});
  }
  put(path, body) {
    return this.call("PUT", path, body ?? {});
  }
  del(path) {
    return this.call("DELETE", path);
  }
}

const data = (res) => res.json?.data;
const code = (res) => res.json?.error?.code;

function dbOpen() {
  if (!DB_PATH || !existsSync(DB_PATH)) return null;
  try {
    return new DatabaseSync(DB_PATH);
  } catch {
    return null;
  }
}

/** 假上游：所有请求都返回 401，用来验证无效密钥的处理 */
function startUnauthorizedServer() {
  return new Promise((resolve) => {
    const server = createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Incorrect API key provided: sk-live-****" } }));
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, port: address.port });
    });
  });
}

const suffix = Date.now().toString(36).slice(-6);
const userA = `byoka${suffix}`;
const userB = `byokb${suffix}`;
const keySecretA = `sk-user-a-SECRET-${suffix}-1234`;
const keySecretA2 = `sk-user-a-ROTATED-${suffix}-5678`;
const keySecretB = `sk-user-b-SECRET-${suffix}-9999`;

async function main() {
  const admin = new Client("admin");
  const a = new Client("userA");
  const b = new Client("userB");
  const newcomer = new Client("newcomer");
  await login(admin, ADMIN_USER, ADMIN_PASS);

  for (const name of [userA, userB]) {
    const reg = await newcomer.post("/api/auth/register", {
      username: name,
      password: "P1-byok-pass-123",
      email: `${name}@example.com`,
      inviteCode: INVITE,
    });
    if (!reg.json?.ok) throw new Error(`注册失败：${reg.text.slice(0, 160)}`);
  }
  await login(a, userA, "P1-byok-pass-123");
  await login(b, userB, "P1-byok-pass-123");

  console.log("\n[1] Provider 目录与参数校验");
  const providers = await a.get("/api/byok/providers");
  {
    const values = (data(providers)?.items ?? []).map((item) => item.value);
    check("返回支持的 Provider", ["openai", "anthropic", "gemini"].every((item) => values.includes(item)), values.join(","));
    const openai = (data(providers)?.items ?? []).find((item) => item.value === "openai");
    check("OpenAI 有官方默认端点", typeof openai?.defaultBaseUrl === "string" && openai.defaultBaseUrl.startsWith("https://"));
    const newapi = (data(providers)?.items ?? []).find((item) => item.value === "newapi");
    check("New-API 必须填写 Base URL", newapi?.baseUrlRequired === true);

    const spoof = await a.post("/api/me/keys", { name: "x", providerType: "openai'; DROP TABLE users;--", apiKey: keySecretA });
    check("伪造 Provider 被拒", spoof.status === 400 && code(spoof) === "invalid_provider");

    const shortKey = await a.post("/api/me/keys", { name: "x", providerType: "openai", apiKey: "abc" });
    check("过短的 Key 被拒", shortKey.status === 400 && code(shortKey) === "invalid_api_key");

    const noUrl = await a.post("/api/me/keys", { name: "x", providerType: "newapi", apiKey: keySecretA });
    check("New-API 缺少 Base URL 被拒", noUrl.status === 400 && code(noUrl) === "base_url_required");
  }

  console.log("\n[2] 密钥创建与加密存储");
  let keyA;
  {
    const created = await a.post("/api/me/keys", { name: "我的 OpenAI Key", providerType: "openai", apiKey: keySecretA });
    keyA = data(created);
    check("创建密钥 201", created.status === 201, created.text.slice(0, 160));
    check("只返回脱敏 hint", keyA?.apiKeyHint === "••••1234", keyA?.apiKeyHint);
    check("响应不含明文", !created.text.includes(keySecretA) && !created.text.includes("SECRET"));
    check("响应不含密文字段", !created.text.toLowerCase().includes("cipher"));

    const list = await a.get("/api/me/keys");
    check("列表不含明文", !list.text.includes(keySecretA) && !list.text.includes("SECRET"));
    check("列表项数为 1", (data(list)?.items ?? []).length === 1);

    const db = dbOpen();
    if (db) {
      const row = db.prepare(`SELECT api_key_cipher, api_key_hint, api_key_version FROM user_api_keys WHERE id = ?`).get(keyA.id);
      check("数据库是 v1 密文", typeof row?.api_key_cipher === "string" && row.api_key_cipher.startsWith("v1."));
      check("数据库无明文", !String(row?.api_key_cipher ?? "").includes(keySecretA));
      check("数据库只存 hint", row?.api_key_hint === "••••1234");
      db.close();
    } else {
      console.log("  - 跳过数据库校验（未提供 DB_PATH）");
    }
  }

  console.log("\n[3] 用户隔离");
  {
    const listB = await b.get("/api/me/keys");
    check("用户 B 看不到用户 A 的密钥", (data(listB)?.items ?? []).length === 0);

    const patchB = await b.patch(`/api/me/keys/${keyA.id}`, { name: "抢走" });
    check("用户 B 改不了用户 A 的密钥（404）", patchB.status === 404 && code(patchB) === "byok_key_not_found");

    const rotateB = await b.put(`/api/me/keys/${keyA.id}/key`, { apiKey: keySecretB });
    check("用户 B 换不了用户 A 的密钥（404）", rotateB.status === 404);

    const delB = await b.del(`/api/me/keys/${keyA.id}`);
    check("用户 B 删不了用户 A 的密钥（404）", delB.status === 404);

    const testB = await b.post(`/api/me/keys/${keyA.id}/test`, {});
    check("用户 B 测不了用户 A 的密钥（404）", testB.status === 404);

    const usageB = await b.get(`/api/me/keys/${keyA.id}/usage`);
    check("用户 B 读不了用户 A 的调用记录（404）", usageB.status === 404);

    const chatB = await b.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "hi" }],
      keySource: "byok",
      apiKeyId: keyA.id,
    });
    check("用户 B 不能用用户 A 的密钥调用（404）", chatB.status === 404 && code(chatB) === "byok_key_not_found");
  }

  console.log("\n[4] 默认密钥");
  let keyA2;
  {
    const created = await a.post("/api/me/keys", { name: "备用 Key", providerType: "openai", apiKey: keySecretA2 });
    keyA2 = data(created);
    const list = await a.get("/api/me/keys");
    const defaults = (data(list)?.items ?? []).filter((item) => item.isDefault);
    check("默认密钥唯一", defaults.length === 1, String(defaults.length));
    check("首个密钥自动成为默认", defaults[0]?.id === keyA.id);

    const switched = await a.patch(`/api/me/keys/${keyA2.id}`, { isDefault: true });
    check("可以切换默认密钥", data(switched)?.isDefault === true);
    const list2 = await a.get("/api/me/keys");
    check("切换后仍然只有一个默认", (data(list2)?.items ?? []).filter((item) => item.isDefault).length === 1);
    check("默认已指向新密钥", (data(list2)?.items ?? []).find((item) => item.isDefault)?.id === keyA2.id);
  }

  console.log("\n[5] 换钥后旧密钥失效");
  {
    const rotated = await a.put(`/api/me/keys/${keyA.id}/key`, { apiKey: "sk-user-a-NEWKEY-7777" });
    check("换钥成功且版本递增", data(rotated)?.apiKeyVersion === 2, rotated.text.slice(0, 120));
    check("换钥后 hint 更新", data(rotated)?.apiKeyHint === "••••7777");
    const db = dbOpen();
    if (db) {
      const row = db.prepare(`SELECT api_key_cipher FROM user_api_keys WHERE id = ?`).get(keyA.id);
      check("密文已覆盖且不含旧明文", !String(row?.api_key_cipher ?? "").includes(keySecretA));
      db.close();
    }
  }

  console.log("\n[6] BYOK 调用：不扣额度、不计渠道成本");
  let mockKey;
  {
    const created = await a.post("/api/me/keys", { name: "本地 Mock", providerType: "mock", apiKey: "sk-mock-key-12345678" });
    mockKey = data(created);
    check("创建 mock 密钥", created.status === 201, created.text.slice(0, 160));

    const db = dbOpen();
    const beforeUsage = db
      ? db.prepare(`SELECT COALESCE(SUM(requests),0) AS n, COALESCE(SUM(upstream_cost_micros),0) AS cost FROM channel_model_usage_daily`).get()
      : null;
    const balanceBefore = data(await a.get("/api/me"))?.quotaCents;

    const chat = await a.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "byok hello" }],
      keySource: "byok",
      apiKeyId: mockKey.id,
    });
    check("BYOK 对话成功", chat.status === 200, chat.text.slice(0, 200));
    check("BYOK 返回 keySource=byok", data(chat)?.keySource === "byok");
    check("BYOK 不扣平台额度", data(chat)?.costCents === 0);

    const balanceAfter = data(await a.get("/api/me"))?.quotaCents;
    check("余额保持不变", balanceBefore === balanceAfter, `${balanceBefore} -> ${balanceAfter}`);

    const usage = await admin.get("/api/admin/usage?limit=1");
    const row = data(usage)?.items?.[0];
    check("用量标记为 byok", row?.key_source === "byok", JSON.stringify(row ?? {}).slice(0, 200));
    check("BYOK 消费为 0", row?.cost_cents === 0);
    check("BYOK 不记上游成本", row?.upstream_cost_micros === 0);
    check("BYOK 记录了密钥 ID", row?.byok_key_id === mockKey.id);
    check("BYOK 不占渠道", !row?.channel_id);

    if (db && beforeUsage) {
      const afterUsage = db.prepare(`SELECT COALESCE(SUM(requests),0) AS n, COALESCE(SUM(upstream_cost_micros),0) AS cost FROM channel_model_usage_daily`).get();
      check("渠道成本表未被 BYOK 写入", Number(afterUsage.n) === Number(beforeUsage.n) && Number(afterUsage.cost) === Number(beforeUsage.cost), JSON.stringify(afterUsage));
    }

    const decisions = await admin.get("/api/admin/route-decisions?limit=3");
    check("路由记录来源为 byok", (data(decisions)?.items ?? []).some((item) => item.key_source === "byok" && item.reason === "byok"));
  }

  console.log("\n[7] PLATFORM 对照：正常扣费");
  {
    const before = data(await a.get("/api/me"))?.quotaCents;
    const chat = await a.post("/api/chat", { model: "demo-text", messages: [{ role: "user", content: "platform" }] });
    const after = data(await a.get("/api/me"))?.quotaCents;
    check("平台模式标识正确", data(chat)?.keySource === "platform");
    check("平台模式扣费", after < before, `${before} -> ${after}`);
  }

  console.log("\n[8] Provider 与模型不匹配");
  {
    const created = await a.post("/api/me/keys", { name: "Gemini Key", providerType: "gemini", apiKey: "sk-gemini-key-12345678" });
    const chat = await a.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "mismatch" }],
      keySource: "byok",
      apiKeyId: data(created)?.id,
    });
    check("渠道未配置该模型时报错", chat.status === 400 && code(chat) === "byok_model_not_configured", chat.text.slice(0, 200));
  }

  console.log("\n[9] 无效密钥与测试限流");
  {
    const { server, port } = await startUnauthorizedServer();
    try {
      // 造一个 openai 渠道 + 模型绑定，让这个 Key 有可用的上游映射
      const channel = await admin.post("/api/admin/channels", {
        name: `OpenAI-${suffix}`,
        providerType: "openai",
        baseUrl: "https://api.openai.com",
        apiKey: "sk-placeholder-12345678",
      });
      const channelId = data(channel)?.id;
      const model = await admin.post("/api/admin/models", {
        modelId: `byok-openai-${suffix}`,
        displayName: "BYOK OpenAI",
        capability: "text",
        enabled: true,
        price: { inCentsPer1k: 10, outCentsPer1k: 10 },
      });
      check("创建测试模型", model.status === 201, model.text.slice(0, 160));
      const bind = await admin.post(`/api/admin/channels/${channelId}/models`, {
        modelId: `byok-openai-${suffix}`,
        providerModel: `byok-openai-${suffix}`,
        supportsStreaming: true,
      });
      check("绑定 openai 映射", bind.status === 201, bind.text.slice(0, 160));

      const created = await a.post("/api/me/keys", {
        name: "本地 401",
        providerType: "openai",
        apiKey: "sk-live-INVALID-0000",
        baseUrl: `http://127.0.0.1:${port}`,
      });
      const badKey = data(created);
      check("创建指向本地 401 服务的密钥", created.status === 201, created.text.slice(0, 200));

      const test = await a.post(`/api/me/keys/${badKey.id}/test`, {});
      check("测试连接识别出鉴权失败", data(test)?.ok === false && data(test)?.status === 401, JSON.stringify(data(test) ?? {}).slice(0, 200));
      check("测试失败不泄漏密钥", !test.text.includes("sk-live-INVALID-0000"));

      const testAgain = await a.post(`/api/me/keys/${badKey.id}/test`, {});
      check("测试连接有频率限制（429）", testAgain.status === 429 && code(testAgain) === "byok_test_too_frequent", String(testAgain.status));

      const chat = await a.post("/api/chat", {
        model: `byok-openai-${suffix}`,
        messages: [{ role: "user", content: "invalid" }],
        keySource: "byok",
        apiKeyId: badKey.id,
      });
      check("上游 401 返回明确错误码", chat.status === 401 && code(chat) === "byok_key_invalid", chat.text.slice(0, 200));
      check("错误响应不含密钥", !chat.text.includes("sk-live-INVALID-0000"));

      const keyAfter = data(await a.get("/api/me/keys")).items.find((item) => item.id === badKey.id);
      check("记录最近调用状态", keyAfter?.lastCallStatus === "failed" && keyAfter?.failCount >= 1, JSON.stringify(keyAfter ?? {}).slice(0, 160));
      check("记录最近错误信息", typeof keyAfter?.lastError === "string" && keyAfter.lastError.length > 0);
    } finally {
      server.close();
    }
  }

  console.log("\n[10] 请求体不得携带密钥");
  {
    const withKey = await a.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "x" }],
      apiKey: "sk-should-not-pass-123456",
    });
    check("请求体带 apiKey 被拒", withKey.status === 400 && code(withKey) === "api_key_in_request");

    const mismatch = await a.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "x" }],
      keySource: "platform",
      apiKeyId: keyA.id,
    });
    check("平台模式带 apiKeyId 被拒", mismatch.status === 400 && code(mismatch) === "key_source_mismatch");

    const video = await a.post("/api/generate/video-generations", {
      model: "demo-video",
      prompt: "cat",
      keySource: "byok",
    });
    check("BYOK 视频任务被拒", video.status === 400 && code(video) === "byok_video_unsupported", video.text.slice(0, 160));
  }

  console.log("\n[11] 删除密钥后不可再用");
  {
    const temp = data(await a.post("/api/me/keys", { name: "待删除", providerType: "mock", apiKey: "sk-temp-key-12345678" }));
    const deleted = await a.del(`/api/me/keys/${temp.id}`);
    check("删除密钥成功", deleted.status === 200);
    const list = await a.get("/api/me/keys");
    check("列表不再包含已删除密钥", !(data(list)?.items ?? []).some((item) => item.id === temp.id));

    const chat = await a.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "after delete" }],
      keySource: "byok",
      apiKeyId: temp.id,
    });
    check("删除后不能再调用", chat.status === 404 && code(chat) === "byok_key_not_found");

    const db = dbOpen();
    if (db) {
      const row = db.prepare(`SELECT api_key_cipher, deleted_at FROM user_api_keys WHERE id = ?`).get(temp.id);
      check("删除后密文被清空", !row?.api_key_cipher, JSON.stringify(row ?? {}).slice(0, 120));
      check("删除后标记 deleted_at", Number(row?.deleted_at ?? 0) > 0);
      db.close();
    }
  }

  console.log("\n[12] 并发与默认密钥调用");
  {
    const balanceBefore = data(await a.get("/api/me"))?.quotaCents;
    // 把 mock 密钥设为默认，才能验证「不传 apiKeyId 时使用默认密钥」
    await a.patch(`/api/me/keys/${mockKey.id}`, { isDefault: true });
    const [r1, r2] = await Promise.all([
      a.post("/api/chat", { model: "demo-text", messages: [{ role: "user", content: "c1" }], keySource: "byok", apiKeyId: mockKey.id }),
      a.post("/api/chat", { model: "demo-text", messages: [{ role: "user", content: "c2" }], keySource: "byok", apiKeyId: mockKey.id }),
    ]);
    const balanceAfter = data(await a.get("/api/me"))?.quotaCents;
    check("并发 BYOK 都成功", r1.status === 200 && r2.status === 200, `${r1.status}/${r2.status}`);
    check("并发 BYOK 不扣额度", balanceBefore === balanceAfter, `${balanceBefore} -> ${balanceAfter}`);

    const byDefault = await a.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "default key" }],
      keySource: "byok",
    });
    check("不传 apiKeyId 时使用默认密钥", byDefault.status === 200, byDefault.text.slice(0, 160));

    const noDefault = await b.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "no default" }],
      keySource: "byok",
    });
    check("没有默认密钥时给出明确错误", noDefault.status === 400 && code(noDefault) === "byok_no_default_key");
  }

  console.log("\n[13] 最近调用记录与管理员隔离");
  {
    const usage = await a.get(`/api/me/keys/${mockKey.id}/usage`);
    const items = data(usage)?.items ?? [];
    check("能查到该密钥的调用记录", items.length > 0, String(items.length));
    check("调用记录含模型与用量", Boolean(items[0]?.model) && items[0]?.prompt_tokens >= 0);

    const adminUsage = await admin.get("/api/admin/usage?limit=20");
    check("管理员用量列表不含用户密钥明文", !adminUsage.text.includes(keySecretA) && !adminUsage.text.includes("SECRET"));

    const adminKeys = await admin.get("/api/admin/keys");
    check("没有管理员读取用户密钥的接口（404）", adminKeys.status === 404, String(adminKeys.status));

    const keyList = await a.get("/api/me/keys");
    const target = (data(keyList)?.items ?? []).find((item) => item.id === mockKey.id);
    check("密钥条目记录最近调用", target?.lastUsedAt > 0 && target?.callCount >= 1, JSON.stringify(target ?? {}).slice(0, 160));
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (failures.length) console.log("失败项：\n  - " + failures.join("\n  - "));
  process.exit(fail === 0 ? 0 : 1);
}

async function login(client, username, password) {
  const res = await client.post("/api/auth/login", { username, password });
  if (!res.json?.ok) throw new Error(`${client.label} 登录失败：${res.text.slice(0, 200)}`);
}

main().catch((err) => {
  console.error("测试异常：", err);
  process.exit(1);
});
