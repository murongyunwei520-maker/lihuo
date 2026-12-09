import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

import { now, parseJson } from "../db.ts";
import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { audit } from "../core/audit.ts";
import { ApiError, asObject, asString, ok, requireUser } from "../http/context.ts";

/**
 * Agent / Skill 云端运行时（v1.0 G）
 * ------------------------------------------------------------
 * 云端只负责：版本、发布、权限声明、预算、运行记录、审批、恢复。
 * 本地画布交互、本地 MCP、本地 Agent 执行仍由 canvas-agent 负责；
 * 本地消息的 threadId / turnId / itemId 归属不经过这里，也不会被改写。
 * 预算用整数「分」做上限；开启计费时走唯一账本（reserve/refund，ref_id 幂等）。
 */

export const SKILL_PERMISSIONS = new Set(["canvas.read", "canvas.write", "assets.read", "assets.write", "models.generate", "network.fetch", "local.files", "local.bridge"]);
export const RUN_STATUSES = new Set(["queued", "running", "waiting_approval", "succeeded", "failed", "cancelled"]);

interface Row { [k: string]: unknown; id: string; owner_id: number }

function permList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ApiError(400, "invalid_param", `${field} 必须是字符串数组`);
  const items = value.map((v) => String(v)).slice(0, 20);
  const bad = items.filter((v) => !SKILL_PERMISSIONS.has(v));
  if (bad.length) throw new ApiError(400, "invalid_permission", `不支持的权限：${bad.join(", ")}`);
  return items;
}

async function ownedSkill(userId: number, id: string): Promise<Row> {
  const row = await queryOne<Row>(`SELECT * FROM skills WHERE id = ? AND owner_id = ?`, [id, userId]);
  if (!row) throw new ApiError(404, "skill_not_found", "Skill 不存在");
  return row;
}

function skillShape(r: Row) {
  return { id: r.id, name: r.name, description: r.description, permissions: parseJson<string[]>(r.permissions as string, []), scope: parseJson<string[]>(r.scope as string, []), budgetCents: Number(r.budget_cents), status: r.status, createdAt: r.created_at, updatedAt: r.updated_at };
}

export default async function agentSkillRoutes(app: FastifyInstance): Promise<void> {
  /* ------------------------------ Skill ------------------------------ */

  app.get("/api/skills", { preHandler: requireUser }, async (req, reply) => {
    const rows = await queryAll<Row>(`SELECT * FROM skills WHERE owner_id = ? OR status = 'published' ORDER BY updated_at DESC`, [req.user!.id]);
    return ok(reply, { items: rows.map(skillShape) });
  });

  app.get("/api/skills/:id", { preHandler: requireUser }, async (req, reply) => {
    // 已发布的 Skill 对所有人可读；草稿 / 停用只对作者可见
    const { id } = req.params as { id: string };
    const row = await queryOne<Row>(`SELECT * FROM skills WHERE id = ? AND (owner_id = ? OR status = 'published')`, [id, req.user!.id]);
    if (!row) throw new ApiError(404, "skill_not_found", "Skill 不存在");
    return ok(reply, skillShape(row));
  });

  app.post("/api/skills", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const id = randomUUID(); const ts = now();
    await execute(`INSERT INTO skills (id, owner_id, name, description, permissions, scope, budget_cents, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      [id, req.user!.id, asString(body.name, "name", { max: 80 }), body.description ? asString(body.description, "description", { max: 2000 }) : "",
       JSON.stringify(permList(body.permissions, "permissions")), JSON.stringify(Array.isArray(body.scope) ? body.scope.map((v) => String(v)).slice(0, 20) : []),
       Number.isInteger(body.budgetCents) ? Number(body.budgetCents) : 0, ts, ts]);
    return ok(reply, skillShape(await ownedSkill(req.user!.id, id)), 201);
  });

  app.patch("/api/skills/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    await ownedSkill(req.user!.id, id);
    const sets: string[] = []; const values: unknown[] = [];
    if (body.name !== undefined) { sets.push("name = ?"); values.push(asString(body.name, "name", { max: 80 })); }
    if (body.description !== undefined) { sets.push("description = ?"); values.push(asString(body.description, "description", { max: 2000, optional: true })); }
    if (body.permissions !== undefined) { sets.push("permissions = ?"); values.push(JSON.stringify(permList(body.permissions, "permissions"))); }
    if (body.scope !== undefined) { sets.push("scope = ?"); values.push(JSON.stringify(Array.isArray(body.scope) ? body.scope.map((v) => String(v)).slice(0, 20) : [])); }
    if (body.budgetCents !== undefined) { sets.push("budget_cents = ?"); values.push(Number(body.budgetCents)); }
    if (!sets.length) throw new ApiError(400, "no_changes", "没有需要更新的字段");
    sets.push("updated_at = ?"); values.push(now(), id, req.user!.id);
    await execute(`UPDATE skills SET ${sets.join(", ")} WHERE id = ? AND owner_id = ?`, values);
    return ok(reply, skillShape(await ownedSkill(req.user!.id, id)));
  });

  /** 新增一个版本并发布；manifest 是 Skill 的执行说明（JSON），带 checksum 可追溯 */
  app.post("/api/skills/:id/versions", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    await ownedSkill(req.user!.id, id);
    const manifest = JSON.stringify(body.manifest && typeof body.manifest === "object" ? body.manifest : {});
    const checksum = createHash("sha256").update(manifest).digest("hex");
    const ts = now(); const publish = body.publish === true;
    const versionId = await transaction(async (tx) => {
      const last = await tx.queryOne<{ n: number }>(`SELECT MAX(version) AS n FROM skill_versions WHERE skill_id = ?`, [id]);
      const version = Number(last?.n ?? 0) + 1;
      const vid = await tx.insertReturningId(`INSERT INTO skill_versions (skill_id, version, manifest, checksum, published_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [id, version, manifest, checksum, publish ? ts : null, ts]);
      if (publish) await tx.execute(`UPDATE skills SET status = 'published', updated_at = ? WHERE id = ?`, [ts, id]);
      return vid;
    });
    await audit(req, publish ? "skill.publish" : "skill.version", id, { versionId, checksum });
    return ok(reply, { id: versionId, skillId: id, checksum, published: publish }, 201);
  });

  app.post("/api/skills/:id/disable", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await ownedSkill(req.user!.id, id);
    await execute(`UPDATE skills SET status = 'disabled', updated_at = ? WHERE id = ?`, [now(), id]);
    return ok(reply, { id, status: "disabled" });
  });

  app.get("/api/skills/:id/versions", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await ownedSkill(req.user!.id, id);
    const rows = await queryAll<{ id: number; version: number; checksum: string; published_at: number | null; created_at: number }>(`SELECT id, version, checksum, published_at, created_at FROM skill_versions WHERE skill_id = ? ORDER BY version DESC`, [id]);
    return ok(reply, { items: rows.map((r) => ({ id: r.id, version: Number(r.version), checksum: r.checksum, publishedAt: r.published_at, createdAt: r.created_at })) });
  });

  /* ------------------------------ Agent ------------------------------ */

  app.get("/api/agents", { preHandler: requireUser }, async (req, reply) => {
    const rows = await queryAll<Row>(`SELECT * FROM agents WHERE owner_id = ? ORDER BY updated_at DESC`, [req.user!.id]);
    return ok(reply, { items: rows.map(agentShape) });
  });

  app.post("/api/agents", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const skillIds = Array.isArray(body.skillIds) ? body.skillIds.map((v) => String(v)).slice(0, 10) : [];
    for (const sid of skillIds) await ownedSkill(req.user!.id, sid);
    const id = randomUUID(); const ts = now();
    await execute(`INSERT INTO agents (id, owner_id, name, description, skill_ids, config, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
      [id, req.user!.id, asString(body.name, "name", { max: 80 }), body.description ? asString(body.description, "description", { max: 2000 }) : "", JSON.stringify(skillIds), JSON.stringify(body.config && typeof body.config === "object" ? body.config : {}), ts, ts]);
    return ok(reply, agentShape((await queryOne<Row>(`SELECT * FROM agents WHERE id = ?`, [id]))!), 201);
  });

  app.patch("/api/agents/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const row = await queryOne<Row>(`SELECT * FROM agents WHERE id = ? AND owner_id = ?`, [id, req.user!.id]);
    if (!row) throw new ApiError(404, "agent_not_found", "Agent 不存在");
    const sets: string[] = []; const values: unknown[] = [];
    if (body.name !== undefined) { sets.push("name = ?"); values.push(asString(body.name, "name", { max: 80 })); }
    if (body.description !== undefined) { sets.push("description = ?"); values.push(asString(body.description, "description", { max: 2000, optional: true })); }
    if (body.skillIds !== undefined) {
      const skillIds = Array.isArray(body.skillIds) ? body.skillIds.map((v) => String(v)).slice(0, 10) : [];
      for (const sid of skillIds) await ownedSkill(req.user!.id, sid);
      sets.push("skill_ids = ?"); values.push(JSON.stringify(skillIds));
    }
    if (body.status !== undefined && ["draft", "published", "disabled"].includes(String(body.status))) { sets.push("status = ?"); values.push(String(body.status)); }
    if (!sets.length) throw new ApiError(400, "no_changes", "没有需要更新的字段");
    sets.push("updated_at = ?"); values.push(now(), id, req.user!.id);
    await execute(`UPDATE agents SET ${sets.join(", ")} WHERE id = ? AND owner_id = ?`, values);
    return ok(reply, agentShape((await queryOne<Row>(`SELECT * FROM agents WHERE id = ?`, [id]))!));
  });

  /* ------------------------------ Run ------------------------------ */

  app.post("/api/agent-runs", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const userId = req.user!.id;
    const agentId = asString(body.agentId, "agentId", { max: 64 });
    const budget = body.budgetCents ?? 0;
    if (typeof budget !== "number" || !Number.isInteger(budget) || budget < 0 || budget > 1_000_000) {
      throw new ApiError(400, "invalid_budget", "budgetCents 必须是 0 ~ 1000000 之间的整数");
    }
    const versionId = body.skillVersionId == null ? null : Number(body.skillVersionId);
    if (versionId !== null && (!["number", "string"].includes(typeof body.skillVersionId) || !Number.isSafeInteger(versionId) || versionId <= 0)) {
      throw new ApiError(400, "invalid_skill_version", "skillVersionId 必须是正整数");
    }
    const id = randomUUID(); const ts = now();
    await transaction(async tx => {
      const agent = await tx.queryOne<Row>(`SELECT id, skill_ids FROM agents WHERE id = ? AND owner_id = ?`, [agentId, userId], { lock: "update" });
      if (!agent) throw new ApiError(404, "agent_not_found", "Agent 不存在");
      if (versionId !== null) {
        const version = await tx.queryOne<{ skill_id: string }>(`SELECT v.skill_id FROM skill_versions v JOIN skills s ON s.id = v.skill_id WHERE v.id = ? AND s.owner_id = ?`, [versionId, userId]);
        if (!version || !parseJson<string[]>(agent.skill_ids as string, []).includes(version.skill_id)) {
          throw new ApiError(404, "skill_version_not_found", "当前 Agent 无此 Skill 版本");
        }
      }
      await tx.execute(`INSERT INTO agent_runs (id, user_id, agent_id, skill_version_id, status, budget_cents, spent_cents, context, created_at) VALUES (?, ?, ?, ?, 'queued', ?, 0, ?, ?)`,
        [id, userId, agent.id, versionId, budget, JSON.stringify(body.context && typeof body.context === "object" ? body.context : {}).slice(0, 20000), ts]);
    });
    return ok(reply, { id, status: "queued", budgetCents: budget }, 201);
  });

  app.get("/api/agent-runs", { preHandler: requireUser }, async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 20) || 20));
    const offset = Math.max(0, Number(q.offset ?? 0) || 0);
    const status = typeof q.status === "string" && RUN_STATUSES.has(q.status) ? q.status : null;
    const rows = status
      ? await queryAll<Row>(`SELECT * FROM agent_runs WHERE user_id = ? AND status = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`, [req.user!.id, status, limit, offset])
      : await queryAll<Row>(`SELECT * FROM agent_runs WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`, [req.user!.id, limit, offset]);
    const total = await queryOne<{ n: number }>(status ? `SELECT COUNT(*) AS n FROM agent_runs WHERE user_id = ? AND status = ?` : `SELECT COUNT(*) AS n FROM agent_runs WHERE user_id = ?`, status ? [req.user!.id, status] : [req.user!.id]);
    return ok(reply, { items: rows.map(runShape), total: Number(total?.n ?? 0), limit, offset });
  });

  app.get("/api/agent-runs/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = await queryOne<Row>(`SELECT * FROM agent_runs WHERE id = ? AND user_id = ?`, [id, req.user!.id]);
    if (!run) throw new ApiError(404, "run_not_found", "运行不存在");
    const steps = await queryAll<Row>(`SELECT * FROM agent_run_steps WHERE run_id = ? ORDER BY seq`, [id]);
    const approvals = await queryAll<Row>(`SELECT * FROM agent_run_approvals WHERE run_id = ? ORDER BY id`, [id]);
    return ok(reply, { ...runShape(run), steps: steps.map(stepShape), approvals: approvals.map(approvalShape) });
  });

  /** 用户会话只登记免费步骤和审批请求；收费执行由独立的服务端入口处理。 */
  app.post("/api/agent-runs/:id/steps", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const userId = req.user!.id;
    const cost = body.costCents === undefined ? 0 : body.costCents;
    if (typeof cost !== "number" || !Number.isSafeInteger(cost) || cost < 0) throw new ApiError(400, "invalid_cost", "costCents 必须是非负整数");
    if (body.requiresApproval !== undefined && typeof body.requiresApproval !== "boolean") throw new ApiError(400, "invalid_approval", "requiresApproval 必须是布尔值");
    const needsApproval = body.requiresApproval === true;
    const out = await transaction(async (tx) => {
      const run = await tx.queryOne<Row>(`SELECT * FROM agent_runs WHERE id = ? AND user_id = ?`, [id, userId], { lock: "update" });
      if (!run) throw new ApiError(404, "run_not_found", "运行不存在");
      if (run.status === "waiting_approval") throw new ApiError(409, "approval_pending", "存在待审批步骤，不能继续");
      if (!["queued", "running"].includes(String(run.status))) throw new ApiError(409, "run_finished", "运行已结束");
      if (cost !== 0) throw new ApiError(403, "paid_executor_required", "付费步骤必须由受信任的服务端执行器处理");
      const last = await tx.queryOne<{ n: number }>(`SELECT MAX(seq) AS n FROM agent_run_steps WHERE run_id = ?`, [id]);
      const seq = Number(last?.n ?? 0) + 1;
      const ts = now();
      const stepId = await tx.insertReturningId(
        `INSERT INTO agent_run_steps (run_id, seq, kind, status, input, output, cost_cents, created_at) VALUES (?, ?, ?, ?, ?, '{}', 0, ?)`,
        [id, seq, asString(body.kind, "kind", { max: 40 }), needsApproval ? "waiting_approval" : "succeeded", JSON.stringify(body.input ?? {}).slice(0, 20000), ts]);
      if (needsApproval) {
        await tx.insertReturningId(`INSERT INTO agent_run_approvals (run_id, step_id, status, requester_id, created_at) VALUES (?, ?, 'pending', ?, ?)`, [id, stepId, userId, ts]);
        await tx.execute(`UPDATE agent_runs SET status = 'waiting_approval', started_at = COALESCE(started_at, ?) WHERE id = ?`, [ts, id]);
      } else {
        await tx.execute(`UPDATE agent_runs SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?`, [ts, id]);
      }
      return { stepId, seq };
    });
    return ok(reply, out, 201);
  });

  /** 免费步骤允许用户审批；既有待审批收费步骤可拒绝或取消。 */
  app.post("/api/agent-runs/:id/approvals/:approvalId", { preHandler: requireUser }, async (req, reply) => {
    const { id, approvalId } = req.params as { id: string; approvalId: string };
    const body = asObject(req.body);
    const approve = body.decision === "approve";
    if (!approve && body.decision !== "reject") throw new ApiError(400, "invalid_decision", "decision 只能是 approve / reject");
    const ts = now();
    const result = await transaction(async (tx) => {
      const run = await tx.queryOne<Row>(`SELECT * FROM agent_runs WHERE id = ? AND user_id = ?`, [id, req.user!.id], { lock: "update" });
      const ap = run && await tx.queryOne<Row>(`SELECT * FROM agent_run_approvals WHERE id = ? AND run_id = ?`, [Number(approvalId), id]);
      if (!ap || !run) throw new ApiError(404, "approval_not_found", "审批不存在");
      if (ap.status !== "pending" || run.status !== "waiting_approval") throw new ApiError(409, "already_decided", "当前没有可处理的审批");
      const step = await tx.queryOne<Row>(`SELECT cost_cents FROM agent_run_steps WHERE id = ? AND run_id = ? AND status = 'waiting_approval'`, [ap.step_id, id]);
      if (!step) throw new ApiError(409, "invalid_approval_step", "审批关联的待处理步骤不存在");
      if (approve && Number(step.cost_cents) !== 0) throw new ApiError(403, "paid_executor_required", "付费步骤必须由受信任的服务端执行器处理");
      await tx.execute(`UPDATE agent_run_approvals SET status = ?, approver_id = ?, note = ?, decided_at = ? WHERE id = ?`, [approve ? "approved" : "rejected", req.user!.id, body.note ? asString(body.note, "note", { max: 1000 }) : null, ts, Number(approvalId)]);
      await tx.execute(`UPDATE agent_run_steps SET status = ? WHERE id = ?`, [approve ? "succeeded" : "rejected", ap.step_id]);
      if (approve) {
        await tx.execute(`UPDATE agent_runs SET status = 'running' WHERE id = ?`, [id]);
        return { runStatus: "running" };
      }
      await tx.execute(`UPDATE agent_runs SET status = 'failed', error = '审批被拒绝', finished_at = ? WHERE id = ?`, [ts, id]);
      return { runStatus: "failed" };
    });
    await audit(req, approve ? "agent_run.approve" : "agent_run.reject", id, { approvalId: Number(approvalId) });
    return ok(reply, result);
  });

  /** 保存运行回执；该接口不产生账本交易。 */
  app.post("/api/agent-runs/:id/finish", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const status = asString(body.status, "status", { max: 20 });
    if (!["succeeded", "failed", "cancelled"].includes(status)) throw new ApiError(400, "invalid_status", "status 只能是 succeeded / failed / cancelled");
    const run = await transaction(async tx => {
      const current = await tx.queryOne<Row>(`SELECT * FROM agent_runs WHERE id = ? AND user_id = ?`, [id, req.user!.id], { lock: "update" });
      if (!current) throw new ApiError(404, "run_not_found", "运行不存在");
      if (!["queued", "running", "waiting_approval"].includes(String(current.status))) throw new ApiError(409, "run_finished", "运行已结束");
      if (current.status === "waiting_approval") {
        if (status === "succeeded") throw new ApiError(409, "approval_pending", "请先处理待审批步骤");
        await tx.execute("UPDATE agent_run_steps SET status = 'rejected' WHERE run_id = ? AND status = 'waiting_approval'", [id]);
        await tx.execute("UPDATE agent_run_approvals SET status = 'rejected', note = ?, decided_at = ? WHERE run_id = ? AND status = 'pending'", ["运行已终止", now(), id]);
      }
      await tx.execute(`UPDATE agent_runs SET status = ?, error = ?, finished_at = ? WHERE id = ? AND user_id = ?`, [status, body.error ? asString(body.error, "error", { max: 1000 }) : null, now(), id, req.user!.id]);
      return current;
    });
    return ok(reply, { id, status, spentCents: Number(run.spent_cents) });
  });

  /** 失败恢复：从 failed/cancelled 恢复为 queued，保留已花预算与步骤记录（断点续跑） */
  app.post("/api/agent-runs/:id/resume", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const r = await execute(`UPDATE agent_runs SET status = 'queued', error = NULL, finished_at = NULL WHERE id = ? AND user_id = ? AND status IN ('failed','cancelled')`, [id, req.user!.id]);
    if (r.affectedRows === 0) throw new ApiError(409, "not_resumable", "只有失败或已取消的运行可以恢复");
    return ok(reply, { id, status: "queued" });
  });
}

function agentShape(r: Row) {
  return { id: r.id, name: r.name, description: r.description, skillIds: parseJson<string[]>(r.skill_ids as string, []), config: parseJson<Record<string, unknown>>(r.config as string, {}), status: r.status, createdAt: r.created_at, updatedAt: r.updated_at };
}
function runShape(r: Row) {
  return { id: r.id, agentId: r.agent_id, status: r.status, budgetCents: Number(r.budget_cents), spentCents: Number(r.spent_cents), context: parseJson(r.context as string, {}), error: r.error, createdAt: r.created_at, finishedAt: r.finished_at };
}
function stepShape(r: Row) {
  return { id: r.id, seq: Number(r.seq), kind: r.kind, status: r.status, input: parseJson(r.input as string, {}), costCents: Number(r.cost_cents), createdAt: r.created_at };
}
function approvalShape(r: Row) {
  return { id: r.id, stepId: r.step_id, status: r.status, note: r.note, createdAt: r.created_at, decidedAt: r.decided_at };
}
