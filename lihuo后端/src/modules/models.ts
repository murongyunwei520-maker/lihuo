import type { FastifyInstance } from "fastify";

import { env } from "../env.ts";
import { liveAdminSession } from "../core/admin-login-factor.ts";
import { audit } from "../core/audit.ts";
import {
  CAPABILITY_PARAMS,
  createModel,
  deleteModel,
  generationPriceOf,
  getModel,
  getTokenPrice,
  listModels,
  setGenerationPrice,
  setModelEnabled,
  updateModel,
  type Capability,
} from "../core/registry.ts";
import { queryAll, transaction } from "../dal/index.ts";
import { availableChannelCount } from "../core/channel/router.ts";
import { ApiError, asInt, asObject, asString, ok, requireAdmin, requireUser } from "../http/context.ts";

type ModelView = Awaited<ReturnType<typeof listModels>>[number];

async function withPrice(modelId: string) {
  const perCall = await generationPriceOf(modelId);
  return {
    // price 是 token 价（文本模型用），generationPrice 是按次价（生图/视频/语音用）
    price: await getTokenPrice(modelId),
    generationPrice: perCall ? { centsPerCall: perCall.centsPerCall, enabled: perCall.enabled } : null,
  };
}

/** 可用性判定：有绑定看渠道，没有绑定看 legacy 网关是否配置 */
async function availability(model: ModelView) {
  if (model.channelCount > 0) {
    const available = await availableChannelCount(model.modelId);
    return { available: available > 0, availableChannels: available };
  }
  return { available: env.gateway.mock || Boolean(env.gateway.apiKey), availableChannels: 0 };
}

/** 可售判定：已上架 + 已配价 + 有可用渠道（或 legacy 可用） */
async function sellable(model: ModelView): Promise<boolean> {
  if (!model.enabled) return false;
  const priced = model.capability === "text" ? Boolean(await getTokenPrice(model.modelId)) : Boolean((await generationPriceOf(model.modelId))?.enabled);
  return priced && (await availability(model)).available;
}

export default async function modelRoutes(app: FastifyInstance): Promise<void> {
  /* ------------------------------ 用户可见 ------------------------------ */

  app.get("/api/models", { preHandler: requireUser }, async (_req, reply) => {
    const models = await listModels(false);
    const items = await Promise.all(
      models.map(async (model) => ({
        ...model,
        ...(await withPrice(model.modelId)),
        ...(await availability(model)),
        usable: await sellable(model),
      })),
    );
    return ok(reply, { items });
  });

  app.get("/api/models/:modelId", { preHandler: requireUser }, async (req, reply) => {
    const { modelId } = req.params as { modelId: string };
    const model = await getModel(modelId);
    if (!model || !model.enabled) throw new ApiError(404, "model_not_found", "模型不存在或未上架");
    return ok(reply, { ...model, ...(await withPrice(modelId)), ...(await availability(model)), usable: await sellable(model) });
  });

  /* ------------------------------ 管理端 ------------------------------ */

  app.get("/api/admin/models", { preHandler: requireAdmin }, async (_req, reply) => {
    const models = await listModels(true);
    const items = await Promise.all(
      models.map(async (model) => {
        const price = await generationPriceOf(model.modelId);
        const base = await sellable(model);
        return {
          ...model,
          ...(await withPrice(model.modelId)),
          ...(await availability(model)),
          usable: base && Boolean(price?.enabled || model.capability === "text"),
        };
      }),
    );
    return ok(reply, {
      items,
      // 前端按能力选参数时要用；未注册列表依赖网关 /v1/models，本服务暂不代理
      capabilities: Object.keys(CAPABILITY_PARAMS),
      parameterWhitelist: CAPABILITY_PARAMS,
      unregistered: [] as string[],
      gatewayError: null as string | null,
    });
  });

  app.post("/api/admin/models", { preHandler: requireAdmin }, async (req, reply) => {
    const body = asObject(req.body);
    const capability = asString(body.capability, "capability", { max: 20 }) as Capability;
    if (!["text", "image", "video", "audio", "embedding"].includes(capability)) {
      throw new ApiError(400, "invalid_capability", "capability 不合法");
    }

    const model = await transaction(async db => {
      await liveAdminSession(db, req);
      const model = await createModel({
        modelId: asString(body.modelId, "modelId", { max: 120 }).trim(),
        displayName: body.displayName ? asString(body.displayName, "displayName", { max: 120 }) : undefined,
        provider: body.provider ? asString(body.provider, "provider", { max: 60 }) : undefined,
        description: body.description ? asString(body.description, "description", { max: 300 }) : undefined,
        capability,
        supportedParameters: Array.isArray(body.supportedParameters) ? (body.supportedParameters as string[]) : undefined,
        defaultParameters: body.defaultParameters && typeof body.defaultParameters === "object" ? (body.defaultParameters as Record<string, unknown>) : undefined,
        contextLength: body.contextLength === undefined || body.contextLength === null ? null : asInt(body.contextLength, "contextLength", { min: 1 }),
        maxOutputTokens: body.maxOutputTokens === undefined || body.maxOutputTokens === null ? null : asInt(body.maxOutputTokens, "maxOutputTokens", { min: 1 }),
        supportsVision: body.supportsVision === true,
        supportsTools: body.supportsTools === true,
        supportsVideo: body.supportsVideo === true,
        enabled: body.enabled === true,
        centsPerCall: body.centsPerCall === undefined ? undefined : asInt(body.centsPerCall, "centsPerCall", { min: 0 }),
        price:
          body.price && typeof body.price === "object"
            ? {
                inCentsPer1k: asInt((body.price as Record<string, unknown>).inCentsPer1k ?? 0, "inCentsPer1k", { min: 0 }),
                outCentsPer1k: asInt((body.price as Record<string, unknown>).outCentsPer1k ?? 0, "outCentsPer1k", { min: 0 }),
              }
            : undefined,
      });
      await audit(req, "model.create", model.modelId, { capability: model.capability, enabled: model.enabled });
      return model;
    });
    return ok(reply, model, 201);
  });

  app.patch("/api/admin/models/:modelId", { preHandler: requireAdmin }, async (req, reply) => {
    const { modelId } = req.params as { modelId: string };
    const body = asObject(req.body);
    const model = await transaction(async db => {
      await liveAdminSession(db, req);
      const model = await updateModel(modelId, body);
      await audit(req, "model.update", modelId, { fields: Object.keys(body) });
      return model;
    });
    return ok(reply, model);
  });

  app.delete("/api/admin/models/:modelId", { preHandler: requireAdmin }, async (req, reply) => {
    const { modelId } = req.params as { modelId: string };
    await transaction(async db => {
      await liveAdminSession(db, req);
      await deleteModel(modelId);
      await audit(req, "model.delete", modelId, {});
    });
    return ok(reply, { deleted: modelId });
  });

  app.put("/api/admin/generation-prices/:model", { preHandler: requireAdmin }, async (req, reply) => {
    const { model } = req.params as { model: string };
    const body = asObject(req.body);
    const cents = asInt(body.centsPerCall, "centsPerCall", { min: 0 });
    await transaction(async db => {
      await liveAdminSession(db, req);
      await setGenerationPrice(model, cents, body.enabled !== false);
      if (body.enabled === true) await setModelEnabled(model, true);
      await audit(req, "model.generation_price.set", model, { centsPerCall: cents, enabled: body.enabled !== false });
    });
    return ok(reply, { model, centsPerCall: cents, enabled: body.enabled !== false });
  });

  app.get("/api/admin/credit-transactions", { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const userId = Number(query.userId ?? 0);
    const limit = Math.min(100, Number(query.limit ?? 50) || 50);
    const items = userId
      ? await queryAll(
          `SELECT id, user_id, kind, amount_cents, balance_after, operator_id, reason, ref_id, created_at
           FROM credit_transactions WHERE user_id = ? ORDER BY id DESC LIMIT ?`,
          [userId, limit],
        )
      : await queryAll(
          `SELECT id, user_id, kind, amount_cents, balance_after, operator_id, reason, ref_id, created_at
           FROM credit_transactions ORDER BY id DESC LIMIT ?`,
          [limit],
        );
    return ok(reply, { items });
  });
}
