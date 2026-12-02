#!/usr/bin/env node
/**
 * P1-3 渠道与 BYOK 整合 · 端到端测试
 * 用法：node scripts/channel-unify-test.mjs [baseUrl]
 * 环境变量：ADMIN_PASS、DB_PATH（可选）、INVITE_CODE
 *
 * 覆盖：渠道目录、BYOK 渠道 CRUD、模型映射（自定义上游名）、删除映射即禁用、
 *       byokChannelId 与 apiKeyId 兼容、用户隔离、平台计费对照、旧 Key 自动补齐。
 */

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";

const BASE = (process.argv[2] || process.env.SMOKE_BASE || "http://127.0.0.1:3221").replace(/\/+$/, "");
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

  async call(method, path, body) {
    const init = { method, headers: {} };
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

const suffix = Date.now().toString(36).slice(-6);
const userA = `unifya${suffix}`;
const userB = `unifyb${suffix}`;
const secretA = `sk-unify-a-SECRET-${suffix}-1234`;

async function login(client, username, password) {
  const res = await client.post("/api/auth/login", { username, password });
  if (!res.json?.ok) throw new Error(`${client.label} 登录失败：${res.text.slice(0, 200)}`);
}

async function main() {
  const admin = new Client("admin");
  const a = new Client("userA");
  const b = new Client("userB");
  const newcomer = new Client("newcomer");
  await login(admin, ADMIN_USER, ADMIN_PASS);

  for (const name of [userA, userB]) {
    const reg = await newcomer.post("/api/auth/register", {
      username: name,
      password: "P1-unify-pass-123",
      email: `${name}@example.com`,
      inviteCode: INVITE,
    });
    if (!reg.json?.ok) throw new Error(`注册失败：${reg.text.slice(0, 160)}`);
  }
  await login(a, userA, "P1-unify-pass-123");
  await login(b, userB, "P1-unify-pass-123");

  console.log("\n[1] 渠道目录");
  {
    const catalog = await a.get("/api/me/channels/catalog");
    const models = data(catalog)?.models ?? [];
    check("返回平台可选模型", models.some((item) => item.modelId === "demo-text"));
    check("模型带能力与展示名", models.find((item) => item.modelId === "demo-text")?.capability === "text");
    check("返回 Provider 目录", (data(catalog)?.providers ?? []).some((item) => item.value === "openai"));
  }

  console.log("\n[2] 创建 BYOK 渠道（含模型映射）");
  let channel;
  {
    const created = await a.post("/api/me/channels", {
      name: "我的 Mock 渠道",
      providerType: "mock",
      apiKey: secretA,
      isDefault: true,
      models: [
        { modelId: "demo-text", providerModel: "my-upstream-text" },
        { modelId: "demo-image", providerModel: "my-upstream-image" },
      ],
    });
    channel = data(created);
    check("创建渠道 201", created.status === 201, created.text.slice(0, 200));
    check("返回脱敏 Key", channel?.apiKeyHint === "••••1234", channel?.apiKeyHint);
    check("响应不含明文", !created.text.includes(secretA) && !created.text.includes("SECRET"));
    check("模型映射已保存", (channel?.models ?? []).length === 2, String((channel?.models ?? []).length));
    check("上游名可自定义", (channel?.models ?? []).some((item) => item.providerModel === "my-upstream-text"));
    check("模型带平台展示信息", (channel?.models ?? []).every((item) => item.displayName && item.capability));
    check("首个渠道自动成为默认", channel?.isDefault === true);

    const list = await a.get("/api/me/channels");
    check("列表包含渠道与模型", (data(list)?.items ?? []).length === 1 && (data(list)?.items?.[0]?.models ?? []).length === 2);
    check("列表不含明文", !list.text.includes(secretA));

    const db = dbOpen();
    if (db) {
      const row = db.prepare(`SELECT api_key_cipher FROM user_api_keys WHERE id = ?`).get(channel.id);
      check("数据库存的是密文", String(row?.api_key_cipher ?? "").startsWith("v1."));
      const mappings = db.prepare(`SELECT model_id, provider_model FROM user_key_models WHERE key_id = ? ORDER BY model_id`).all(channel.id);
      check("模型映射落库", mappings.length === 2, JSON.stringify(mappings));
      db.close();
    } else {
      console.log("  - 跳过数据库校验（未提供 DB_PATH）");
    }

    const badModel = await a.post("/api/me/channels", {
      name: "bad",
      providerType: "mock",
      apiKey: "sk-bad-key-12345678",
      models: [{ modelId: "not-registered-model", providerModel: "x" }],
    });
    check("未注册模型被拒", badModel.status === 400 && code(badModel) === "model_not_registered");

    const emptyUpstream = await a.post("/api/me/channels", {
      name: "bad2",
      providerType: "mock",
      apiKey: "sk-bad-key-12345678",
      models: [{ modelId: "demo-text", providerModel: "   " }],
    });
    check("空上游名被拒", emptyUpstream.status === 400 && code(emptyUpstream) === "invalid_provider_model");
  }

  console.log("\n[3] BYOK 调用与计费隔离");
  {
    const before = data(await a.get("/api/me"))?.quotaCents;
    const chat = await a.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "channel byok" }],
      keySource: "byok",
      byokChannelId: channel.id,
    });
    const after = data(await a.get("/api/me"))?.quotaCents;
    check("BYOK 渠道调用成功", chat.status === 200, chat.text.slice(0, 200));
    check("来源标记 byok", data(chat)?.keySource === "byok");
    check("不扣平台额度", before === after && data(chat)?.costCents === 0, `${before}->${after}`);

    const usage = await admin.get("/api/admin/usage?limit=1");
    const row = data(usage)?.items?.[0];
    check("用量记录渠道 ID", row?.byok_key_id === channel.id);
    check("用量记录自定义上游名", row?.provider_model === "my-upstream-text", row?.provider_model);
    check("BYOK 不计渠道成本", row?.cost_cents === 0 && row?.upstream_cost_micros === 0);
    check("BYOK 不占平台渠道", !row?.channel_id);

    const platformBefore = data(await a.get("/api/me"))?.quotaCents;
    const platformChat = await a.post("/api/chat", { model: "demo-text", messages: [{ role: "user", content: "platform" }] });
    const platformAfter = data(await a.get("/api/me"))?.quotaCents;
    check("平台调用仍正常扣费", platformChat.status === 200 && platformAfter < platformBefore, `${platformBefore}->${platformAfter}`);
  }

  console.log("\n[4] 删除模型映射即禁用");
  {
    const cleared = await a.put(`/api/me/channels/${channel.id}/models`, { models: [] });
    check("清空模型映射成功", cleared.status === 200 && (data(cleared)?.items ?? []).length === 0);

    const chat = await a.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "no mapping" }],
      keySource: "byok",
      byokChannelId: channel.id,
    });
    check("未配置的模型被拒绝", chat.status === 400 && code(chat) === "byok_model_not_configured", chat.text.slice(0, 200));

    const list = await a.get("/api/me/channels");
    check("不会自动补回平台映射", (data(list)?.items?.[0]?.models ?? []).length === 0);

    const restored = await a.put(`/api/me/channels/${channel.id}/models`, {
      models: [{ modelId: "demo-text", providerModel: "my-upstream-text-2" }],
    });
    check("可重新添加映射", restored.status === 200 && (data(restored)?.items ?? []).length === 1);

    const chat2 = await a.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "restored" }],
      keySource: "byok",
      byokChannelId: channel.id,
    });
    check("恢复后可继续调用", chat2.status === 200, chat2.text.slice(0, 160));
  }

  console.log("\n[5] 兼容 apiKeyId 别名");
  {
    const chat = await a.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "alias" }],
      keySource: "byok",
      apiKeyId: channel.id,
    });
    check("旧字段 apiKeyId 仍然可用", chat.status === 200, chat.text.slice(0, 160));
  }

  console.log("\n[6] 用户隔离");
  {
    const listB = await b.get("/api/me/channels");
    check("用户 B 看不到 A 的渠道", (data(listB)?.items ?? []).length === 0);

    const detailB = await b.get(`/api/me/channels/${channel.id}`);
    check("B 读不到 A 的渠道详情（404）", detailB.status === 404);

    const modelsB = await b.put(`/api/me/channels/${channel.id}/models`, { models: [] });
    check("B 改不了 A 的模型映射（404）", modelsB.status === 404);

    const testB = await b.post(`/api/me/channels/${channel.id}/test`, {});
    check("B 测不了 A 的渠道（404）", testB.status === 404);

    const deleteB = await b.del(`/api/me/channels/${channel.id}`);
    check("B 删不了 A 的渠道（404）", deleteB.status === 404);

    const chatB = await b.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "steal" }],
      keySource: "byok",
      byokChannelId: channel.id,
    });
    check("B 不能用 A 的渠道调用（404）", chatB.status === 404 && code(chatB) === "byok_key_not_found");
  }

  console.log("\n[7] 换 Key、默认与删除");
  {
    const rotated = await a.put(`/api/me/channels/${channel.id}/key`, { apiKey: "sk-unify-rotated-9876" });
    check("换 Key 版本递增", data(rotated)?.apiKeyVersion === 2 && data(rotated)?.apiKeyHint === "••••9876");

    const second = await a.post("/api/me/channels", {
      name: "备用渠道",
      providerType: "mock",
      apiKey: "sk-second-key-12345678",
      models: [{ modelId: "demo-text", providerModel: "second-upstream" }],
    });
    check("创建第二个渠道", second.status === 201);
    const secondId = data(second)?.id;

    const setDefault = await a.patch(`/api/me/channels/${secondId}`, { isDefault: true });
    check("切换默认渠道", data(setDefault)?.isDefault === true);
    const list = await a.get("/api/me/channels");
    check("默认渠道唯一", (data(list)?.items ?? []).filter((item) => item.isDefault).length === 1);

    const deleted = await a.del(`/api/me/channels/${secondId}`);
    check("删除渠道成功", deleted.status === 200);
    const listAfter = await a.get("/api/me/channels");
    check("默认顺延到剩余渠道", (data(listAfter)?.items ?? []).find((item) => item.isDefault)?.id === channel.id);

    const chat = await a.post("/api/chat", {
      model: "demo-text",
      messages: [{ role: "user", content: "after delete second" }],
      keySource: "byok",
      byokChannelId: secondId,
    });
    check("删除后不能再用该渠道", chat.status === 404 && code(chat) === "byok_key_not_found");
  }

  console.log("\n[8] 旧 Key 自动补齐模型（迁移兼容）");
  {
    const legacy = await a.post("/api/me/keys", {
      name: "旧版 Key",
      providerType: "mock",
      apiKey: "sk-legacy-key-12345678",
    });
    check("旧接口仍可创建", legacy.status === 201, legacy.text.slice(0, 160));
    const legacyId = data(legacy)?.id;

    const channels = await a.get("/api/me/channels");
    const migrated = (data(channels)?.items ?? []).find((item) => item.id === legacyId);
    check("旧 Key 自动补出模型映射", (migrated?.models ?? []).length > 0, String((migrated?.models ?? []).length));

    await a.put(`/api/me/channels/${legacyId}/models`, { models: [] });
    const again = await a.get("/api/me/channels");
    const cleared = (data(again)?.items ?? []).find((item) => item.id === legacyId);
    check("清空后不再自动补回", (cleared?.models ?? []).length === 0);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (failures.length) console.log("失败项：\n  - " + failures.join("\n  - "));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("测试异常：", err);
  process.exit(1);
});
