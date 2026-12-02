#!/usr/bin/env node
/**
 * P1 渠道管理中心 · 端到端测试
 * 用法：node scripts/channel-test.mjs [baseUrl]
 * 环境变量：ADMIN_PASS（必填）、DB_PATH（可选，用于验证密钥密文）、INVITE_CODE
 *
 * 覆盖：权限隔离、密钥加密/脱敏/轮换、SSRF、CRUD、绑定、优先级/权重、
 *       健康过滤、故障切换、能力匹配、并发限制、计费分离、New-API 迁移兼容、审计。
 */

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";

const BASE = (process.argv[2] || process.env.SMOKE_BASE || "http://127.0.0.1:3210").replace(/\/+$/, "");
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
  post(path, body, headers) {
    return this.call("POST", path, body ?? {}, headers);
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

async function login(client, username, password) {
  const res = await client.post("/api/auth/login", { username, password });
  if (!res.json?.ok) throw new Error(`${client.label} 登录失败：${res.text.slice(0, 200)}`);
}

function dbOpen() {
  if (!DB_PATH || !existsSync(DB_PATH)) return null;
  try {
    return new DatabaseSync(DB_PATH);
  } catch {
    return null;
  }
}

const suffix = Date.now().toString(36).slice(-6);
const chatModel = `p1-chat-${suffix}`;
const videoModel = `p1-video-${suffix}`;
const guardModel = `p1-guard-${suffix}`;
const concModel = `p1-conc-${suffix}`;
const plainKey = `sk-plain-${suffix}-SECRET-1234`;
const rotatedKey = `sk-rotated-${suffix}-SECRET-9876`;

async function main() {
  const admin = new Client("admin");
  const user = new Client("user");
  const anon = new Client("anon");
  const newcomer = new Client("newcomer");
  await login(admin, ADMIN_USER, ADMIN_PASS);

  const username = `p1u${suffix}`;
  const reg = await newcomer.post("/api/auth/register", {
    username,
    password: "P1-test-pass-123",
    email: `${username}@example.com`,
    inviteCode: INVITE,
  });
  if (!reg.json?.ok) throw new Error(`注册失败：${reg.text.slice(0, 200)}`);
  await login(user, username, "P1-test-pass-123");

  console.log("\n[1] 管理接口权限隔离");
  {
    const a = await anon.get("/api/admin/channels");
    check("未登录读渠道列表 401", a.status === 401);
    const b = await user.get("/api/admin/channels");
    check("普通用户读渠道列表 403", b.status === 403);
    const c = await user.post("/api/admin/channels", { name: "x", providerType: "mock" });
    check("普通用户建渠道 403", c.status === 403);
    const d = await user.get("/api/admin/route-decisions");
    check("普通用户读路由决策 403", d.status === 403);
  }

  console.log("\n[2] 渠道 CRUD 与密钥安全");
  let channelA;
  let channelB;
  let channelC;
  let channelD;
  let channelE;
  let channelF;
  let channelAuth;
  let tempChannel;
  {
    const created = await admin.post("/api/admin/channels", {
      name: `OpenAI-${suffix}`,
      providerType: "openai",
      baseUrl: "https://127.0.0.1:8443",
      apiKey: plainKey,
      priority: 100,
      weight: 100,
      maxConcurrency: 8,
    });
    channelAuth = data(created);
    check("创建渠道 201", created.status === 201, created.text.slice(0, 200));
    check("返回脱敏 hint", channelAuth?.apiKeyHint === "••••1234", channelAuth?.apiKeyHint);
    check("响应不含明文密钥", !created.text.includes(plainKey));
    check("响应不含密文字段", !created.text.includes("api_key_cipher") && !created.text.includes("apiKeyCipher"));

    const list = await admin.get("/api/admin/channels");
    check("列表不泄漏明文", !list.text.includes(plainKey) && !list.text.includes("SECRET"));
    check("列表包含新渠道", data(list)?.items?.some((item) => item.id === channelAuth?.id) === true);

    const db = dbOpen();
    if (db) {
      const row = db.prepare(`SELECT api_key_cipher, api_key_hint, api_key_version FROM channels WHERE id = ?`).get(channelAuth.id);
      check("数据库存的是 v1 密文", typeof row?.api_key_cipher === "string" && row.api_key_cipher.startsWith("v1."));
      check("数据库无明文密钥", !String(row?.api_key_cipher ?? "").includes(plainKey));
      check("数据库只存 hint", row?.api_key_hint === "••••1234");
      db.close();
    } else {
      console.log("  - 跳过数据库校验（未提供 DB_PATH）");
    }

    const patched = await admin.patch(`/api/admin/channels/${channelAuth.id}`, { name: `OpenAI-renamed-${suffix}`, priority: 110 });
    check("修改渠道成功", patched.status === 200 && data(patched)?.name === `OpenAI-renamed-${suffix}`);
    check("修改后优先级生效", data(patched)?.priority === 110);

    const rotated = await admin.put(`/api/admin/channels/${channelAuth.id}/key`, { apiKey: rotatedKey });
    check("换钥成功且版本递增", data(rotated)?.keyVersion === 2, rotated.text.slice(0, 120));
    check("换钥后 hint 更新", data(rotated)?.apiKeyHint === "••••9876");
    const db2 = dbOpen();
    if (db2) {
      const row = db2.prepare(`SELECT api_key_cipher FROM channels WHERE id = ?`).get(channelAuth.id);
      check("换钥后密文已变", typeof row?.api_key_cipher === "string" && !row.api_key_cipher.includes(plainKey));
      db2.close();
    }

    const mock = await admin.post("/api/admin/channels", {
      name: `Mock-A-${suffix}`,
      providerType: "mock",
      priority: 100,
      weight: 100,
      maxConcurrency: 8,
      providerOptions: { mockBehavior: "ok" },
    });
    channelA = data(mock);
    check("创建 mock 渠道（免 URL/Key）", mock.status === 201, mock.text.slice(0, 160));

    const fileScheme = await admin.post("/api/admin/channels", {
      name: "bad-scheme",
      providerType: "openai",
      baseUrl: "file:///etc/passwd",
      apiKey: "sk-x-12345678",
    });
    check("拒绝 file:// Base URL", fileScheme.status === 400 && code(fileScheme) === "unsafe_base_url");

    const metadata = await admin.post("/api/admin/channels", {
      name: "metadata",
      providerType: "openai",
      baseUrl: "http://169.254.169.254/latest/meta-data",
      apiKey: "sk-x-12345678",
    });
    check("拒绝云元数据地址", metadata.status === 400 && code(metadata) === "unsafe_base_url", metadata.text.slice(0, 160));

    const optionsSsrf = await admin.post("/api/admin/channels", {
      name: "options-ssrf",
      providerType: "openai",
      baseUrl: "https://127.0.0.1:8443",
      apiKey: "sk-x-12345678",
      providerOptions: { apiRoot: "http://169.254.169.254/v1" },
    });
    check("providerOptions.apiRoot 同样过 SSRF 校验", optionsSsrf.status === 400 && code(optionsSsrf) === "unsafe_base_url");

    const noKey = await admin.post("/api/admin/channels", {
      name: "no-key",
      providerType: "openai",
      baseUrl: "https://127.0.0.1:8443",
    });
    check("非 mock 渠道必须带 Key", noKey.status === 400 && code(noKey) === "api_key_required");

    const badHeader = await admin.post("/api/admin/channels", {
      name: "bad-header",
      providerType: "mock",
      extraHeaders: { authorization: "x" },
    });
    check("禁止覆盖 Authorization 头", badHeader.status === 400);
  }

  console.log("\n[3] 模型与渠道绑定");
  {
    const m1 = await admin.post("/api/admin/models", {
      modelId: chatModel,
      displayName: "P1 对话",
      capability: "text",
      enabled: true,
      price: { inCentsPer1k: 100, outCentsPer1k: 200 },
      contextLength: 32000,
      maxOutputTokens: 4096,
      supportsTools: true,
    });
    check("创建文本模型", m1.status === 201, m1.text.slice(0, 200));

    const v1 = await admin.post("/api/admin/models", {
      modelId: videoModel,
      displayName: "P1 视频",
      capability: "video",
      enabled: true,
      centsPerCall: 50,
    });
    check("创建视频模型", v1.status === 201, v1.text.slice(0, 200));

    const bindA = await admin.post(`/api/admin/channels/${channelA.id}/models`, {
      modelId: chatModel,
      providerModel: `${chatModel}-upstream`,
      supportsStreaming: true,
      supportsVision: false,
      supportsTools: true,
      contextLength: 32000,
      upstreamInMicrosPer1k: 100000,
      upstreamOutMicrosPer1k: 200000,
    });
    check("绑定模型到渠道 A", bindA.status === 201, bindA.text.slice(0, 200));

    const createdB = await admin.post("/api/admin/channels", {
      name: `Mock-B-${suffix}`,
      providerType: "mock",
      priority: 50,
      weight: 100,
    });
    channelB = data(createdB);
    const bindB = await admin.post(`/api/admin/channels/${channelB.id}/models`, {
      modelId: chatModel,
      providerModel: chatModel,
      supportsStreaming: true,
      supportsTools: true,
    });
    check("同一模型绑定第二个渠道", bindB.status === 201, bindB.text.slice(0, 160));

    const dup = await admin.post(`/api/admin/channels/${channelB.id}/models`, {
      modelId: chatModel,
      providerModel: chatModel,
    });
    check("同渠道重复上游模型名被拒", dup.status === 409);

    const detail = await admin.get(`/api/admin/channels/${channelA.id}`);
    check("渠道详情包含绑定", Array.isArray(data(detail)?.bindings) && data(detail).bindings.length === 1);
  }

  console.log("\n[4] 路由、计费与成本分离");
  {
    const chat = await user.post("/api/chat", {
      model: chatModel,
      messages: [{ role: "user", content: "hello world" }],
    });
    check("对话成功", chat.status === 200 && typeof data(chat)?.content === "string", chat.text.slice(0, 200));
    check("对话协议未变（content/model/usage）", Boolean(data(chat)?.model === chatModel && data(chat)?.usage?.promptTokens === 12));

    const usage = await admin.get("/api/admin/usage?limit=1");
    const row = data(usage)?.items?.[0];
    check("用量流水记录渠道", row?.channel_id === channelA.id, JSON.stringify(row ?? {}).slice(0, 160));
    check("用量流水记录上游模型名", row?.provider_model === `${chatModel}-upstream`);
    check("售价按 token 计费", row?.cost_cents === 4, `cost=${row?.cost_cents}`);
    check("上游成本独立记录（微分）", row?.upstream_cost_micros === 3200, `micros=${row?.upstream_cost_micros}`);

    const decisions = await admin.get(`/api/admin/route-decisions?modelId=${chatModel}&limit=4`);
    const latest = data(decisions)?.items?.[0];
    check("路由决策含渠道与原因", latest?.channel_id === channelA.id && ["priority", "weighted"].includes(latest?.reason));

    const disabled = await admin.patch(`/api/admin/channels/${channelA.id}`, { status: "disabled" });
    check("禁用渠道成功", disabled.status === 200 && data(disabled)?.status === "disabled");
    const chat2 = await user.post("/api/chat", { model: chatModel, messages: [{ role: "user", content: "after disable" }] });
    const usage2 = await admin.get("/api/admin/usage?limit=1");
    check("禁用后流量切到备用渠道", chat2.status === 200 && data(usage2)?.items?.[0]?.channel_id === channelB.id);
    await admin.patch(`/api/admin/channels/${channelA.id}`, { status: "enabled" });
  }

  console.log("\n[5] 权重负载均衡");
  {
    await admin.patch(`/api/admin/channels/${channelA.id}`, { priority: 110, weight: 100 });
    await admin.patch(`/api/admin/channels/${channelB.id}`, { priority: 110, weight: 300 });
    const counts = new Map();
    for (let i = 0; i < 24; i += 1) {
      const res = await user.post("/api/chat", { model: chatModel, messages: [{ role: "user", content: `w${i}` }] });
      if (res.status !== 200) break;
    }
    const decisions = await admin.get(`/api/admin/route-decisions?modelId=${chatModel}&limit=40`);
    for (const item of data(decisions)?.items ?? []) {
      if (item.status !== "success") continue;
      counts.set(item.channel_id, (counts.get(item.channel_id) ?? 0) + 1);
    }
    check("同一优先级下两个渠道都有流量", (counts.get(channelA.id) ?? 0) > 0 && (counts.get(channelB.id) ?? 0) > 0, JSON.stringify([...counts]));
    await admin.patch(`/api/admin/channels/${channelA.id}`, { priority: 100, weight: 100 });
    await admin.patch(`/api/admin/channels/${channelB.id}`, { priority: 50, weight: 100 });
  }

  console.log("\n[6] 故障切换");
  {
    const created = await admin.post("/api/admin/channels", {
      name: `Mock-Fail-${suffix}`,
      providerType: "mock",
      priority: 300,
      weight: 100,
      providerOptions: { mockBehavior: "error500" },
    });
    channelC = data(created);
    await admin.post(`/api/admin/channels/${channelC.id}/models`, {
      modelId: chatModel,
      providerModel: `fail-${chatModel}`,
      supportsStreaming: true,
    });

    const chat = await user.post("/api/chat", { model: chatModel, messages: [{ role: "user", content: "failover" }] });
    check("高优先级渠道故障时自动切换", chat.status === 200, chat.text.slice(0, 160));

    const decisions = await admin.get(`/api/admin/route-decisions?modelId=${chatModel}&limit=6`);
    const items = data(decisions)?.items ?? [];
    const failedOnC = items.find((item) => item.channel_id === channelC.id && item.status === "failed");
    const succeeded = items.find((item) => item.status === "success" && item.reason === "failover");
    check("记录了失败尝试", Boolean(failedOnC));
    check("成功记录标记 failover", Boolean(succeeded));

    const detail = await admin.get(`/api/admin/channels/${channelC.id}`);
    check("失败渠道健康状态降级", ["degraded", "unhealthy"].includes(data(detail)?.healthStatus), data(detail)?.healthStatus);
  }

  console.log("\n[7] 健康过滤与探活");
  {
    const created = await admin.post("/api/admin/channels", {
      name: `Mock-Auth-${suffix}`,
      providerType: "mock",
      priority: 400,
      providerOptions: { mockBehavior: "auth_error" },
    });
    channelD = data(created);
    await admin.post("/api/admin/models", {
      modelId: guardModel,
      displayName: "P1 守卫",
      capability: "text",
      enabled: true,
      price: { inCentsPer1k: 100, outCentsPer1k: 100 },
    });
    await admin.post(`/api/admin/channels/${channelD.id}/models`, {
      modelId: guardModel,
      providerModel: guardModel,
      supportsStreaming: true,
    });

    const before = data(await user.get("/api/me"))?.quotaCents;
    const chat = await user.post("/api/chat", { model: guardModel, messages: [{ role: "user", content: "auth fail" }] });
    check("鉴权失败的渠道不再被选中（503）", chat.status === 503, `${chat.status} ${chat.text.slice(0, 160)}`);
    const after = data(await user.get("/api/me"))?.quotaCents;
    check("失败请求全额退回预扣", before === after, `${before} -> ${after}`);

    const health = await admin.post(`/api/admin/channels/${channelD.id}/health-check`, { force: true });
    check("探活返回失败", data(health)?.ok === false);
    check("探活后标记 unhealthy", data(health)?.healthStatus === "unhealthy", data(health)?.healthStatus);

    const tooFast = await admin.post(`/api/admin/channels/${channelD.id}/health-check`, {});
    check("健康检查频率受限（429）", tooFast.status === 429, String(tooFast.status));
  }

  console.log("\n[8] 模型能力匹配");
  {
    const bind = await admin.post(`/api/admin/channels/${channelB.id}/models`, {
      modelId: videoModel,
      providerModel: videoModel,
      supportsVideo: false,
      supportsStreaming: false,
    });
    check("绑定视频模型但不声明视频能力", bind.status === 201);

    const rejected = await user.post("/api/generate/video-generations", { model: videoModel, prompt: "cat" });
    check("能力不匹配时拒绝（400）", rejected.status === 400 && code(rejected) === "no_capable_channel", rejected.text.slice(0, 160));

    const bindingId = data(bind)?.id;
    await admin.patch(`/api/admin/channel-models/${bindingId}`, { supportsVideo: true });
    const accepted = await user.post("/api/generate/video-generations", { model: videoModel, prompt: "cat" });
    check("补齐能力后视频任务可创建", accepted.status === 202, accepted.text.slice(0, 160));
  }

  console.log("\n[9] 并发限制");
  {
    await admin.post("/api/admin/models", {
      modelId: concModel,
      displayName: "P1 并发",
      capability: "text",
      enabled: true,
      price: { inCentsPer1k: 10, outCentsPer1k: 10 },
    });
    const slow = await admin.post("/api/admin/channels", {
      name: `Mock-Slow-${suffix}`,
      providerType: "mock",
      priority: 200,
      maxConcurrency: 1,
      providerOptions: { mockBehavior: "ok", mockDelayMs: 700 },
    });
    channelE = data(slow);
    const fast = await admin.post("/api/admin/channels", {
      name: `Mock-Fast-${suffix}`,
      providerType: "mock",
      priority: 100,
      maxConcurrency: 0,
    });
    channelF = data(fast);
    for (const channel of [channelE, channelF]) {
      await admin.post(`/api/admin/channels/${channel.id}/models`, {
        modelId: concModel,
        providerModel: concModel,
        supportsStreaming: true,
      });
    }

    const [r1, r2] = await Promise.all([
      user.post("/api/chat", { model: concModel, messages: [{ role: "user", content: "c1" }] }),
      user.post("/api/chat", { model: concModel, messages: [{ role: "user", content: "c2" }] }),
    ]);
    check("两个并发请求都成功", r1.status === 200 && r2.status === 200, `${r1.status}/${r2.status}`);
    const decisions = await admin.get(`/api/admin/route-decisions?modelId=${concModel}&limit=6`);
    const items = data(decisions)?.items ?? [];
    const full = items.find((item) => JSON.stringify(item.candidates).includes("concurrency_full"));
    const viaFast = items.find((item) => item.channel_id === channelF.id && item.status === "success");
    check("记录了并发已满并改走备份渠道", Boolean(full) || Boolean(viaFast), JSON.stringify(items.map((i) => [i.channel_id, i.status])));
  }

  console.log("\n[10] New-API / 旧配置兼容");
  {
    const list = await admin.get("/api/admin/channels");
    const migrated = (data(list)?.items ?? []).find((item) => item.source === "migrated");
    check("存在迁移生成的默认渠道", Boolean(migrated), JSON.stringify((data(list)?.items ?? []).map((i) => i.source)));
    const chat = await user.post("/api/chat", { model: "demo-text", messages: [{ role: "user", content: "legacy" }] });
    check("旧模型仍可调用（迁移后走渠道）", chat.status === 200, chat.text.slice(0, 160));
    const models = await admin.get("/api/admin/models");
    const demo = (data(models)?.items ?? []).find((item) => item.modelId === "demo-text");
    check("demo-text 已绑定迁移渠道", demo?.channelCount >= 1, String(demo?.channelCount));

    // 未绑定渠道的模型必须继续走 legacy 单网关，保证迁移期间调用不中断
    const legacyModel = `p1-legacy-${suffix}`;
    await admin.post("/api/admin/models", {
      modelId: legacyModel,
      displayName: "P1 legacy",
      capability: "text",
      enabled: true,
      price: { inCentsPer1k: 10, outCentsPer1k: 10 },
    });
    const legacyChat = await user.post("/api/chat", { model: legacyModel, messages: [{ role: "user", content: "legacy path" }] });
    check("未绑定渠道的模型走 legacy 网关", legacyChat.status === 200, legacyChat.text.slice(0, 160));
    const legacyDecisions = await admin.get(`/api/admin/route-decisions?modelId=${legacyModel}&limit=2`);
    check("路由记录标记 legacy_fallback", data(legacyDecisions)?.items?.[0]?.reason === "legacy_fallback");

    const legacyImage = `p1-legacy-img-${suffix}`;
    await admin.post("/api/admin/models", {
      modelId: legacyImage,
      displayName: "P1 legacy image",
      capability: "image",
      enabled: true,
      centsPerCall: 10,
    });
    const legacyGen = await user.post("/api/generate/image-generations", { model: legacyImage, prompt: "cat" });
    check("同步生成同样支持 legacy 回退", legacyGen.status === 200, legacyGen.text.slice(0, 160));
  }

  console.log("\n[11] 模型列表契约");
  {
    const models = await user.get("/api/models");
    const item = (data(models)?.items ?? []).find((m) => m.modelId === chatModel);
    check("返回 contextLength", item?.contextLength === 32000, String(item?.contextLength));
    check("返回 toolCalling/vision 别名", item?.toolCalling === true && item?.vision === false, JSON.stringify({ t: item?.toolCalling, v: item?.vision }));
    check("返回 channelCount", item?.channelCount >= 2, String(item?.channelCount));
    check("返回 available/usable", item?.available === true && item?.usable === true);
    check("能力来源标记为 channels", item?.capabilitySource === "channels", item?.capabilitySource);
  }

  console.log("\n[12] 用量与审计");
  {
    const usage = await admin.get(`/api/admin/channels/${channelA.id}/usage?days=1`);
    check("渠道用量可查且请求数 > 0", (data(usage)?.summary?.requests ?? 0) > 0, JSON.stringify(data(usage)?.summary ?? {}));
    check("模型维度用量存在", Array.isArray(data(usage)?.models) && data(usage).models.length > 0);

    const overview = await admin.get("/api/admin/channels/usage/overview?days=1");
    check("成本总览含毛利字段", typeof data(overview)?.totals?.grossMarginMicros === "number");

    const logs = await admin.get("/api/admin/audit-logs?limit=50");
    const text = JSON.stringify(data(logs)?.items ?? []);
    check("审计含 channel.create", text.includes("channel.create"));
    check("审计含 channel.key.rotate", text.includes("channel.key.rotate"));
    check("审计不含明文密钥", !text.includes("SECRET") && !text.includes(plainKey) && !text.includes(rotatedKey));
  }

  console.log("\n[13] 删除保护");
  {
    const blocked = await admin.del(`/api/admin/channels/${channelA.id}`);
    check("有绑定的渠道不可删除（409）", blocked.status === 409, String(blocked.status));
    const created = await admin.post("/api/admin/channels", { name: `Temp-${suffix}`, providerType: "mock" });
    tempChannel = data(created);
    const deleted = await admin.del(`/api/admin/channels/${tempChannel.id}`);
    check("空渠道可删除", deleted.status === 200, deleted.text.slice(0, 120));
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (failures.length) console.log("失败项：\n  - " + failures.join("\n  - "));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("测试异常：", err);
  process.exit(1);
});
