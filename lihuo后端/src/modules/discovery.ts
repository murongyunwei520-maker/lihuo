import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { now, parseJson } from "../db.ts";
import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { audit } from "../core/audit.ts";
import { getModel } from "../core/registry.ts";
import { applyModelParams } from "../core/model-params.ts";
import { storage } from "../core/storage.ts";
import { ApiError, asObject, asString, ok, pageOf, requireAdmin, requireUser } from "../http/context.ts";

/**
 * 案例广场 / 灵感广场（v1.0 I）
 * ------------------------------------------------------------
 * - 发布时保存「工作流快照」，复用只读快照，不暴露原作者私人画布。
 * - 快照入库前递归剥离凭证类字段（apiKey / token / cookie / authorization ...）。
 * - 审核状态机：pending → approved → (rejected | taken_down)；每次操作写 discovery_reviews。
 * - 复用时对节点 / 连线 ID 做重映射，避免与用户画布现有 ID 冲突。
 */

export const CASE_STATUSES = new Set(["pending", "approved", "rejected", "taken_down"]);

/** 凭证类字段名：不论嵌套多深，一律剥离 */
const SECRET_KEY = /api[-_]?key|token|secret|cookie|authorization|password|credential|session[-_]?id|access[-_]?key|private[-_]?key/i;

export function stripSecrets<T>(value: T, depth = 0): T {
  if (value === null || typeof value !== "object") return value;
  if (depth > 12) return null as T;
  if (Array.isArray(value)) return value.map((item) => stripSecrets(item, depth + 1)) as T;
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype" || SECRET_KEY.test(key)) continue;
    Object.defineProperty(out, key, { value: stripSecrets(inner, depth + 1), enumerable: true, writable: true, configurable: true });
  }
  return out as T;
}

interface CaseRow {
  id: string; user_id: number; title: string; description: string; category: string;
  cover_media_key: string | null; video_media_key: string | null; prompt: string; model: string;
  params: string; ref_assets: string; workflow: string; status: string; review_note: string | null;
  published_at: number | null; created_at: number; updated_at: number;
}

function publicShape(row: CaseRow, favorited: boolean, favCount: number) {
  return {
    id: row.id, title: row.title, description: row.description, category: row.category,
    coverMediaKey: row.cover_media_key, videoMediaKey: row.video_media_key, prompt: row.prompt, model: row.model,
    params: parseJson(row.params, {}), refAssets: parseJson(row.ref_assets, []),
    status: row.status, publishedAt: row.published_at, createdAt: row.created_at, favorited, favoriteCount: favCount,
  };
}

async function visibleCase(userId: number, id: string): Promise<CaseRow> {
  const row = await queryOne<CaseRow>(`SELECT * FROM discovery_cases WHERE id = ?`, [id]);
  // 作者可看自己的任何状态；其他人只能看已通过的
  if (!row || (row.status !== "approved" && row.user_id !== userId)) throw new ApiError(404, "case_not_found", "案例不存在或未公开");
  return row;
}

async function favoriteCounts(ids: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (!ids.length) return map;
  const rows = await queryAll<{ case_id: string; n: number }>(`SELECT case_id, COUNT(*) AS n FROM discovery_favorites WHERE case_id IN (${ids.map(() => "?").join(",")}) GROUP BY case_id`, ids);
  for (const r of rows) map.set(r.case_id, Number(r.n));
  return map;
}

export default async function discoveryRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/discovery/cases", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const { limit, offset, page } = pageOf(q, 20, 50);
    const clauses = ["c.status = 'approved'"]; const params: unknown[] = [];
    if (q.category) { clauses.push("c.category = ?"); params.push(String(q.category).slice(0, 30)); }
    if (q.keyword) { clauses.push("(c.title LIKE ? OR c.prompt LIKE ?)"); const kw = `%${String(q.keyword).replace(/[\\%_]/g, (m) => `\\${m}`).slice(0, 60)}%`; params.push(kw, kw); }
    if (q.model) { clauses.push("c.model = ?"); params.push(String(q.model).slice(0, 120)); }
    const where = clauses.join(" AND ");
    const rows = await queryAll<CaseRow>(`SELECT c.* FROM discovery_cases c WHERE ${where} ORDER BY c.published_at DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM discovery_cases c WHERE ${where}`, params);
    const counts = await favoriteCounts(rows.map((r) => r.id));
    const userId = req.user?.id ?? null;
    const favIds = userId && rows.length
      ? (await queryAll<{ case_id: string }>(`SELECT case_id FROM discovery_favorites WHERE user_id = ? AND case_id IN (${rows.map(() => "?").join(",")})`, [userId, ...rows.map((r) => r.id)])).map((r) => r.case_id)
      : [];
    return ok(reply, { items: rows.map((r) => publicShape(r, favIds.includes(r.id), counts.get(r.id) ?? 0)), total: Number(total?.n ?? 0), page, limit });
  });

  app.get("/api/discovery/cases/:id", async (req, reply) => {
    const row = await visibleCase(req.user?.id ?? -1, (req.params as { id: string }).id);
    const counts = await favoriteCounts([row.id]);
    const fav = req.user ? await queryOne(`SELECT 1 AS x FROM discovery_favorites WHERE user_id = ? AND case_id = ?`, [req.user.id, row.id]) : undefined;
    return ok(reply, publicShape(row, !!fav, counts.get(row.id) ?? 0));
  });

  app.get("/api/discovery/cases/:id/media/:kind", async (req, reply) => {
    const { id, kind } = req.params as { id: string; kind: string };
    const row = await visibleCase(req.user?.id ?? -1, id);
    const key = kind === "cover" ? row.cover_media_key : kind === "video" ? row.video_media_key : null;
    const family = kind === "cover" ? "image/%" : "video/%";
    if (!key || !await queryOne(`SELECT 1 FROM media WHERE key = ? AND user_id = ? AND mime LIKE ?`, [key, row.user_id, family])) {
      throw new ApiError(404, "media_not_found", "案例媒体不存在");
    }
    const target = await storage().signGet(key);
    reply.header("cache-control", "no-store");
    return reply.redirect(target.url);
  });

  /** 发布：workflow 为画布节点 / 连线快照，入库前剥离凭证；status 初始 pending */
  const publish = (direct: boolean) => async (req: FastifyRequest, reply: FastifyReply) => {
    const body = asObject(req.body);
    const userId = req.user!.id;
    const cover = body.coverMediaKey ? asString(body.coverMediaKey, "coverMediaKey", { max: 120 }) : null;
    const video = body.videoMediaKey ? asString(body.videoMediaKey, "videoMediaKey", { max: 120 }) : null;
    const prompt = body.prompt ? asString(body.prompt, "prompt", { max: 20000 }) : "";
    const model = body.model ? asString(body.model, "model", { max: 120 }) : "";
    let params = body.params === undefined ? {} : asObject(body.params);
    if (direct) {
      if ((!cover && !video) || !prompt) throw new ApiError(400, "case_content_required", "请填写提示词并上传图片或视频");
      const registered = await getModel(model);
      if (!registered?.enabled || registered.capability !== (video ? "video" : "image")) {
        throw new ApiError(400, "invalid_case_model", "请选择与案例类型匹配的已上架模型");
      }
      if (!Object.values(params).every((v) => ["string", "number", "boolean"].includes(typeof v))) {
        throw new ApiError(400, "invalid_case_params", "模型参数值必须是字符串、数字或布尔值");
      }
      params = applyModelParams(registered, params);
    }
    for (const [key, family] of [[cover, "image/%"], [video, "video/%"]]) {
      if (key && !await queryOne(`SELECT 1 FROM media WHERE key = ? AND user_id = ? AND mime LIKE ?`, [key, userId, family])) {
        throw new ApiError(400, "invalid_case_media", "案例媒体类型不匹配、未上传完成或不属于当前用户");
      }
    }
    const id = randomUUID(); const ts = now();
    const workflow = stripSecrets(asObject(body.workflow as object));
    if (!Array.isArray((workflow as { nodes?: unknown }).nodes)) throw new ApiError(400, "invalid_workflow", "workflow.nodes 必须是数组");
    if (workflow.edges !== undefined && !Array.isArray(workflow.edges)) throw new ApiError(400, "invalid_workflow", "workflow.edges 必须是数组");
    const status = direct ? "approved" : "pending";
    const payload = [JSON.stringify(stripSecrets(params)), JSON.stringify(stripSecrets(Array.isArray(body.refAssets) ? body.refAssets : [])), JSON.stringify(workflow)];
    if (payload[0].length > 20000 || payload[1].length > 20000 || payload[2].length > 400000) {
      throw new ApiError(400, "case_payload_too_large", "案例参数或工作流超出可保存范围");
    }
    await transaction(async (db) => {
      await db.execute(
      `INSERT INTO discovery_cases (id, user_id, title, description, category, cover_media_key, video_media_key, prompt, model, params, ref_assets, workflow, status, review_note, published_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      [id, userId, asString(body.title, "title", { max: 120 }), body.description ? asString(body.description, "description", { max: 4000 }) : "",
       body.category ? asString(body.category, "category", { max: 30 }) : "other",
       cover, video, prompt, model, ...payload, status, direct ? ts : null, ts, ts],
      );
      await db.execute(`INSERT INTO discovery_reviews (case_id, reviewer_id, action, note, created_at) VALUES (?, ?, ?, NULL, ?)`, [id, userId, direct ? "approve" : "submit", ts]);
    });
    await audit(req, direct ? "discovery.publish" : "discovery.submit", id, { title: body.title });
    return ok(reply, { id, status }, 201);
  };
  app.post("/api/discovery/cases", { preHandler: requireUser }, publish(false));
  app.post("/api/admin/discovery", { preHandler: requireAdmin }, publish(true));

  /** 作者撤回 / 下架自己的案例 */
  app.post("/api/discovery/cases/:id/takedown", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await queryOne<CaseRow>(`SELECT * FROM discovery_cases WHERE id = ?`, [id]);
    if (!row || row.user_id !== req.user!.id) throw new ApiError(404, "case_not_found", "案例不存在");
    if (row.status !== "approved") throw new ApiError(409, "not_published", "只有已通过的案例可以下架");
    await execute(`UPDATE discovery_cases SET status = 'taken_down', updated_at = ? WHERE id = ?`, [now(), id]);
    await execute(`INSERT INTO discovery_reviews (case_id, reviewer_id, action, note, created_at) VALUES (?, ?, 'takedown', '作者下架', ?)`, [id, req.user!.id, now()]);
    return ok(reply, { id, status: "taken_down" });
  });

  app.post("/api/discovery/cases/:id/favorite", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await visibleCase(req.user!.id, id);
    await execute(`INSERT OR IGNORE INTO discovery_favorites (user_id, case_id, created_at) VALUES (?, ?, ?)`, [req.user!.id, id, now()]);
    return ok(reply, { favorited: true }, 201);
  });

  app.delete("/api/discovery/cases/:id/favorite", { preHandler: requireUser }, async (req, reply) => {
    await execute(`DELETE FROM discovery_favorites WHERE user_id = ? AND case_id = ?`, [req.user!.id, (req.params as { id: string }).id]);
    return ok(reply, { favorited: false });
  });

  /**
   * 一键复用：返回脱敏后的工作流快照，并把节点 / 连线 ID 重映射为新 ID，
   * 调用方直接按返回值导入自己的画布，不会与现有节点冲突，也拿不到原作者的 ID 空间。
   */
  app.get("/api/discovery/cases/:id/reuse", { preHandler: requireUser }, async (req, reply) => {
    const row = await visibleCase(req.user!.id, (req.params as { id: string }).id);
    const wf = stripSecrets(parseJson<{ nodes?: unknown[]; edges?: unknown[] }>(row.workflow, {}));
    const idMap = new Map<string, string>();
    const nodes = (wf.nodes ?? []).map((raw) => {
      const node = asRecord(raw);
      const oldId = String(node.id ?? "");
      const newId = randomUUID();
      if (oldId) idMap.set(oldId, newId);
      return { ...node, id: newId, metadata: { ...(node.metadata as Record<string, unknown> | undefined), reusedFromCase: row.id } };
    });
    const edges = (wf.edges ?? []).map((raw) => {
      const e = asRecord(raw);
      return { ...e, id: typeof e.id === "string" ? randomUUID() : e.id, source: idMap.get(String(e.source)) ?? e.source, target: idMap.get(String(e.target)) ?? e.target };
    });
    await audit(req, "discovery.reuse", row.id, { nodes: nodes.length });
    return ok(reply, { caseId: row.id, nodes, edges, idMap: Object.fromEntries(idMap), model: row.model, params: parseJson(row.params, {}), prompt: row.prompt });
  });

  app.get("/api/discovery/me", { preHandler: requireUser }, async (req, reply) => {
    const rows = await queryAll<CaseRow>(`SELECT * FROM discovery_cases WHERE user_id = ? ORDER BY created_at DESC LIMIT 100`, [req.user!.id]);
    return ok(reply, { items: rows.map((r) => ({ id: r.id, title: r.title, status: r.status, reviewNote: r.review_note, createdAt: r.created_at, publishedAt: r.published_at })) });
  });

  /* ------------------------------ 后台审核 ------------------------------ */

  app.get("/api/admin/discovery", { preHandler: requireAdmin }, async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const { limit, offset, page } = pageOf(q, 20, 100);
    const status = String(q.status ?? "");
    const where = status && CASE_STATUSES.has(status) ? "c.status = ?" : "1=1";
    const params = status && CASE_STATUSES.has(status) ? [status] : [];
    const rows = await queryAll<CaseRow & { username: string }>(
      `SELECT c.*, u.username FROM discovery_cases c LEFT JOIN users u ON u.id = c.user_id WHERE ${where} ORDER BY c.created_at DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM discovery_cases c WHERE ${where}`, params);
    return ok(reply, { items: rows.map((r) => ({ ...publicShape(r, false, 0), author: r.username, reviewNote: r.review_note })), total: Number(total?.n ?? 0), page, limit });
  });

  app.get("/api/admin/discovery/:id/reviews", { preHandler: requireAdmin }, async (req, reply) => {
    const rows = await queryAll<{ id: number; reviewer_id: number; action: string; note: string | null; created_at: number; username: string }>(
      `SELECT r.id, r.reviewer_id, r.action, r.note, r.created_at, u.username FROM discovery_reviews r LEFT JOIN users u ON u.id = r.reviewer_id WHERE r.case_id = ? ORDER BY r.id`, [(req.params as { id: string }).id]);
    return ok(reply, { items: rows.map((r) => ({ id: r.id, reviewerId: r.reviewer_id, reviewer: r.username, action: r.action, note: r.note, createdAt: r.created_at })) });
  });

  /** action: approve / reject / takedown；非法状态流转直接 409 */
  app.post("/api/admin/discovery/:id/review", { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const action = asString(body.action, "action", { max: 20 });
    const next = { approve: "approved", reject: "rejected", takedown: "taken_down" }[action];
    if (!next) throw new ApiError(400, "invalid_action", "action 只能是 approve / reject / takedown");
    const note = body.note ? asString(body.note, "note", { max: 1000 }) : null;
    const ts = now();
    const applied = await transaction(async (tx) => {
      const row = await tx.queryOne<CaseRow>(`SELECT status FROM discovery_cases WHERE id = ?`, [id]);
      if (!row) throw new ApiError(404, "case_not_found", "案例不存在");
      const cur = row.status;
      const legal = (action === "approve" && cur === "pending") || (action === "reject" && cur === "pending") || (action === "takedown" && cur === "approved");
      if (!legal) throw new ApiError(409, "invalid_transition", `当前状态 ${cur} 不允许执行 ${action}`);
      await tx.execute(`UPDATE discovery_cases SET status = ?, review_note = ?, published_at = CASE WHEN ? = 'approved' THEN ? ELSE published_at END, updated_at = ? WHERE id = ?`, [next, note, next, ts, ts, id]);
      await tx.execute(`INSERT INTO discovery_reviews (case_id, reviewer_id, action, note, created_at) VALUES (?, ?, ?, ?, ?)`, [id, req.user!.id, action, note, ts]);
      return next;
    });
    await audit(req, `discovery.${action}`, id, { note });
    return ok(reply, { id, status: applied });
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
