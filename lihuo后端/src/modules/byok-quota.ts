import type { FastifyInstance } from "fastify";

import { now } from "../db.ts";
import { queryAll } from "../dal/index.ts";
import { audit } from "../core/audit.ts";
import {
  assignUserQuota,
  createQuotaPlan,
  deleteQuotaPlan,
  listQuotaPlans,
  planView,
  updateQuotaPlan,
  userQuotaAssignment,
  QUOTA_LIMIT_KEYS,
  type PlanInput,
  type QuotaLimits,
} from "../core/byok/quota/plans.ts";
import { getQuotaSnapshot } from "../core/byok/quota/service.ts";
import { ApiError, asInt, asObject, asString, ok, requireAdmin, requireUser } from "../http/context.ts";

const PLAN_FIELDS: Array<keyof QuotaLimits> = [...QUOTA_LIMIT_KEYS];

function parseLimits(body: Record<string, unknown>, partial: boolean): Partial<QuotaLimits> {
  const out: Partial<QuotaLimits> = {};
  for (const field of PLAN_FIELDS) {
    if (body[field] === undefined) {
      if (!partial) throw new ApiError(400, "missing_quota_field", `缺少配额字段：${field}`);
      continue;
    }
    out[field] = asInt(body[field], field, { min: -1, max: 10_000_000_000 });
  }
  return out;
}

function planInput(body: Record<string, unknown>): PlanInput {
  const id = asString(body.id, "id", { max: 64 }).trim();
  const name = asString(body.name, "name", { max: 80 }).trim();
  if (!name) throw new ApiError(400, "invalid_plan_name", "计划名称不能为空");
  return {
    id,
    name,
    description: body.description === undefined ? "" : asString(body.description, "description", { max: 300 }),
    enabled: body.enabled !== false,
    isDefault: body.isDefault === true,
    ...(parseLimits(body, false) as QuotaLimits),
  };
}

export default async function byokQuotaRoutes(app: FastifyInstance): Promise<void> {
  /* ------------------------------ 用户 ------------------------------ */

  app.get("/api/me/byok-quota", { preHandler: requireUser }, async (req, reply) => {
    const snapshot = await getQuotaSnapshot(req.user!.id);
    return ok(reply, {
      plan: planView(snapshot.effective.plan),
      planId: snapshot.effective.planId,
      limits: snapshot.effective.limits,
      usage: snapshot.usage,
      resetAt: snapshot.resetAt,
    });
  });

  /* ------------------------------ 管理端：计划 ------------------------------ */

  app.get("/api/admin/byok-quota/plans", { preHandler: requireAdmin }, async (_req, reply) => {
    return ok(reply, { items: (await listQuotaPlans(true)).map(planView) });
  });

  app.post("/api/admin/byok-quota/plans", { preHandler: requireAdmin }, async (req, reply) => {
    const body = asObject(req.body);
    const input = planInput(body);
    const plan = await createQuotaPlan(input);
    await audit(req, "byok.quota.plan.create", `byok-quota-plan:${plan.id}`, {
      name: plan.name,
      qps: plan.qps,
      dailyRequests: plan.dailyRequests,
    });
    return ok(reply, planView(plan), 201);
  });

  app.patch("/api/admin/byok-quota/plans/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const patch: Partial<QuotaLimits> & { name?: string; description?: string; enabled?: boolean; isDefault?: boolean } = {};
    if (body.name !== undefined) patch.name = asString(body.name, "name", { max: 80 }).trim();
    if (body.description !== undefined) patch.description = asString(body.description, "description", { max: 300 });
    if (body.enabled !== undefined) patch.enabled = body.enabled === true;
    if (body.isDefault !== undefined) patch.isDefault = body.isDefault === true;
    Object.assign(patch, parseLimits(body, true));
    const plan = await updateQuotaPlan(id, patch);
    await audit(req, "byok.quota.plan.update", `byok-quota-plan:${id}`, { fields: Object.keys(patch) });
    return ok(reply, planView(plan));
  });

  app.delete("/api/admin/byok-quota/plans/:id", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await deleteQuotaPlan(id);
    await audit(req, "byok.quota.plan.delete", `byok-quota-plan:${id}`, { id });
    return ok(reply, { deleted: id });
  });

  /* ------------------------------ 管理端：用户分配 ------------------------------ */

  app.get("/api/admin/users/:id/byok-quota", { preHandler: requireAdmin }, async (req, reply) => {
    const userId = asInt((req.params as { id: string }).id, "id", { min: 1 });
    const assignment = await userQuotaAssignment(userId);
    if (!assignment) throw new ApiError(404, "user_not_found", "用户不存在");
    const snapshot = await getQuotaSnapshot(userId);
    return ok(reply, {
      userId,
      planId: assignment.planId,
      plan: planView(snapshot.effective.plan),
      limits: snapshot.effective.limits,
      overrides: assignment.overrides,
      usage: snapshot.usage,
      resetAt: snapshot.resetAt,
    });
  });

  app.put("/api/admin/users/:id/byok-quota", { preHandler: requireAdmin }, async (req, reply) => {
    const userId = asInt((req.params as { id: string }).id, "id", { min: 1 });
    const body = asObject(req.body);
    const existing = await userQuotaAssignment(userId);
    if (!existing) throw new ApiError(404, "user_not_found", "用户不存在");

    let planId: string | null = existing.planId;
    if (body.planId !== undefined) {
      planId = body.planId === null || body.planId === "" ? null : asString(body.planId, "planId", { max: 64 }).trim();
    }
    // 未显式传 overrides 时保留原覆盖；传 {} 才是清空
    let overrides: Partial<QuotaLimits> = existing.overrides;
    if (body.overrides !== undefined) {
      const raw = asObject(body.overrides);
      const next: Partial<QuotaLimits> = {};
      for (const key of Object.keys(raw)) {
        if (!PLAN_FIELDS.includes(key as keyof QuotaLimits)) {
          throw new ApiError(400, "invalid_override", `不支持覆盖字段：${key}`);
        }
      }
      for (const key of PLAN_FIELDS) {
        if (!Object.hasOwn(raw, key)) continue;
        next[key] = asInt(raw[key], key, { min: -1, max: 10_000_000_000 });
      }
      overrides = next;
    }
    const effective = await assignUserQuota(userId, planId, overrides);
    await audit(req, "byok.quota.user.assign", `user:${userId}`, {
      planId,
      overrides,
    });
    return ok(reply, {
      userId,
      planId,
      plan: planView(effective.plan),
      limits: effective.limits,
      overrides: effective.overrides,
    });
  });

  app.get("/api/admin/byok-quota/usage", { preHandler: requireAdmin }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const userId = query.userId === undefined ? null : asInt(query.userId, "userId", { min: 1 });
    const from = query.from === undefined ? null : asInt(query.from, "from", { min: 0 });
    const to = query.to === undefined ? null : asInt(query.to, "to", { min: 0 });
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (userId !== null) {
      clauses.push("user_id = ?");
      params.push(userId);
    }
    if (from !== null) {
      clauses.push("day >= ?");
      params.push(from);
    }
    if (to !== null) {
      clauses.push("day <= ?");
      params.push(to);
    }
    params.push(500);
    const rows = await queryAll(
      `SELECT user_id, day, requests, chat_requests, image_requests, audio_requests, stream_requests, rejected, updated_at
       FROM byok_quota_usage_daily ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
       ORDER BY day DESC, user_id ASC LIMIT ?`,
      params,
    );
    return ok(reply, { items: rows, generatedAt: now() });
  });
}
