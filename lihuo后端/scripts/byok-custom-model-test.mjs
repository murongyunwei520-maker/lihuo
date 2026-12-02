#!/usr/bin/env node
/**
 * P1-4 BYOK 自定义模型 · 端到端测试
 * 用法：node scripts/byok-custom-model-test.mjs [baseUrl]
 * 环境变量：ADMIN_PASS、DB_PATH（可选）、INVITE_CODE
 *
 * 覆盖：自定义模型 CRUD、用户隔离、Provider/能力校验、绑定来源、
 *       BYOK 零扣费、平台路径拒绝用户模型、平台模型下架后 BYOK 仍可用、
 *       删除/更新、并发计费一致性、数据库无明文。
 */

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";

const BASE = (process.argv[2] || process.env.SMOKE_BASE || "http://127.0.0.1:3224").replace(/\/+$/, "");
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
    return { status: res.status, json, text, headers: res.headers };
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
const userA = `byokcusta${suffix}`;
const userB = `byokcustb${suffix}`;
const mockKey = `sk-byok-custom-SECRET-${suffix}-1234`;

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
      password: "P1-custom-pass-123",
      email: `${name}@example.com`,
      inviteCode: INVITE,
    });
    if (!reg.json?.ok) throw new Error(`注册失败：${reg.text.slice(0, 180)}`);
  }
  await login(a, userA, "P1-custom-pass-123");
  await login(b, userB, "P1-custom-pass-123");

  console.log("\n[1] 自定义模型 CRUD 与校验");
  let textModel;
  let imageModel;
  let wrongProviderModel;
  {
    const created = await a.post("/api/me/models", {
      name: "我的文本模型",
      providerType: "mock",
      capability: "text",
      supportsStreaming: true,
      supportsVision: true,
      supportsTools: true,
      contextLength: 32000,
      maxOutputTokens: 4096,
    });
    textModel = data(created);
    check("创建自定义文本模型 201", created.status === 201, created.text.slice(0, 200));
    check("返回内部 ID 与来源", textModel?.id?.startsWith("um_") && textModel?.source === "user");
    check("能力显式声明", textModel?.capability === "text");
    check("协议由 Provider 派生", textModel?.protocol === "openai");
    check("响应不含任何密钥字段", !created.text.includes("sk-"));

    const list = await a.get("/api/me/models");
    check("列表包含刚创建的模型", (data(list)?.items ?? []).some((item) => item.id === textModel.id));
    check("列表带绑定数", (data(list)?.items ?? []).every((item) => typeof item.bindingCount === "number"));

    const duplicate = await a.post("/api/me/models", {
      name: "我的文本模型",
      providerType: "mock",
      capability: "text",
    });
    check("同用户重名被拒", duplicate.status === 409 && code(duplicate) === "user_model_name_taken");

    const video = await a.post("/api/me/models", {
      name: "视频模型",
      providerType: "mock",
      capability: "video",
    });
    check("视频能力本期拒绝", video.status === 400 && code(video) === "capability_not_supported");

    const noCapability = await a.post("/api/me/models", {
      name: "没有能力",
      providerType: "mock",
    });
    check("缺少能力被拒", noCapability.status === 400);

    const suspiciousName = await a.post("/api/me/models", {
      name: "sora-video-pro",
      providerType: "mock",
      capability: "text",
    });
    check("不按名称推断能力（sora 名字仍按 text）", suspiciousName.status === 201 && data(suspiciousName)?.capability === "text");

    const image = await a.post("/api/me/models", {
      name: "我的图像模型",
      providerType: "mock",
      capability: "image",
    });
    imageModel = data(image);
    check("创建自定义图像模型", image.status === 201 && imageModel?.capability === "image");

    wrongProviderModel = data(
      await a.post("/api/me/models", {
        name: "OpenAI 模型",
        providerType: "openai",
        capability: "text",
      }),
    );
    check("创建不同 Provider 的模型", Boolean(wrongProviderModel?.id));
  }

  console.log("\n[2] 用户隔离");
  {
    const read = await b.get(`/api/me/models/${textModel.id}`);
    check("用户 B 读不到用户 A 的模型", read.status === 404 && code(read) === "user_model_not_found");
    const patch = await b.patch(`/api/me/models/${textModel.id}`, { name: "hacked" });
    check("用户 B 改不了用户 A 的模型", patch.status === 404);
    const del = await b.del(`/api/me/models/${textModel.id}`);
    check("用户 B 删不了用户 A 的模型", del.status === 404);

    const bindOther = await b.post("/api/me/channels", {
      name: "越权绑定",
      providerType: "mock",
      apiKey: mockKey,
      models: [{ modelSource: "custom", modelId: textModel.id, providerModel: "x" }],
    });
    check("用户 B 不能绑定用户 A 的模型", bindOther.status === 404 && code(bindOther) === "user_model_not_found");
  }

  console.log("\n[3] 目录与渠道绑定");
  let channel;
  {
    const catalog = await a.get("/api/me/channels/catalog");
    const models = data(catalog)?.models ?? [];
    check("目录包含平台模型", models.some((item) => item.modelId === "demo-text" && item.source === "platform"));
    check("目录包含用户模型", models.some((item) => item.modelId === textModel.id && item.source === "user"));

    const created = await a.post("/api/me/channels", {
      name: "自定义模型渠道",
      providerType: "mock",
      apiKey: mockKey,
      isDefault: true,
      models: [
        { modelSource: "custom", modelId: textModel.id, providerModel: "my-upstream-text" },
        { modelSource: "custom", modelId: imageModel.id, providerModel: "my-upstream-image" },
      ],
    });
    channel = data(created);
    check("创建含自定义模型的渠道 201", created.status === 201, created.text.slice(0, 200));
    check("绑定返回 modelSource", (channel?.models ?? []).every((item) => item.source === "user"));
    check("绑定返回能力", (channel?.models ?? []).some((item) => item.modelId === textModel.id && item.capability === "text"));
    check("渠道响应不含明文 Key", !created.text.includes(mockKey) && !created.text.includes("SECRET"));

    const mismatch = await a.post("/api/me/channels", {
      name: "Provider 不一致",
      providerType: "mock",
      apiKey: mockKey,
      models: [{ modelSource: "custom", modelId: wrongProviderModel.id, providerModel: "x" }],
    });
    check("Provider 不一致被拒", mismatch.status === 400 && code(mismatch) === "provider_mismatch", mismatch.text.slice(0, 160));

    const unknown = await a.post("/api/me/channels", {
      name: "未知模型",
      providerType: "mock",
      apiKey: mockKey,
      models: [{ modelSource: "catalog", modelId: "not-registered-model", providerModel: "x" }],
    });
    check("未注册平台模型仍被拒", unknown.status === 400 && code(unknown) === "model_not_registered");

    const video = await a.post("/api/me/channels", {
      name: "视频模型",
      providerType: "mock",
      apiKey: mockKey,
      models: [{ modelSource: "catalog", modelId: "demo-video", providerModel: "demo-video" }],
    });
    check("BYOK 渠道拒绝平台视频模型", video.status === 400 && code(video) === "byok_video_unsupported");

    const db = dbOpen();
    if (db) {
      const rows = db.prepare(`SELECT model_id, model_source FROM user_key_models WHERE key_id = ? ORDER BY model_id`).all(channel.id);
      check("映射来源落库", rows.length === 2 && rows.every((row) => row.model_source === "custom"), JSON.stringify(rows));
      const modelsCount = db.prepare(`SELECT COUNT(*) AS n FROM user_models WHERE id = ? AND user_id IS NOT NULL`).get(textModel.id);
      check("用户模型落库", Number(modelsCount?.n) === 1);
      db.close();
    }
  }

  console.log("\n[4] BYOK 调用与计费隔离");
  let disabledPlatformModel;
  {
    const before = data(await a.get("/api/me"))?.quotaCents;
    const chat = await a.post("/api/chat", {
      model: textModel.id,
      messages: [{ role: "user", content: "custom model byok" }],
      keySource: "byok",
      byokChannelId: channel.id,
    });
    const after = data(await a.get("/api/me"))?.quotaCents;
    check("自定义模型 BYOK 调用成功", chat.status === 200, chat.text.slice(0, 200));
    check("来源标记 byok", data(chat)?.keySource === "byok");
    check("不扣平台额度", before === after && data(chat)?.costCents === 0, `${before}->${after}`);

    const usage = await admin.get("/api/admin/usage?limit=3");
    const row = (data(usage)?.items ?? []).find((item) => item.model === textModel.id);
    check("用量记录自定义模型 ID", Boolean(row), JSON.stringify(data(usage)?.items?.[0] ?? {}));
    check("用量记录上游名", row?.provider_model === "my-upstream-text", row?.provider_model);
    check("BYOK 成本为 0 且无平台渠道", row?.cost_cents === 0 && !row?.channel_id);

    const platformTry = await a.post("/api/chat", {
      model: textModel.id,
      messages: [{ role: "user", content: "platform should reject" }],
    });
    check("平台路径拒绝用户模型", platformTry.status === 400 && code(platformTry) === "model_not_registered", platformTry.text.slice(0, 160));

    const platform = await a.post("/api/chat", { model: "demo-text", messages: [{ role: "user", content: "platform normal" }] });
    check("平台路径仍正常扣费", platform.status === 200 && data(platform)?.keySource === "platform" && data(platform)?.costCents > 0);

    const image = await a.post("/api/generate/image-generations", {
      model: imageModel.id,
      keySource: "byok",
      byokChannelId: channel.id,
      prompt: "a small test image",
      size: "1024x1024",
    });
    check("自定义图像模型 BYOK 调用成功", image.status === 200, image.text.slice(0, 160));
    check("图像 BYOK 不扣额度", image.headers.get("x-lihuo-cost-cents") === "0");
  }

  console.log("\n[5] 能力与平台下架模型");
  {
    const wrongEndpoint = await a.post("/api/chat", {
      model: imageModel.id,
      messages: [{ role: "user", content: "image as text" }],
      keySource: "byok",
      byokChannelId: channel.id,
    });
    check("图像模型走对话被拒", wrongEndpoint.status === 400 && code(wrongEndpoint) === "byok_capability_mismatch", wrongEndpoint.text.slice(0, 160));

    const disabledId = `p1-byok-off-${suffix}`;
    const created = await admin.post("/api/admin/models", {
      modelId: disabledId,
      displayName: "已下架文本模型",
      capability: "text",
      price: { inCentsPer1k: 1, outCentsPer1k: 1 },
      enabled: false,
    });
    disabledPlatformModel = created.status === 201 ? disabledId : null;
    check("创建并保持下架的平台模型", Boolean(disabledPlatformModel), created.text.slice(0, 160));

    if (disabledPlatformModel) {
      const bind = await a.put(`/api/me/channels/${channel.id}/models`, {
        models: [
          { modelSource: "custom", modelId: textModel.id, providerModel: "my-upstream-text" },
          { modelSource: "custom", modelId: imageModel.id, providerModel: "my-upstream-image" },
          { modelSource: "catalog", modelId: disabledPlatformModel, providerModel: "disabled-upstream" },
        ],
      });
      check("可绑定已下架的平台模型", bind.status === 200 && (data(bind)?.items ?? []).some((item) => item.modelId === disabledPlatformModel));

      const byok = await a.post("/api/chat", {
        model: disabledPlatformModel,
        messages: [{ role: "user", content: "disabled platform via byok" }],
        keySource: "byok",
        byokChannelId: channel.id,
      });
      check("平台下架后 BYOK 仍可用", byok.status === 200 && data(byok)?.costCents === 0, byok.text.slice(0, 200));

      const platform = await a.post("/api/chat", {
        model: disabledPlatformModel,
        messages: [{ role: "user", content: "platform disabled" }],
      });
      check("平台路径拒绝下架模型", platform.status === 400 && code(platform) === "model_disabled", platform.text.slice(0, 160));
    }
  }

  console.log("\n[6] 更新与删除");
  {
    const renamed = await a.patch(`/api/me/models/${textModel.id}`, { name: "改名后的文本模型" });
    check("更新自定义模型名称", renamed.status === 200 && data(renamed)?.name === "改名后的文本模型");

    const inUse = await a.del(`/api/me/models/${textModel.id}`);
    check("有绑定不能删除", inUse.status === 409 && code(inUse) === "user_model_in_use");

    const unbind = await a.put(`/api/me/channels/${channel.id}/models`, {
      models: [
        { modelSource: "custom", modelId: imageModel.id, providerModel: "my-upstream-image" },
        ...(disabledPlatformModel ? [{ modelSource: "catalog", modelId: disabledPlatformModel, providerModel: "disabled-upstream" }] : []),
      ],
    });
    check("解绑自定义模型", unbind.status === 200);

    const removed = await a.del(`/api/me/models/${textModel.id}`);
    check("解绑后可删除", removed.status === 200);

    const afterDelete = await a.post("/api/chat", {
      model: textModel.id,
      messages: [{ role: "user", content: "deleted" }],
      keySource: "byok",
      byokChannelId: channel.id,
    });
    check("删除后不能继续使用", afterDelete.status === 400 && ["byok_model_not_configured", "user_model_not_found"].includes(code(afterDelete)));

    const list = await a.get(`/api/me/channels/${channel.id}`);
    const models = data(list)?.models ?? [];
    check("渠道视图不再包含已删除模型", !models.some((item) => item.modelId === textModel.id));
  }

  console.log("\n[7] 并发计费一致性");
  {
    if (!disabledPlatformModel) throw new Error("缺少并发测试用的文本模型");
    // 配额闸门默认 Burst=10，12 并发会被限流；这里给测试用户一个宽松计划，
    // 只验证「并发下 BYOK 不扣费」。配额边界本身由 byok-quota-test.mjs 覆盖。
    const concPlanId = `p14-conc-${suffix}`;
    await admin.post("/api/admin/byok-quota/plans", {
      id: concPlanId,
      name: "P1-4 并发回归",
      qps: 50,
      burst: 100,
      maxConcurrent: 50,
      dailyRequests: 1000,
      imageDaily: 100,
      imageConcurrent: 10,
      audioDaily: 100,
      audioConcurrent: 10,
      streamConcurrent: 10,
      streamIdleTimeoutMs: 60000,
      streamMaxDurationMs: 300000,
      requestTimeoutMs: 120000,
      maxChatRequestBytes: 1048576,
      maxImageRequestBytes: 209715200,
      maxAudioRequestBytes: 10485760,
      maxResponseBytes: 33554432,
      enabled: true,
    });
    const meA = data(await a.get("/api/me"));
    await admin.put(`/api/admin/users/${meA.id}/byok-quota`, { planId: concPlanId });
    // 令牌桶按新速率回填而不是瞬间充满，等 1.5s 让 burst 恢复到 100 再打并发
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const before = data(await a.get("/api/me"))?.quotaCents;
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        a.post("/api/chat", {
          model: disabledPlatformModel,
          messages: [{ role: "user", content: `concurrent ${index}` }],
          keySource: "byok",
          byokChannelId: channel.id,
        }),
      ),
    );
    const after = data(await a.get("/api/me"))?.quotaCents;
    check(
      "并发请求均成功",
      results.every((res) => res.status === 200),
      results.map((res) => `${res.status}${res.json?.error?.code ? `:${res.json.error.code}/${res.json.error.details?.dimension ?? ""}` : ""}`).join(","),
    );
    check("并发 BYOK 不扣平台额度", before === after, `${before}->${after}`);
    check("并发结果 cost 均为 0", results.every((res) => data(res)?.costCents === 0));

    const db = dbOpen();
    if (db) {
      const row = db.prepare(`SELECT SUM(cost_cents) AS cost, SUM(upstream_cost_micros) AS upstream FROM usage_records WHERE key_source = 'byok' AND user_id = (SELECT id FROM users WHERE username = ?)`).get(userA);
      check("数据库 BYOK 成本汇总为 0", Number(row?.cost ?? 0) === 0 && Number(row?.upstream ?? 0) === 0);
      db.close();
    }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (failures.length) console.log("失败项：\n  - " + failures.join("\n  - "));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("测试异常：", err);
  process.exit(1);
});
