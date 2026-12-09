import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";

import { now } from "../db.ts";
import { execute, insertReturningId, queryAll, queryOne, transaction } from "../dal/index.ts";
import { env } from "../env.ts";
import { liveAdminSession } from "../core/admin-login-factor.ts";
import { audit } from "../core/audit.ts";
import { ApiError, asInt, asObject, asString, ok, requireAdmin } from "../http/context.ts";
import { assertSafeChannelUrl, fetchUpstream } from "../core/channel/channel-fetch.ts";
import { channelAad, decryptChannelSecret, encryptChannelSecret, secretHint } from "../core/channel/secret-box.ts";
import { PROVIDER_TYPES, type ChannelModelRecord, type ChannelRecord, type ProviderType } from "../core/channel/types.ts";
import { channelUsageSummary, modelUsageSummary } from "../core/channel/usage.ts";
import { probeChannel } from "../core/channel/executor.ts";
import { runHealthCheck } from "./channel-health.ts";
import { adapterFor } from "../core/channel/providers/index.ts";
import { runMock } from "../core/channel/providers/mock.ts";

/**
 * 渠道管理接口（全部 requireAdmin）。
 * 密钥只写入、不回读：列表与详情只给 hint。
 */

const DEFAULT_TIMEOUT_MS = 120_000;

function channelView(channel: ChannelRecord, bindings = 0) {
  return {
    id: channel.id,
    name: channel.name,
    providerType: channel.provider_type,
    baseUrl: channel.base_url,
    status: channel.status,
    priority: channel.priority,
    weight: channel.weight,
    maxConcurrency: channel.max_concurrency,
    timeoutMs: channel.timeout_ms,
    connectTimeoutMs: channel.connect_timeout_ms,
    extraHeaders: safeObject(channel.extra_headers),
    providerOptions: safeObject(channel.provider_options),
    healthStatus: channel.health_status,
    consecutiveFailures: channel.consecutive_failures,
    lastHealthCheckAt: channel.last_health_check_at,
    lastError: channel.last_error,
    hasApiKey: Boolean(channel.api_key_cipher),
    apiKeyHint: channel.api_key_hint,
    apiKeyVersion: channel.api_key_version,
    apiKeyUpdatedAt: channel.api_key_updated_at,
    source: channel.source,
    bindingCount: bindings,
    createdAt: channel.created_at,
    updatedAt: channel.updated_at,
  };
}

function bindingView(binding: ChannelModelRecord) {
  return {
    id: binding.id,
    channelId: binding.channel_id,
    modelId: binding.model_id,
    providerModel: binding.provider_model,
    enabled: Boolean(binding.enabled),
    contextLength: binding.context_length,
    maxOutputTokens: binding.max_output_tokens,
    supportsStreaming: Boolean(binding.supports_streaming),
    supportsVision: Boolean(binding.supports_vision),
    supportsTools: Boolean(binding.supports_tools),
    supportsVideo: Boolean(binding.supports_video),
    upstreamInMicrosPer1k: binding.upstream_in_micros_per_1k,
    upstreamOutMicrosPer1k: binding.upstream_out_micros_per_1k,
    upstreamCallMicros: binding.upstream_call_micros,
    paramsOverride: safeObject(binding.params_override),
    createdAt: binding.created_at,
    updatedAt: binding.updated_at,
  };
}

function safeObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function boundCount(channelId: string): Promise<number> {
  const row = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM channel_models WHERE channel_id = ?`, [channelId]);
  return Number(row?.n ?? 0);
}

function parseProviderType(value: unknown): ProviderType {
  const raw = String(value ?? "");
  if (!PROVIDER_TYPES.includes(raw as ProviderType)) {
    throw new ApiError(400, "invalid_provider", `providerType 只能是 ${PROVIDER_TYPES.join(" / ")}`);
  }
  if (raw === "mock" && !env.channels.allowMock) {
    throw new ApiError(400, "mock_not_allowed", "当前环境不允许创建 mock 渠道");
  }
  return raw as ProviderType;
}

function parseHeaders(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  const input = asObject(value);
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(input)) {
    if (count >= 20) throw new ApiError(400, "too_many_headers", "自定义请求头最多 20 个");
    const name = key.trim().toLowerCase();
    if (!/^[a-z0-9-]{1,64}$/.test(name)) throw new ApiError(400, "invalid_header", `请求头名称不合法：${key}`);
    if (["host", "authorization", "x-api-key", "x-goog-api-key", "content-type", "content-length", "cookie"].includes(name)) {
      throw new ApiError(400, "invalid_header", `请求头 ${name} 由系统管理，不允许覆盖`);
    }
    if (typeof raw !== "string" || raw.length > 500) throw new ApiError(400, "invalid_header", `请求头 ${name} 的值不合法`);
    out[name] = raw;
    count += 1;
  }
  return out;
}

function parseOptions(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  const input = asObject(value);
  const serialized = JSON.stringify(input);
  if (serialized.length > 4000) throw new ApiError(400, "options_too_large", "providerOptions 过大（上限 4KB）");
  return input;
}

/** providerOptions.apiRoot 会覆盖 Base URL，同样要过 SSRF 校验 */
async function assertOptionsSafe(options: Record<string, unknown>, providerType: ProviderType): Promise<void> {
  if (providerType === "mock") return;
  const apiRoot = options.apiRoot;
  if (typeof apiRoot === "string" && apiRoot.trim()) {
    await assertSafeChannelUrl(apiRoot);
  }
}

async function resolveBaseUrl(providerType: ProviderType, raw: unknown): Promise<string> {
  if (providerType === "mock") return "mock://upstream";
  const value = asString(raw, "baseUrl", { max: 500 }).trim();
  return assertSafeChannelUrl(value);
}

export default async function channelRoutes(app: FastifyInstance): Promise<void> {
  /* ------------------------------ 列表与详情 ------------------------------ */

  app.get("/api/admin/channels", { preHandler: requireAdmin }, async (_req, reply) => {
    const channels = await queryAll<ChannelRecord>(`SELECT * FROM channels ORDER BY priority DESC, id`);
    const today = new Map((await channelUsageSummary(null, 1)).map((row) => [row.channelId, row]));
    const items = await Promise.all(channels.map(async (channel) => ({
      ...channelView(channel, await boundCount(channel.id)),
      today: today.get(channel.id) ?? {
        requests: 0,
        success: 0,
        failed: 0,
        upstreamCostMicros: 0,
        salesCents: 0,
        avgLatencyMs: 0,
        grossMarginMicros: 0,
      },
    })));
    return ok(reply, { items, providers: PROVIDER_TYPES, mockAllowed: env.channels.allowMock });
  });

  app.get("/api/admin/channels/usage/overview", { preHandler: requireAdmin }, async (req, reply) => {
    const days = Math.max(1, Math.min(90, Number((req.query as Record<string, unknown>).days ?? 7) || 7));
    const rows = await channelUsageSummary(null, days);
    const names = new Map((await queryAll<{ id: string; name: string }>(`SELECT id, name FROM channels`)).map((row) => [row.id, row.name]));
    const totals = rows.reduce(
      (acc, row) => ({
        requests: acc.requests + row.requests,
        success: acc.success + row.success,
        failed: acc.failed + row.failed,
        upstreamCostMicros: acc.upstreamCostMicros + row.upstreamCostMicros,
        salesCents: acc.salesCents + row.salesCents,
        grossMarginMicros: acc.grossMarginMicros + row.grossMarginMicros,
      }),
      { requests: 0, success: 0, failed: 0, upstreamCostMicros: 0, salesCents: 0, grossMarginMicros: 0 },
    );
    return ok(reply, {
      days,
      items: rows.map((row) => ({ ...row, channelName: names.get(row.channelId) ?? "(已删除)" })),
      totals,
    });
  });

  app.get("/api/admin/route-decisions", { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const limit = Math.max(1, Math.min(200, Number(query.limit ?? 50) || 50));
    const modelId = typeof query.modelId === "string" ? query.modelId.trim() : "";
    const channelId = typeof query.channelId === "string" ? query.channelId.trim() : "";
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (modelId) {
      clauses.push("model_id = ?");
      params.push(modelId);
    }
    if (channelId) {
      clauses.push("channel_id = ?");
      params.push(channelId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const items = await queryAll(
      `SELECT id, request_id, user_id, endpoint, model_id, channel_id, provider_model, attempt, reason, candidates, status, error_code,
              key_source, byok_key_id, latency_ms, created_at
       FROM route_decisions ${where} ORDER BY id DESC LIMIT ?`,
      [...params, limit],
    );
    return ok(reply, {
      items: items.map((row) => {
        const record = row as Record<string, unknown>;
        let candidates: unknown = [];
        try {
          candidates = JSON.parse(String(record.candidates ?? "[]")) as unknown;
        } catch {
          candidates = [];
        }
        return { ...record, candidates };
      }),
    });
  });

  app.get("/api/admin/channels/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const channel = await queryOne<ChannelRecord>(`SELECT * FROM channels WHERE id = ?`, [id]);
    if (!channel) throw new ApiError(404, "channel_not_found", "渠道不存在");
    const bindings = await queryAll<ChannelModelRecord>(`SELECT * FROM channel_models WHERE channel_id = ? ORDER BY model_id`, [id]);
    const checks = await queryAll<{ ok: number; status_code: number | null; latency_ms: number; error: string | null; checked_at: number }>(
      `SELECT ok, status_code, latency_ms, error, checked_at FROM channel_health_checks WHERE channel_id = ? ORDER BY id DESC LIMIT 20`,
      [id],
    );
    return ok(reply, {
      ...channelView(channel, bindings.length),
      bindings: bindings.map(bindingView),
      healthChecks: checks.map((row) => ({
        ok: Boolean(row.ok),
        status: row.status_code,
        latencyMs: row.latency_ms,
        error: row.error,
        checkedAt: row.checked_at,
      })),
    });
  });

  /* ------------------------------ 写入 ------------------------------ */

  app.post("/api/admin/channels", { preHandler: requireAdmin }, async (req, reply) => {
    const body = asObject(req.body);
    const name = asString(body.name, "名称", { max: 60 }).trim();
    const providerType = parseProviderType(body.providerType);
    const baseUrl = await resolveBaseUrl(providerType, body.baseUrl);
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (providerType !== "mock" && !apiKey) throw new ApiError(400, "api_key_required", "非 mock 渠道必须提供 API Key");
    if (apiKey && apiKey.length > 500) throw new ApiError(400, "invalid_api_key", "API Key 过长");

    const id = `ch_${randomBytes(6).toString("hex")}`;
    const ts = now();
    const cipher = apiKey ? encryptChannelSecret(apiKey, channelAad(id, 1)) : null;
    const hint = apiKey ? secretHint(apiKey) : "";
    const options = parseOptions(body.providerOptions);
    await assertOptionsSafe(options, providerType);

    await execute(
      `INSERT INTO channels
         (id, name, provider_type, base_url, api_key_cipher, api_key_hint, api_key_version, api_key_updated_at,
          status, priority, weight, max_concurrency, timeout_ms, connect_timeout_ms, extra_headers, provider_options,
          health_status, consecutive_failures, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', 0, 'manual', ?, ?)`,
      [
        id,
        name,
        providerType,
        baseUrl,
        cipher,
        hint,
        apiKey ? ts : null,
        body.status === "disabled" ? "disabled" : "enabled",
        asInt(body.priority ?? 100, "priority", { min: 0, max: 10_000 }),
        asInt(body.weight ?? 100, "weight", { min: 0, max: 10_000 }),
        asInt(body.maxConcurrency ?? 16, "maxConcurrency", { min: 0, max: 1000 }),
        asInt(body.timeoutMs ?? DEFAULT_TIMEOUT_MS, "timeoutMs", { min: 1000, max: 600_000 }),
        asInt(body.connectTimeoutMs ?? 10_000, "connectTimeoutMs", { min: 500, max: 120_000 }),
        JSON.stringify(parseHeaders(body.extraHeaders)),
        JSON.stringify(options),
        ts,
        ts,
      ],
    );

    await audit(req, "channel.create", `channel:${id}`, { name, providerType, baseUrl, apiKeyHint: hint });
    const channel = (await queryOne<ChannelRecord>(`SELECT * FROM channels WHERE id = ?`, [id]))!;
    return ok(reply, channelView(channel, 0), 201);
  });

  app.patch("/api/admin/channels/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const channel = await queryOne<ChannelRecord>(`SELECT * FROM channels WHERE id = ?`, [id]);
    if (!channel) throw new ApiError(404, "channel_not_found", "渠道不存在");
    const body = asObject(req.body);
    if (body.providerType !== undefined && String(body.providerType) !== channel.provider_type) {
      throw new ApiError(400, "provider_immutable", "Provider 类型创建后不可修改，请新建渠道");
    }

    const sets: string[] = [];
    const values: unknown[] = [];
    const changed: Record<string, unknown> = {};

    if (body.name !== undefined) {
      const name = asString(body.name, "名称", { max: 60 }).trim();
      sets.push("name = ?");
      values.push(name);
      changed.name = name;
    }
    if (body.baseUrl !== undefined) {
      const baseUrl = await resolveBaseUrl(channel.provider_type, body.baseUrl);
      sets.push("base_url = ?");
      values.push(baseUrl);
      changed.baseUrl = baseUrl;
    }
    if (body.status !== undefined) {
      const status = String(body.status);
      if (!["enabled", "disabled"].includes(status)) throw new ApiError(400, "invalid_status", "状态只能是 enabled / disabled");
      sets.push("status = ?");
      values.push(status);
      changed.status = status;
    }
    const numeric: Array<[string, string, number, number, number]> = [
      ["priority", "priority", 0, 10_000, 100],
      ["weight", "weight", 0, 10_000, 100],
      ["maxConcurrency", "max_concurrency", 0, 1000, 16],
      ["timeoutMs", "timeout_ms", 1000, 600_000, DEFAULT_TIMEOUT_MS],
      ["connectTimeoutMs", "connect_timeout_ms", 500, 120_000, 10_000],
    ];
    for (const [field, column, min, max] of numeric) {
      if (body[field] === undefined) continue;
      const value = asInt(body[field], field, { min, max });
      sets.push(`${column} = ?`);
      values.push(value);
      changed[field] = value;
    }
    if (body.extraHeaders !== undefined) {
      sets.push("extra_headers = ?");
      values.push(JSON.stringify(parseHeaders(body.extraHeaders)));
      changed.extraHeaders = true;
    }
    if (body.providerOptions !== undefined) {
      const options = parseOptions(body.providerOptions);
      await assertOptionsSafe(options, channel.provider_type);
      sets.push("provider_options = ?");
      values.push(JSON.stringify(options));
      changed.providerOptions = true;
    }

    if (sets.length === 0) throw new ApiError(400, "no_changes", "没有需要更新的字段");
    sets.push("updated_at = ?");
    values.push(now(), id);
    await execute(`UPDATE channels SET ${sets.join(", ")} WHERE id = ?`, values);

    await audit(req, "channel.update", `channel:${id}`, changed);
    return ok(reply, channelView((await queryOne<ChannelRecord>(`SELECT * FROM channels WHERE id = ?`, [id]))!, await boundCount(id)));
  });

  app.put("/api/admin/channels/:id/key", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const apiKey = asString(body.apiKey, "apiKey", { max: 500 }).trim();
    if (apiKey.length < 8) throw new ApiError(400, "invalid_api_key", "API Key 至少 8 位");

    const nextVersion = await transaction(async db => {
      await liveAdminSession(db, req);
      const channel = await db.queryOne<{ api_key_version: number }>(
        "SELECT api_key_version FROM channels WHERE id = ?", [id], { lock: "update" },
      );
      if (!channel) throw new ApiError(404, "channel_not_found", "渠道不存在");
      const version = channel.api_key_version + 1;
      const cipher = encryptChannelSecret(apiKey, channelAad(id, version));
      await db.execute(
        `UPDATE channels SET api_key_cipher = ?, api_key_hint = ?, api_key_version = ?, api_key_updated_at = ?, health_status = 'unknown', consecutive_failures = 0, last_error = NULL, updated_at = ?
         WHERE id = ?`,
        [cipher, secretHint(apiKey), version, now(), now(), id],
      );
      await audit(req, "channel.key.rotate", `channel:${id}`, { keyVersion: version, hint: secretHint(apiKey) });
      return version;
    });
    return ok(reply, { id, keyVersion: nextVersion, apiKeyHint: secretHint(apiKey) });
  });

  app.delete("/api/admin/channels/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const channel = await queryOne<ChannelRecord>(`SELECT * FROM channels WHERE id = ?`, [id]);
    if (!channel) throw new ApiError(404, "channel_not_found", "渠道不存在");
    const bindings = await boundCount(id);
    if (bindings > 0) {
      throw new ApiError(409, "channel_has_bindings", `该渠道还有 ${bindings} 个模型绑定，请先解绑或改为禁用`);
    }
    await execute(`DELETE FROM channels WHERE id = ?`, [id]);
    await audit(req, "channel.delete", `channel:${id}`, { name: channel.name, providerType: channel.provider_type });
    return ok(reply, { deleted: id });
  });

  /* ------------------------------ 测试与健康 ------------------------------ */

  app.post("/api/admin/channels/:id/health-check", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body ?? {});
    const result = await runHealthCheck(id, { force: body.force === true });
    await audit(req, "channel.health_check", `channel:${id}`, { ok: result.ok, status: result.status, latencyMs: result.latencyMs });
    return ok(reply, result);
  });

  app.post("/api/admin/channels/:id/test", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const channel = await queryOne<ChannelRecord>(`SELECT * FROM channels WHERE id = ?`, [id]);
    if (!channel) throw new ApiError(404, "channel_not_found", "渠道不存在");
    const body = asObject(req.body ?? {});
    const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
    const binding = modelId
      ? await queryOne<ChannelModelRecord>(`SELECT * FROM channel_models WHERE channel_id = ? AND model_id = ?`, [id, modelId])
      : null;
    if (modelId && !binding) throw new ApiError(404, "binding_not_found", "该渠道未绑定此模型");

    const started = Date.now();
    if (modelId && binding) {
      const model = await queryOne<{ capability: string }>(`SELECT capability FROM models WHERE model_id = ?`, [modelId]);
      if (!model) throw new ApiError(404, "model_not_found", "模型不存在");
      if (model.capability === "text") {
        // 显式测试会真实调用一次（计费在上游侧），因此只发 1 token
        const ctx = {
          channel,
          binding,
          apiKey: channel.api_key_cipher
            ? decryptChannelSecret(channel.api_key_cipher, channelAad(id, channel.api_key_version))
            : "",
          providerModel: binding.provider_model,
          logicalModel: modelId,
        };
        try {
          const adapter = adapterFor(channel.provider_type);
          const request = adapter.buildChat(
            ctx,
            { messages: [{ role: "user", content: "ping" }], maxTokens: 1, temperature: 0 },
            false,
          );
          request.timeoutMs = Math.min(30_000, channel.timeout_ms);
          request.connectTimeoutMs = Math.min(10_000, channel.connect_timeout_ms);
          const res = channel.provider_type === "mock" ? await runMock(ctx, request) : await fetchUpstream(request, { maxBytes: 256 * 1024 });
          const latencyMs = Date.now() - started;
          const okFlag = res.status >= 200 && res.status < 300;
          await audit(req, "channel.test", `channel:${id}`, { modelId, ok: okFlag, status: res.status, billable: true });
          return ok(reply, {
            ok: okFlag,
            status: res.status,
            latencyMs,
            billable: true,
            modelId,
            error: okFlag ? null : res.body.toString("utf8").slice(0, 300),
          });
        } catch (err) {
          await audit(req, "channel.test", `channel:${id}`, { modelId, ok: false, billable: true });
          return ok(reply, { ok: false, status: 0, latencyMs: Date.now() - started, billable: true, modelId, error: (err as Error).message });
        }
      }
    }

    const probe = await probeChannel(channel, binding ?? null, binding?.model_id ?? "probe");
    await audit(req, "channel.test", `channel:${id}`, { modelId: modelId || null, ok: probe.ok, status: probe.status, billable: false });
    return ok(reply, {
      ok: probe.ok,
      status: probe.status,
      latencyMs: probe.latencyMs,
      billable: false,
      modelId: modelId || null,
      error: probe.error,
    });
  });

  /* ------------------------------ 模型绑定 ------------------------------ */

  app.get("/api/admin/channels/:id/models", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await queryOne(`SELECT id FROM channels WHERE id = ?`, [id]))) throw new ApiError(404, "channel_not_found", "渠道不存在");
    const bindings = await queryAll<ChannelModelRecord>(`SELECT * FROM channel_models WHERE channel_id = ? ORDER BY model_id`, [id]);
    return ok(reply, { items: bindings.map(bindingView) });
  });

  app.post("/api/admin/channels/:id/models", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await queryOne(`SELECT id FROM channels WHERE id = ?`, [id]))) throw new ApiError(404, "channel_not_found", "渠道不存在");
    const body = asObject(req.body);
    const modelId = asString(body.modelId, "modelId", { max: 120 }).trim();
    const providerModel = asString(body.providerModel, "providerModel", { max: 200 }).trim();
    const model = await queryOne<{ capability: string }>(`SELECT capability FROM models WHERE model_id = ?`, [modelId]);
    if (!model) throw new ApiError(404, "model_not_found", "逻辑模型不存在，请先在模型中心注册");

    const supportsVideo = body.supportsVideo === true ? 1 : 0;
    if (supportsVideo && model.capability !== "video") {
      throw new ApiError(400, "invalid_capability", "只有视频类模型可以标记 supportsVideo");
    }
    if (await queryOne(`SELECT id FROM channel_models WHERE channel_id = ? AND provider_model = ?`, [id, providerModel])) {
      throw new ApiError(409, "binding_exists", "该渠道已存在同名上游模型");
    }

    const ts = now();
    const insertedId = await insertReturningId(
      `INSERT INTO channel_models
         (channel_id, model_id, provider_model, enabled, context_length, max_output_tokens,
          supports_streaming, supports_vision, supports_tools, supports_video,
          upstream_in_micros_per_1k, upstream_out_micros_per_1k, upstream_call_micros, params_override, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        modelId,
        providerModel,
        body.enabled === false ? 0 : 1,
        body.contextLength === undefined || body.contextLength === null ? null : asInt(body.contextLength, "contextLength", { min: 1, max: 100_000_000 }),
        body.maxOutputTokens === undefined || body.maxOutputTokens === null ? null : asInt(body.maxOutputTokens, "maxOutputTokens", { min: 1, max: 10_000_000 }),
        body.supportsStreaming === false ? 0 : 1,
        body.supportsVision === true ? 1 : 0,
        body.supportsTools === true ? 1 : 0,
        supportsVideo,
        asInt(body.upstreamInMicrosPer1k ?? 0, "upstreamInMicrosPer1k", { min: 0, max: 10_000_000_000 }),
        asInt(body.upstreamOutMicrosPer1k ?? 0, "upstreamOutMicrosPer1k", { min: 0, max: 10_000_000_000 }),
        asInt(body.upstreamCallMicros ?? 0, "upstreamCallMicros", { min: 0, max: 10_000_000_000 }),
        JSON.stringify(parseOptions(body.paramsOverride)),
        ts,
        ts,
      ],
    );
    await audit(req, "channel_model.create", `channel:${id}`, { modelId, providerModel });
    const binding = (await queryOne<ChannelModelRecord>(`SELECT * FROM channel_models WHERE id = ?`, [insertedId]))!;
    return ok(reply, bindingView(binding), 201);
  });

  app.patch("/api/admin/channel-models/:bindingId", { preHandler: requireAdmin }, async (req, reply) => {
    const bindingId = asInt((req.params as { bindingId: string }).bindingId, "bindingId", { min: 1 });
    const binding = await queryOne<ChannelModelRecord>(`SELECT * FROM channel_models WHERE id = ?`, [bindingId]);
    if (!binding) throw new ApiError(404, "binding_not_found", "绑定不存在");
    const body = asObject(req.body);

    const sets: string[] = [];
    const values: unknown[] = [];
    const changed: Record<string, unknown> = {};

    if (body.providerModel !== undefined) {
      const providerModel = asString(body.providerModel, "providerModel", { max: 200 }).trim();
      const clash = await queryOne<{ id: number }>(
        `SELECT id FROM channel_models WHERE channel_id = ? AND provider_model = ? AND id <> ?`,
        [binding.channel_id, providerModel, bindingId],
      );
      if (clash) throw new ApiError(409, "binding_exists", "该渠道已存在同名上游模型");
      sets.push("provider_model = ?");
      values.push(providerModel);
      changed.providerModel = providerModel;
    }
    for (const [field, column] of [
      ["enabled", "enabled"],
      ["supportsStreaming", "supports_streaming"],
      ["supportsVision", "supports_vision"],
      ["supportsTools", "supports_tools"],
      ["supportsVideo", "supports_video"],
    ] as Array<[string, string]>) {
      if (body[field] === undefined) continue;
      if (typeof body[field] !== "boolean") throw new ApiError(400, "invalid_param", `${field} 必须是布尔值`);
      sets.push(`${column} = ?`);
      values.push(body[field] ? 1 : 0);
      changed[field] = body[field];
    }
    for (const [field, column, min, max] of [
      ["contextLength", "context_length", 1, 100_000_000],
      ["maxOutputTokens", "max_output_tokens", 1, 10_000_000],
      ["upstreamInMicrosPer1k", "upstream_in_micros_per_1k", 0, 10_000_000_000],
      ["upstreamOutMicrosPer1k", "upstream_out_micros_per_1k", 0, 10_000_000_000],
      ["upstreamCallMicros", "upstream_call_micros", 0, 10_000_000_000],
    ] as Array<[string, string, number, number]>) {
      if (body[field] === undefined) continue;
      if (body[field] === null && (field === "contextLength" || field === "maxOutputTokens")) {
        sets.push(`${column} = NULL`);
        continue;
      }
      const value = asInt(body[field], field, { min, max });
      sets.push(`${column} = ?`);
      values.push(value);
      changed[field] = value;
    }
    if (body.paramsOverride !== undefined) {
      sets.push("params_override = ?");
      values.push(JSON.stringify(parseOptions(body.paramsOverride)));
      changed.paramsOverride = true;
    }

    if (sets.length === 0) throw new ApiError(400, "no_changes", "没有需要更新的字段");
    sets.push("updated_at = ?");
    values.push(now(), bindingId);
    await execute(`UPDATE channel_models SET ${sets.join(", ")} WHERE id = ?`, values);
    await audit(req, "channel_model.update", `channel:${binding.channel_id}`, { bindingId, ...changed });
    return ok(reply, bindingView((await queryOne<ChannelModelRecord>(`SELECT * FROM channel_models WHERE id = ?`, [bindingId]))!));
  });

  app.delete("/api/admin/channel-models/:bindingId", { preHandler: requireAdmin }, async (req, reply) => {
    const bindingId = asInt((req.params as { bindingId: string }).bindingId, "bindingId", { min: 1 });
    const binding = await queryOne<ChannelModelRecord>(`SELECT * FROM channel_models WHERE id = ?`, [bindingId]);
    if (!binding) throw new ApiError(404, "binding_not_found", "绑定不存在");
    await execute(`DELETE FROM channel_models WHERE id = ?`, [bindingId]);
    await audit(req, "channel_model.delete", `channel:${binding.channel_id}`, {
      bindingId,
      modelId: binding.model_id,
      providerModel: binding.provider_model,
    });
    return ok(reply, { deleted: bindingId });
  });

  /* ------------------------------ 单渠道用量 ------------------------------ */

  app.get("/api/admin/channels/:id/usage", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!(await queryOne(`SELECT id FROM channels WHERE id = ?`, [id]))) throw new ApiError(404, "channel_not_found", "渠道不存在");
    const days = Math.max(1, Math.min(90, Number((req.query as Record<string, unknown>).days ?? 7) || 7));
    const summary = (await channelUsageSummary(id, days))[0] ?? {
      channelId: id,
      requests: 0,
      success: 0,
      failed: 0,
      promptTokens: 0,
      completionTokens: 0,
      upstreamCostMicros: 0,
      salesCents: 0,
      avgLatencyMs: 0,
      grossMarginMicros: 0,
    };
    return ok(reply, { days, summary, models: await modelUsageSummary(id, days) });
  });
}
