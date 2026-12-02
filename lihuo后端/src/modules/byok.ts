import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { env } from "../env.ts";
import { audit } from "../core/audit.ts";
import { ApiError, asInt, asObject, asString, ok, requireUser } from "../http/context.ts";
import { assertSafeChannelUrl, fetchUpstream } from "../core/channel/channel-fetch.ts";
import { adapterFor } from "../core/channel/providers/index.ts";
import { probeMock } from "../core/channel/providers/mock.ts";
import { sanitizeUpstreamMessage } from "../core/upstream.ts";
import { byokProbeContext } from "../core/byok/executor.ts";
import { getModel, listModels } from "../core/registry.ts";
import {
  countUserModels,
  createUserModel,
  deleteUserModel,
  getUserModel,
  listUserModels,
  protocolForProvider,
  updateUserModel,
  userModelView,
  type UserModelPatch,
} from "../core/byok/models.ts";
import {
  countUserKeys,
  createUserKey,
  decryptUserKey,
  deleteUserKey,
  getUserKey,
  keyUsage,
  listKeyModels,
  listUserKeys,
  migrateLegacyKeyModels,
  recordKeyTest,
  replaceKeyModels,
  rotateUserKey,
  setDefaultUserKey,
  updateUserKey,
  type KeyModelRecord,
  type UserKeyRecord,
} from "../core/byok/keys.ts";
import { baseUrlRequired, defaultBaseUrl, parseByokProvider, providerCatalog, type ByokProvider } from "../core/byok/providers.ts";

/**
 * 用户渠道（BYOK）接口。
 *
 * 渠道 = 一个上游连接 + 一把用户 Key + 一组模型映射。
 * 存储复用 user_api_keys（一行 = 一个渠道），user_key_models 描述该渠道提供哪些模型。
 *
 * 安全约定：
 * - 所有查询都带 user_id，跨用户一律 404
 * - 任何响应都不含密钥明文，只有末 4 位
 * - 管理员没有读取用户密钥的接口
 */

interface KeyModelView {
  id: number;
  modelId: string;
  providerModel: string;
  enabled: boolean;
  source: "platform" | "user";
  displayName: string;
  capability: string;
  providerType?: string;
  protocol?: string;
}

async function modelView(row: KeyModelRecord, userId: number): Promise<KeyModelView> {
  const userModel = row.model_source === "custom" ? await getUserModel(userId, row.model_id) : null;
  const platformModel = row.model_source === "custom" ? null : await getModel(row.model_id);
  return {
    id: row.id,
    modelId: row.model_id,
    providerModel: row.provider_model,
    enabled: Boolean(row.enabled),
    source: row.model_source === "custom" ? "user" : "platform",
    displayName: userModel?.name ?? platformModel?.displayName ?? row.model_id,
    capability: userModel?.capability ?? platformModel?.capability ?? "unknown",
    providerType: userModel?.provider_type,
    protocol: userModel ? protocolForProvider(userModel.provider_type) : undefined,
  };
}

function keyView(key: UserKeyRecord) {
  return {
    id: key.id,
    kind: "byok" as const,
    name: key.name,
    providerType: key.provider_type,
    baseUrl: key.base_url,
    hasKey: Boolean(key.api_key_cipher),
    apiKeyHint: key.api_key_hint,
    apiKeyVersion: key.api_key_version,
    isDefault: Boolean(key.is_default),
    lastTestAt: key.last_test_at,
    lastTestOk: key.last_test_ok === null ? null : Boolean(key.last_test_ok),
    lastError: key.last_error,
    lastUsedAt: key.last_used_at,
    lastCallStatus: key.last_call_status,
    callCount: key.call_count,
    failCount: key.fail_count,
    createdAt: key.created_at,
    updatedAt: key.updated_at,
  };
}

async function channelView(key: UserKeyRecord) {
  const rows = await listKeyModels(key.id);
  return {
    ...keyView(key),
    models: await Promise.all(rows.map((row) => modelView(row, key.user_id))),
  };
}

/** Base URL：官方端点可省略；自建/中转必填；写入前做 SSRF 校验 */
async function resolveBaseUrl(provider: ByokProvider, raw: unknown): Promise<string> {
  if (provider === "mock") return defaultBaseUrl("mock");
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) {
    if (baseUrlRequired(provider)) throw new ApiError(400, "base_url_required", "该 Provider 必须填写 API Base URL");
    return defaultBaseUrl(provider);
  }
  return assertSafeChannelUrl(value);
}

/** 模型映射入参：catalog 必须已在平台注册；custom 必须是当前用户的自定义模型 */
async function parseModels(
  userId: number,
  input: unknown,
  provider: ByokProvider,
): Promise<Array<{ modelId: string; providerModel: string; enabled: boolean; modelSource: "catalog" | "custom" }>> {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new ApiError(400, "invalid_models", "models 必须是数组");
  if (input.length > 50) throw new ApiError(400, "too_many_models", "单个渠道最多绑定 50 个模型");

  const out: Array<{ modelId: string; providerModel: string; enabled: boolean; modelSource: "catalog" | "custom" }> = [];
  const seen = new Set<string>();
  for (const raw of input) {
    const item = asObject(raw);
    const modelId = asString(item.modelId, "modelId", { max: 120 }).trim();
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    const modelSource = item.modelSource === "custom" ? "custom" : "catalog";
    if (modelSource === "custom") {
      const userModel = await getUserModel(userId, modelId);
      if (!userModel) throw new ApiError(404, "user_model_not_found", `自定义模型不存在：${modelId}`);
      if (userModel.provider_type !== provider) {
        throw new ApiError(400, "provider_mismatch", `模型「${userModel.name}」的 Provider 与渠道不一致`);
      }
    } else {
      const model = await getModel(modelId);
      if (!model) throw new ApiError(400, "model_not_registered", `模型未注册：${modelId}`);
      if (model.capability === "video") {
        throw new ApiError(400, "byok_video_unsupported", "BYOK 暂不支持视频模型");
      }
    }
    const providerModel = item.providerModel === undefined ? modelId : asString(item.providerModel, "providerModel", { max: 200 }).trim();
    if (!providerModel) throw new ApiError(400, "invalid_provider_model", "上游模型名不能为空");
    out.push({ modelId, providerModel, enabled: item.enabled !== false, modelSource });
  }
  return out;
}

/** 测试连接：只调用不计费的 /models 接口，带超时与频率限制 */
async function testKey(req: FastifyRequest, reply: FastifyReply, key: UserKeyRecord) {
  if (key.last_test_at && Math.floor(Date.now() / 1000) - key.last_test_at < env.byok.testMinGapSeconds) {
    throw new ApiError(429, "byok_test_too_frequent", `测试过于频繁，请 ${env.byok.testMinGapSeconds} 秒后再试`);
  }

  const started = Date.now();
  let result: { ok: boolean; status: number; latencyMs: number; error: string | null };
  try {
    const plain = decryptUserKey(key);
    if (key.provider_type === "mock") {
      result = await probeMock(byokProbeContext(key, plain));
    } else {
      const adapter = adapterFor(key.provider_type);
      const request = adapter.buildHealthProbe(byokProbeContext(key, plain));
      request.timeoutMs = env.byok.testTimeoutMs;
      request.connectTimeoutMs = Math.min(5000, env.byok.testTimeoutMs);
      const res = await fetchUpstream(request, { maxBytes: 64 * 1024 });
      const latencyMs = Date.now() - started;
      result =
        res.status >= 200 && res.status < 300
          ? { ok: true, status: res.status, latencyMs, error: null }
          : {
              ok: false,
              status: res.status,
              latencyMs,
              error: `HTTP ${res.status}: ${sanitizeUpstreamMessage(res.body).slice(0, 160)}`,
            };
    }
  } catch (err) {
    result = { ok: false, status: 0, latencyMs: Date.now() - started, error: (err as Error).message.slice(0, 200) };
  }

  await recordKeyTest(req.user!.id, key.id, result.ok, result.error);
  await audit(req, "byok.key.test", `byok:${key.id}`, { ok: result.ok, status: result.status, latencyMs: result.latencyMs });
  return ok(reply, { ...result, checkedAt: Math.floor(Date.now() / 1000) });
}

export default async function byokRoutes(app: FastifyInstance): Promise<void> {
  /* ------------------------------ 目录 ------------------------------ */

  app.get("/api/byok/providers", { preHandler: requireUser }, async (_req, reply) => {
    return ok(reply, { items: providerCatalog() });
  });

  app.get("/api/me/channels/catalog", { preHandler: requireUser }, async (req, reply) => {
    const userId = req.user!.id;
    return ok(reply, {
      providers: providerCatalog(),
      models: [
        ...(await listModels(true)).map((model) => ({
          modelId: model.modelId,
          source: "platform" as const,
          displayName: model.displayName,
          capability: model.capability,
          streaming: model.streaming,
          vision: model.supportsVision,
          toolCalling: model.supportsTools,
          supportsVideo: model.supportsVideo,
          contextLength: model.contextLength,
          enabled: model.enabled,
        })),
        ...(await listUserModels(userId)).map((model) => ({
          modelId: model.id,
          source: "user" as const,
          displayName: model.name,
          capability: model.capability,
          providerType: model.provider_type,
          protocol: protocolForProvider(model.provider_type),
          streaming: Boolean(model.supports_streaming),
          vision: Boolean(model.supports_vision),
          toolCalling: Boolean(model.supports_tools),
          supportsVideo: false,
          contextLength: model.context_length,
          enabled: true,
        })),
      ],
    });
  });

  /* ------------------------------ 渠道（BYOK） ------------------------------ */

  app.get("/api/me/channels", { preHandler: requireUser }, async (req, reply) => {
    const userId = req.user!.id;
    const keys = await listUserKeys(userId);
    // P1-2 老 Key 没有模型表：首次读取时从平台映射补齐一次
    for (const key of keys) await migrateLegacyKeyModels(key.id, key.provider_type);
    return ok(reply, {
      items: await Promise.all(keys.map((key) => channelView(key))),
      providers: providerCatalog(),
      maxChannels: env.byok.maxKeysPerUser,
    });
  });

  app.get("/api/me/channels/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const key = await getUserKey(req.user!.id, id);
    if (!key) throw new ApiError(404, "byok_key_not_found", "渠道不存在");
    await migrateLegacyKeyModels(key.id, key.provider_type);
    return ok(reply, await channelView(key));
  });

  app.post("/api/me/channels", { preHandler: requireUser }, async (req, reply) => {
    const userId = req.user!.id;
    const body = asObject(req.body);
    const name = asString(body.name, "渠道名称", { max: 60 }).trim();
    const provider = parseByokProvider(body.providerType);
    const apiKey = asString(body.apiKey, "API Key", { max: 500 }).trim();
    if (apiKey.length < 8) throw new ApiError(400, "invalid_api_key", "API Key 至少 8 位");
    if ((await countUserKeys(userId)) >= env.byok.maxKeysPerUser) {
      throw new ApiError(400, "byok_key_limit", `最多保存 ${env.byok.maxKeysPerUser} 个渠道，请先删除不用的`);
    }

    const models = await parseModels(userId, body.models, provider);
    const baseUrl = await resolveBaseUrl(provider, body.baseUrl);
    const id = `uk_${randomBytes(6).toString("hex")}`;
    await createUserKey({ userId, id, name, provider, baseUrl, plainKey: apiKey, isDefault: body.isDefault === true });
    await replaceKeyModels(userId, id, models);
    const created = (await getUserKey(userId, id))!;

    await audit(req, "byok.channel.create", `byok:${id}`, {
      provider,
      baseUrl,
      apiKeyHint: created.api_key_hint,
      models: models.length,
    });
    return ok(reply, await channelView(created), 201);
  });

  app.patch("/api/me/channels/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const existing = await getUserKey(req.user!.id, id);
    if (!existing) throw new ApiError(404, "byok_key_not_found", "渠道不存在");

    if (body.isDefault === true) {
      await setDefaultUserKey(req.user!.id, id);
    } else if (body.isDefault === false) {
      throw new ApiError(400, "invalid_default", "取消默认请把另一个渠道设为默认");
    }

    const patch: { name?: string; baseUrl?: string } = {};
    if (body.name !== undefined) patch.name = asString(body.name, "渠道名称", { max: 60 }).trim();
    if (body.baseUrl !== undefined) patch.baseUrl = await resolveBaseUrl(existing.provider_type, body.baseUrl);
    if (patch.name !== undefined || patch.baseUrl !== undefined) await updateUserKey(req.user!.id, id, patch);
    if (body.isDefault !== true && patch.name === undefined && patch.baseUrl === undefined) {
      throw new ApiError(400, "no_changes", "没有需要更新的字段");
    }

    await audit(req, "byok.channel.update", `byok:${id}`, {
      name: patch.name,
      baseUrlChanged: patch.baseUrl !== undefined,
      isDefault: body.isDefault === true,
    });
    return ok(reply, await channelView((await getUserKey(req.user!.id, id))!));
  });

  app.put("/api/me/channels/:id/key", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const apiKey = asString(body.apiKey, "API Key", { max: 500 }).trim();
    if (apiKey.length < 8) throw new ApiError(400, "invalid_api_key", "API Key 至少 8 位");
    const key = await rotateUserKey(req.user!.id, id, apiKey);
    await audit(req, "byok.channel.rotate", `byok:${id}`, { apiKeyVersion: key.api_key_version, hint: key.api_key_hint });
    return ok(reply, await channelView(key));
  });

  app.delete("/api/me/channels/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await deleteUserKey(req.user!.id, id);
    await audit(req, "byok.channel.delete", `byok:${id}`, { id });
    return ok(reply, { deleted: id });
  });

  app.post("/api/me/channels/:id/test", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const key = await getUserKey(req.user!.id, id);
    if (!key) throw new ApiError(404, "byok_key_not_found", "渠道不存在");
    return testKey(req, reply, key);
  });

  app.get("/api/me/channels/:id/models", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await getUserKey(req.user!.id, id))) throw new ApiError(404, "byok_key_not_found", "渠道不存在");
    const rows = await listKeyModels(id);
    return ok(reply, { items: await Promise.all(rows.map((row) => modelView(row, req.user!.id))) });
  });

  app.put("/api/me/channels/:id/models", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const key = await getUserKey(req.user!.id, id);
    if (!key) throw new ApiError(404, "byok_key_not_found", "渠道不存在");
    const body = asObject(req.body);
    const models = await parseModels(req.user!.id, body.models, key.provider_type);
    const rows = await replaceKeyModels(req.user!.id, id, models);
    await audit(req, "byok.channel.models", `byok:${id}`, {
      count: rows.length,
      models: rows.map((row) => `${row.model_source}:${row.model_id}`).slice(0, 30),
    });
    return ok(reply, { items: await Promise.all(rows.map((row) => modelView(row, key.user_id))) });
  });

  app.get("/api/me/channels/:id/usage", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await getUserKey(req.user!.id, id))) throw new ApiError(404, "byok_key_not_found", "渠道不存在");
    const limit = Math.max(1, Math.min(100, asInt((req.query as Record<string, unknown>).limit ?? 20, "limit", { min: 1, max: 100 })));
    return ok(reply, { items: await keyUsage(req.user!.id, id, limit) });
  });

  /* ------------------------------ 自定义逻辑模型 ------------------------------ */

  app.get("/api/me/models", { preHandler: requireUser }, async (req, reply) => {
    return ok(reply, {
      items: (await listUserModels(req.user!.id)).map(userModelView),
      maxModels: env.byok.maxModelsPerUser,
    });
  });

  app.get("/api/me/models/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const model = await getUserModel(req.user!.id, id);
    if (!model) throw new ApiError(404, "user_model_not_found", "自定义模型不存在");
    return ok(reply, userModelView(model));
  });

  app.post("/api/me/models", { preHandler: requireUser }, async (req, reply) => {
    const userId = req.user!.id;
    const body = asObject(req.body);
    if ((await countUserModels(userId)) >= env.byok.maxModelsPerUser) {
      throw new ApiError(400, "user_model_limit", `最多保存 ${env.byok.maxModelsPerUser} 个自定义模型，请先删除不用的`);
    }

    const model = await createUserModel(userId, {
      name: asString(body.name, "模型名称", { max: 60 }).trim(),
      providerType: asString(body.providerType, "Provider", { max: 40 }).trim(),
      capability: asString(body.capability, "能力", { max: 20 }).trim(),
      supportsStreaming: body.supportsStreaming === undefined ? undefined : body.supportsStreaming === true,
      supportsVision: body.supportsVision === undefined ? undefined : body.supportsVision === true,
      supportsTools: body.supportsTools === undefined ? undefined : body.supportsTools === true,
      contextLength: body.contextLength === undefined ? undefined : body.contextLength === null ? null : asInt(body.contextLength, "contextLength", { min: 1 }),
      maxOutputTokens: body.maxOutputTokens === undefined ? undefined : body.maxOutputTokens === null ? null : asInt(body.maxOutputTokens, "maxOutputTokens", { min: 1 }),
      supportedParameters: Array.isArray(body.supportedParameters) ? body.supportedParameters.map((item) => String(item)) : undefined,
    });

    await audit(req, "byok.model.create", `byok-model:${model.id}`, {
      name: model.name,
      providerType: model.provider_type,
      capability: model.capability,
    });
    return ok(reply, userModelView(model), 201);
  });

  app.patch("/api/me/models/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const patch: UserModelPatch = {};
    if (body.name !== undefined) patch.name = asString(body.name, "模型名称", { max: 60 }).trim();
    if (body.supportsStreaming !== undefined) patch.supportsStreaming = body.supportsStreaming === true;
    if (body.supportsVision !== undefined) patch.supportsVision = body.supportsVision === true;
    if (body.supportsTools !== undefined) patch.supportsTools = body.supportsTools === true;
    if (body.contextLength !== undefined) {
      patch.contextLength = body.contextLength === null ? null : asInt(body.contextLength, "contextLength", { min: 1 });
    }
    if (body.maxOutputTokens !== undefined) {
      patch.maxOutputTokens = body.maxOutputTokens === null ? null : asInt(body.maxOutputTokens, "maxOutputTokens", { min: 1 });
    }
    if (body.supportedParameters !== undefined) {
      if (!Array.isArray(body.supportedParameters)) throw new ApiError(400, "invalid_parameters", "supportedParameters 必须是数组");
      patch.supportedParameters = body.supportedParameters.map((item) => String(item));
    }
    const model = await updateUserModel(req.user!.id, id, patch);
    await audit(req, "byok.model.update", `byok-model:${id}`, { fields: Object.keys(patch) });
    return ok(reply, userModelView(model));
  });

  app.delete("/api/me/models/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await deleteUserModel(req.user!.id, id);
    await audit(req, "byok.model.delete", `byok-model:${id}`, { id });
    return ok(reply, { deleted: id });
  });

  /* ------------------------------ 兼容：旧的 /api/me/keys ------------------------------ */

  app.get("/api/me/keys", { preHandler: requireUser }, async (req, reply) => {
    const keys = await listUserKeys(req.user!.id);
    for (const key of keys) await migrateLegacyKeyModels(key.id, key.provider_type);
    return ok(reply, {
      items: keys.map((key) => keyView(key)),
      providers: providerCatalog(),
      maxKeys: env.byok.maxKeysPerUser,
    });
  });

  app.post("/api/me/keys", { preHandler: requireUser }, async (req, reply) => {
    const userId = req.user!.id;
    const body = asObject(req.body);
    const name = asString(body.name, "密钥名称", { max: 60 }).trim();
    const provider = parseByokProvider(body.providerType);
    const apiKey = asString(body.apiKey, "API Key", { max: 500 }).trim();
    if (apiKey.length < 8) throw new ApiError(400, "invalid_api_key", "API Key 至少 8 位");
    if ((await countUserKeys(userId)) >= env.byok.maxKeysPerUser) {
      throw new ApiError(400, "byok_key_limit", `最多保存 ${env.byok.maxKeysPerUser} 个密钥，请先删除不用的`);
    }
    const baseUrl = await resolveBaseUrl(provider, body.baseUrl);
    const id = `uk_${randomBytes(6).toString("hex")}`;
    const key = await createUserKey({ userId, id, name, provider, baseUrl, plainKey: apiKey, isDefault: body.isDefault === true });
    // 旧接口没有模型参数：按平台同 Provider 映射补齐一次
    await migrateLegacyKeyModels(id, provider);
    await audit(req, "byok.key.create", `byok:${id}`, { provider, baseUrl, apiKeyHint: key.api_key_hint });
    return ok(reply, keyView(key), 201);
  });

  app.patch("/api/me/keys/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const existing = await getUserKey(req.user!.id, id);
    if (!existing) throw new ApiError(404, "byok_key_not_found", "密钥不存在");

    if (body.isDefault === true) {
      const key = await setDefaultUserKey(req.user!.id, id);
      await audit(req, "byok.key.default", `byok:${id}`, { name: key.name });
      return ok(reply, keyView(key));
    }

    const patch: { name?: string; baseUrl?: string } = {};
    if (body.name !== undefined) patch.name = asString(body.name, "密钥名称", { max: 60 }).trim();
    if (body.baseUrl !== undefined) patch.baseUrl = await resolveBaseUrl(existing.provider_type, body.baseUrl);
    if (patch.name === undefined && patch.baseUrl === undefined) throw new ApiError(400, "no_changes", "没有需要更新的字段");
    const key = await updateUserKey(req.user!.id, id, patch);
    await audit(req, "byok.key.update", `byok:${id}`, { name: patch.name, baseUrlChanged: patch.baseUrl !== undefined });
    return ok(reply, keyView(key));
  });

  app.put("/api/me/keys/:id/key", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const apiKey = asString(body.apiKey, "API Key", { max: 500 }).trim();
    if (apiKey.length < 8) throw new ApiError(400, "invalid_api_key", "API Key 至少 8 位");
    const key = await rotateUserKey(req.user!.id, id, apiKey);
    await audit(req, "byok.key.rotate", `byok:${id}`, { apiKeyVersion: key.api_key_version, hint: key.api_key_hint });
    return ok(reply, keyView(key));
  });

  app.delete("/api/me/keys/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await deleteUserKey(req.user!.id, id);
    await audit(req, "byok.key.delete", `byok:${id}`, { id });
    return ok(reply, { deleted: id });
  });

  app.post("/api/me/keys/:id/test", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const key = await getUserKey(req.user!.id, id);
    if (!key) throw new ApiError(404, "byok_key_not_found", "密钥不存在");
    return testKey(req, reply, key);
  });

  app.get("/api/me/keys/:id/usage", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await getUserKey(req.user!.id, id))) throw new ApiError(404, "byok_key_not_found", "密钥不存在");
    const limit = Math.max(1, Math.min(100, asInt((req.query as Record<string, unknown>).limit ?? 20, "limit", { min: 1, max: 100 })));
    return ok(reply, { items: await keyUsage(req.user!.id, id, limit) });
  });
}
