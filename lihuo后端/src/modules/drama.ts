import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

import { now, parseJson } from "../db.ts";
import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { audit } from "../core/audit.ts";
import { ApiError, asObject, asString, ok, pageOf, requireUser } from "../http/context.ts";
import { submitMediaTask } from "./tasks.ts";

/**
 * 短剧工坊后端（v1.0 H）
 * ------------------------------------------------------------
 * 专业创作模块之一：所有资产走全局资产中心（assets.asset_id），所有生成走统一任务入口
 * （submitMediaTask），不另建积分账本或 Worker。分镜结构化字段整体放 data(JSON)，
 * 服务端负责归属、版本与冲突检测；登录用户的正式项目以云端为权威来源。
 */

export const DRAMA_ASSET_KINDS = new Set(["character", "scene", "prop", "costume"]);

interface Owned { user_id: number; id: string; [k: string]: unknown }

async function owned(table: string, userId: number, id: string, label: string): Promise<Owned> {
  const row = await queryOne<Owned>(`SELECT * FROM ${table} WHERE user_id = ? AND id = ?`, [userId, id]);
  if (!row) throw new ApiError(404, "not_found", `${label}不存在`);
  return row;
}

async function ownedProject(userId: number, id: string): Promise<Owned> {
  const row = await queryOne<Owned>(`SELECT * FROM drama_projects WHERE user_id = ? AND id = ? AND deleted_at IS NULL`, [userId, id]);
  if (!row) throw new ApiError(404, "project_not_found", "短剧项目不存在");
  return row;
}

const json = <T>(raw: unknown, fallback: T): T => parseJson<T>(typeof raw === "string" ? raw : null, fallback);
const asRecord = (value: unknown, field: string): Record<string, unknown> => {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new ApiError(400, "invalid_param", `${field} 必须是对象`);
  return value as Record<string, unknown>;
};

export default async function dramaRoutes(app: FastifyInstance): Promise<void> {
  /* ------------------------------ 项目 ------------------------------ */

  app.get("/api/drama/projects", { preHandler: requireUser }, async (req, reply) => {
    const { limit, offset, page } = pageOf(req.query as Record<string, unknown>, 20, 100);
    const userId = req.user!.id;
    const rows = await queryAll<Owned>(`SELECT * FROM drama_projects WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT ? OFFSET ?`, [userId, limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM drama_projects WHERE user_id = ? AND deleted_at IS NULL`, [userId]);
    return ok(reply, { items: rows.map((r) => ({ id: r.id, title: r.title, description: r.description, status: r.status, sourceType: r.source_type, updatedAt: r.updated_at })), total: Number(total?.n ?? 0), page, limit });
  });

  app.post("/api/drama/projects", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const userId = req.user!.id;
    const ts = now();
    const id = randomUUID();
    await execute(
      `INSERT INTO drama_projects (id, user_id, title, description, status, source_type, source_text, analysis, settings, created_at, updated_at) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
      [id, userId, asString(body.title, "title", { max: 120 }), body.description ? asString(body.description, "description", { max: 2000 }) : "",
       body.sourceType ? asString(body.sourceType, "sourceType", { max: 20 }) : null, body.sourceText ? asString(body.sourceText, "sourceText", { max: 200000 }) : null,
       JSON.stringify(asRecord(body.analysis, "analysis")), JSON.stringify(asRecord(body.settings, "settings")), ts, ts],
    );
    await audit(req, "drama.project.create", id, { title: body.title });
    return ok(reply, { id, createdAt: ts }, 201);
  });

  app.get("/api/drama/projects/:id", { preHandler: requireUser }, async (req, reply) => {
    const row = await ownedProject(req.user!.id, (req.params as { id: string }).id);
    return ok(reply, { id: row.id, title: row.title, description: row.description, status: row.status, sourceType: row.source_type, sourceText: row.source_text, analysis: json(row.analysis, {}), settings: json(row.settings, {}), createdAt: row.created_at, updatedAt: row.updated_at });
  });

  app.patch("/api/drama/projects/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    await ownedProject(req.user!.id, id);
    const sets: string[] = []; const values: unknown[] = [];
    if (body.title !== undefined) { sets.push("title = ?"); values.push(asString(body.title, "title", { max: 120 })); }
    if (body.description !== undefined) { sets.push("description = ?"); values.push(asString(body.description, "description", { max: 2000, optional: true })); }
    if (body.status !== undefined) { sets.push("status = ?"); values.push(asString(body.status, "status", { max: 20 })); }
    if (body.analysis !== undefined) { sets.push("analysis = ?"); values.push(JSON.stringify(asRecord(body.analysis, "analysis")).slice(0, 400000)); }
    if (body.settings !== undefined) { sets.push("settings = ?"); values.push(JSON.stringify(asRecord(body.settings, "settings"))); }
    if (!sets.length) throw new ApiError(400, "no_changes", "没有需要更新的字段");
    sets.push("updated_at = ?"); values.push(now(), req.user!.id, id);
    await execute(`UPDATE drama_projects SET ${sets.join(", ")} WHERE user_id = ? AND id = ?`, values);
    return ok(reply, { id, updatedAt: now() });
  });

  app.delete("/api/drama/projects/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await ownedProject(req.user!.id, id);
    await execute(`UPDATE drama_projects SET deleted_at = ? WHERE user_id = ? AND id = ?`, [now(), req.user!.id, id]);
    await audit(req, "drama.project.delete", id, null);
    return ok(reply, { deleted: id });
  });

  /** 服务端 DOCX/PDF 剧本解析：mammoth + pdf-parse，解析后与纯文本走同一落库逻辑 */
  app.post("/api/drama/projects/:id/import-file", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const userId = req.user!.id;
    await ownedProject(userId, id);
    const part = await req.file();
    if (!part) throw new ApiError(400, "missing_file", "请选择 DOCX 或 PDF 文件");
    const filename = part.filename ?? "";
    const ext = filename.toLowerCase().split(".").pop() ?? "";
    if (!["docx", "pdf"].includes(ext)) throw new ApiError(415, "unsupported_file", "只支持 .docx 与 .pdf");
    const buffer = await part.toBuffer();
    if (!buffer.length || buffer.length > 8 * 1024 * 1024) throw new ApiError(413, "file_too_large", "文件不能超过 8 MB");
    let text = "";
    try {
      if (ext === "docx") {
        const mammoth = (await import("mammoth")).default;
        text = (await mammoth.extractRawText({ buffer })).value;
      } else {
        // pdf-parse 2.x：PDFParse#getText() 返回 { pages, text, total }
        const { PDFParse } = await import("pdf-parse");
        const parser = new PDFParse({ data: new Uint8Array(buffer) });
        try {
          text = (await parser.getText()).text;
        } finally {
          await parser.destroy();
        }
      }
    } catch (e) {
      throw new ApiError(422, "document_parse_failed", "文档解析失败，请确认文件未损坏", { detail: (e as Error).message.slice(0, 200) });
    }
    if (!text.trim()) throw new ApiError(422, "empty_document", "文档中没有可提取的文本（扫描版 PDF 需先 OCR）");
    await execute(`UPDATE drama_projects SET source_type = ?, source_text = ?, updated_at = ? WHERE user_id = ? AND id = ?`, [ext, text.slice(0, 200000), now(), userId, id]);
    await audit(req, "drama.project.import_file", id, { ext, bytes: buffer.length, chars: text.length });
    return ok(reply, { id, sourceType: ext, chars: text.length, episodes: estimateEpisodes(text) });
  });

  /** 剧本导入：接受纯文本；DOCX/PDF 走 import-file */
  app.post("/api/drama/projects/:id/import", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    await ownedProject(req.user!.id, id);
    const text = asString(body.text, "text", { max: 200000 });
    const sourceType = body.sourceType ? asString(body.sourceType, "sourceType", { max: 20 }) : "text";
    if (/^(docx|pdf)$/i.test(sourceType)) throw new ApiError(415, "use_import_file", "DOCX/PDF 请使用 /api/drama/projects/:id/import-file 上传");
    await execute(`UPDATE drama_projects SET source_type = ?, source_text = ?, updated_at = ? WHERE user_id = ? AND id = ?`, [sourceType, text, now(), req.user!.id, id]);
    return ok(reply, { id, chars: text.length, episodes: estimateEpisodes(text) });
  });

  /* ------------------------------ 剧集 ------------------------------ */

  app.get("/api/drama/projects/:id/episodes", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    await ownedProject(req.user!.id, id);
    const rows = await queryAll<Owned>(`SELECT * FROM drama_episodes WHERE user_id = ? AND project_id = ? ORDER BY number`, [req.user!.id, id]);
    return ok(reply, { items: rows.map(episodeShape) });
  });

  app.post("/api/drama/projects/:id/episodes", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const userId = req.user!.id;
    await ownedProject(userId, id);
    const last = await queryOne<{ n: number }>(`SELECT MAX(number) AS n FROM drama_episodes WHERE project_id = ?`, [id]);
    const number = typeof body.number === "number" && Number.isInteger(body.number) ? body.number : Number(last?.n ?? 0) + 1;
    const epId = randomUUID(); const ts = now();
    try {
      await execute(`INSERT INTO drama_episodes (id, user_id, project_id, number, title, synopsis, script, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', 1, ?, ?)`,
        [epId, userId, id, number, body.title ? asString(body.title, "title", { max: 120 }) : `第 ${number} 集`, body.synopsis ? asString(body.synopsis, "synopsis", { max: 2000 }) : "", body.script ? asString(body.script, "script", { max: 200000 }) : "", ts, ts]);
    } catch (err) {
      if (String((err as Error).message).includes("UNIQUE")) throw new ApiError(409, "episode_number_exists", `第 ${number} 集已存在`);
      throw err;
    }
    return ok(reply, episodeShape(await owned("drama_episodes", userId, epId, "剧集")), 201);
  });

  app.patch("/api/drama/episodes/:epId", { preHandler: requireUser }, async (req, reply) => {
    const { epId } = req.params as { epId: string };
    const body = asObject(req.body);
    const row = await owned("drama_episodes", req.user!.id, epId, "剧集");
    const sets: string[] = []; const values: unknown[] = [];
    for (const [field, column] of [["title", "title"], ["synopsis", "synopsis"], ["script", "script"], ["status", "status"]] as const) {
      if (body[field] !== undefined) { sets.push(`${column} = ?`); values.push(asString(body[field], field, { max: field === "script" ? 200000 : 2000 })); }
    }
    if (!sets.length) throw new ApiError(400, "no_changes", "没有需要更新的字段");
    sets.push("version = version + 1", "updated_at = ?"); values.push(now(), req.user!.id, epId);
    await execute(`UPDATE drama_episodes SET ${sets.join(", ")} WHERE user_id = ? AND id = ?`, values);
    return ok(reply, episodeShape(await owned("drama_episodes", req.user!.id, epId, "剧集")));
  });

  app.delete("/api/drama/episodes/:epId", { preHandler: requireUser }, async (req, reply) => {
    const { epId } = req.params as { epId: string };
    await owned("drama_episodes", req.user!.id, epId, "剧集");
    await transaction(async (tx) => {
      await tx.execute(`DELETE FROM drama_shot_versions WHERE user_id = ? AND shot_id IN (SELECT id FROM drama_shots WHERE episode_id = ? AND user_id = ?)`, [req.user!.id, epId, req.user!.id]);
      await tx.execute(`DELETE FROM drama_shots WHERE user_id = ? AND episode_id = ?`, [req.user!.id, epId]);
      await tx.execute(`DELETE FROM drama_episodes WHERE user_id = ? AND id = ?`, [req.user!.id, epId]);
    });
    return ok(reply, { deleted: epId });
  });

  /* ------------------------------ 角色 / 场景 / 道具 / 服装 ------------------------------ */

  app.get("/api/drama/projects/:id/assets", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const kind = String((req.query as Record<string, unknown>).kind ?? "");
    await ownedProject(req.user!.id, id);
    const rows = kind && DRAMA_ASSET_KINDS.has(kind)
      ? await queryAll<Owned>(`SELECT * FROM drama_assets WHERE user_id = ? AND project_id = ? AND kind = ? ORDER BY created_at`, [req.user!.id, id, kind])
      : await queryAll<Owned>(`SELECT * FROM drama_assets WHERE user_id = ? AND project_id = ? ORDER BY created_at`, [req.user!.id, id]);
    return ok(reply, { items: rows.map(dramaAssetShape) });
  });

  app.post("/api/drama/projects/:id/assets", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const userId = req.user!.id;
    await ownedProject(userId, id);
    const kind = asString(body.kind, "kind", { max: 20 });
    if (!DRAMA_ASSET_KINDS.has(kind)) throw new ApiError(400, "invalid_kind", `kind 只能是 ${[...DRAMA_ASSET_KINDS].join(" / ")}`);
    const assetId = await bindableAsset(userId, body.assetId);
    const newId = randomUUID(); const ts = now();
    await execute(`INSERT INTO drama_assets (id, user_id, project_id, episode_id, kind, name, description, asset_id, traits, confirmed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [newId, userId, id, body.episodeId ? asString(body.episodeId, "episodeId", { max: 64 }) : null, kind, asString(body.name, "name", { max: 120 }),
       body.description ? asString(body.description, "description", { max: 2000 }) : "", assetId, JSON.stringify(asRecord(body.traits, "traits")), ts, ts]);
    if (assetId) await execute(`INSERT OR IGNORE INTO asset_refs (user_id, asset_id, ref_type, ref_id, task_id, created_at) VALUES (?, ?, 'drama_project', ?, NULL, ?)`, [userId, assetId, id, ts]);
    return ok(reply, dramaAssetShape(await owned("drama_assets", userId, newId, "资产")), 201);
  });

  app.patch("/api/drama/assets/:assetRowId", { preHandler: requireUser }, async (req, reply) => {
    const { assetRowId } = req.params as { assetRowId: string };
    const body = asObject(req.body);
    const userId = req.user!.id;
    const row = await owned("drama_assets", userId, assetRowId, "资产");
    const sets: string[] = []; const values: unknown[] = [];
    if (body.name !== undefined) { sets.push("name = ?"); values.push(asString(body.name, "name", { max: 120 })); }
    if (body.description !== undefined) { sets.push("description = ?"); values.push(asString(body.description, "description", { max: 2000, optional: true })); }
    if (body.traits !== undefined) { sets.push("traits = ?"); values.push(JSON.stringify(asRecord(body.traits, "traits"))); }
    if (body.confirmed !== undefined) { sets.push("confirmed = ?"); values.push(body.confirmed ? 1 : 0); }
    if (body.assetId !== undefined) {
      const assetId = await bindableAsset(userId, body.assetId);
      sets.push("asset_id = ?"); values.push(assetId);
      if (assetId) await execute(`INSERT OR IGNORE INTO asset_refs (user_id, asset_id, ref_type, ref_id, task_id, created_at) VALUES (?, ?, 'drama_project', ?, NULL, ?)`, [userId, assetId, row.project_id, now()]);
    }
    if (!sets.length) throw new ApiError(400, "no_changes", "没有需要更新的字段");
    sets.push("updated_at = ?"); values.push(now(), userId, assetRowId);
    await execute(`UPDATE drama_assets SET ${sets.join(", ")} WHERE user_id = ? AND id = ?`, values);
    return ok(reply, dramaAssetShape(await owned("drama_assets", userId, assetRowId, "资产")));
  });

  app.delete("/api/drama/assets/:assetRowId", { preHandler: requireUser }, async (req, reply) => {
    const { assetRowId } = req.params as { assetRowId: string };
    await owned("drama_assets", req.user!.id, assetRowId, "资产");
    await execute(`DELETE FROM drama_assets WHERE user_id = ? AND id = ?`, [req.user!.id, assetRowId]);
    return ok(reply, { deleted: assetRowId });
  });

  /* ------------------------------ 分镜（带版本） ------------------------------ */

  app.get("/api/drama/episodes/:epId/shots", { preHandler: requireUser }, async (req, reply) => {
    const { epId } = req.params as { epId: string };
    await owned("drama_episodes", req.user!.id, epId, "剧集");
    const rows = await queryAll<Owned>(`SELECT * FROM drama_shots WHERE user_id = ? AND episode_id = ? ORDER BY number`, [req.user!.id, epId]);
    return ok(reply, { items: rows.map(shotShape) });
  });

  /**
   * 批量写入分镜。每条可带 expectedVersion：与服务端不一致则整批 409，避免两个标签页互相覆盖。
   * 写入前把旧版本快照到 drama_shot_versions。
   */
  app.put("/api/drama/episodes/:epId/shots", { preHandler: requireUser }, async (req, reply) => {
    const { epId } = req.params as { epId: string };
    const body = asObject(req.body);
    const userId = req.user!.id;
    const episode = await owned("drama_episodes", userId, epId, "剧集");
    if (!Array.isArray(body.shots) || body.shots.length === 0) throw new ApiError(400, "invalid_param", "shots 必须是非空数组");
    if (body.shots.length > 500) throw new ApiError(400, "too_many_shots", "单次最多写入 500 个分镜");
    const shots = body.shots as unknown[];
    const ts = now();
    // 冲突检查必须在事务之前：任何一条版本不一致就整批不写
    const conflicts: string[] = [];
    for (const [index, raw] of shots.entries()) {
      const shot = asRecord(raw, `shots[${index}]`);
      if (typeof shot.id !== "string" || !shot.id || shot.expectedVersion === undefined) continue;
      const existing = await queryOne<Owned>(`SELECT version FROM drama_shots WHERE user_id = ? AND id = ?`, [userId, shot.id.slice(0, 64)]);
      if (existing && Number(shot.expectedVersion) !== Number(existing.version)) conflicts.push(shot.id.slice(0, 64));
    }
    if (conflicts.length) throw new ApiError(409, "shot_version_conflict", "分镜已被其他地方修改，请刷新后重试", { shotIds: conflicts });
    const saved = await transaction(async (tx) => {
      const ids: string[] = [];
      for (const [index, raw] of shots.entries()) {
        const shot = asRecord(raw, `shots[${index}]`);
        const shotId = typeof shot.id === "string" && shot.id ? shot.id.slice(0, 64) : randomUUID();
        const number = typeof shot.number === "number" ? shot.number : index + 1;
        const data = JSON.stringify(asRecord(shot.data, "data")).slice(0, 100000);
        const existing = await tx.queryOne<Owned>(`SELECT * FROM drama_shots WHERE user_id = ? AND id = ?`, [userId, shotId]);
        if (existing) {
          if (existing.episode_id !== epId) throw new ApiError(403, "shot_episode_mismatch", "分镜不属于该剧集");
          await tx.execute(`INSERT OR IGNORE INTO drama_shot_versions (user_id, shot_id, version, data, note, created_at) VALUES (?, ?, ?, ?, 'auto', ?)`, [userId, shotId, existing.version, existing.data, ts]);
          await tx.execute(`UPDATE drama_shots SET number = ?, status = ?, data = ?, version = version + 1, updated_at = ? WHERE user_id = ? AND id = ?`,
            [number, shot.status ? asString(shot.status, "status", { max: 20 }) : existing.status, data, ts, userId, shotId]);
        } else {
          await tx.execute(`INSERT INTO drama_shots (id, user_id, project_id, episode_id, number, status, version, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
            [shotId, userId, episode.project_id, epId, number, shot.status ? asString(shot.status, "status", { max: 20 }) : "draft", data, ts, ts]);
        }
        ids.push(shotId);
      }
      return ids;
    });
    await execute(`UPDATE drama_episodes SET updated_at = ? WHERE user_id = ? AND id = ?`, [ts, userId, epId]);
    return ok(reply, { saved });
  });

  app.get("/api/drama/shots/:shotId/versions", { preHandler: requireUser }, async (req, reply) => {
    const { shotId } = req.params as { shotId: string };
    await owned("drama_shots", req.user!.id, shotId, "分镜");
    const rows = await queryAll<{ version: number; data: string; note: string | null; created_at: number }>(`SELECT version, data, note, created_at FROM drama_shot_versions WHERE user_id = ? AND shot_id = ? ORDER BY version DESC`, [req.user!.id, shotId]);
    return ok(reply, { items: rows.map((r) => ({ version: Number(r.version), data: json(r.data, {}), note: r.note, createdAt: r.created_at })) });
  });

  app.post("/api/drama/shots/:shotId/restore", { preHandler: requireUser }, async (req, reply) => {
    const { shotId } = req.params as { shotId: string };
    const body = asObject(req.body);
    const userId = req.user!.id;
    const shot = await owned("drama_shots", userId, shotId, "分镜");
    const target = Number(body.version);
    if (!Number.isInteger(target)) throw new ApiError(400, "invalid_param", "version 必须是整数");
    const snap = await queryOne<{ data: string }>(`SELECT data FROM drama_shot_versions WHERE user_id = ? AND shot_id = ? AND version = ?`, [userId, shotId, target]);
    if (!snap) throw new ApiError(404, "version_not_found", "该分镜版本不存在");
    const ts = now();
    await transaction(async (tx) => {
      await tx.execute(`INSERT OR IGNORE INTO drama_shot_versions (user_id, shot_id, version, data, note, created_at) VALUES (?, ?, ?, ?, 'before-restore', ?)`, [userId, shotId, shot.version, shot.data, ts]);
      await tx.execute(`UPDATE drama_shots SET data = ?, version = version + 1, updated_at = ? WHERE user_id = ? AND id = ?`, [snap.data, ts, userId, shotId]);
    });
    return ok(reply, shotShape(await owned("drama_shots", userId, shotId, "分镜")));
  });

  /* ------------------------------ 批量生成（统一任务入口） ------------------------------ */

  /** 为分镜批量提交视频任务：逐条走 submitMediaTask；单条失败不影响其余，并落生成记录 */
  app.post("/api/drama/episodes/:epId/shots/generate", { preHandler: requireUser }, async (req, reply) => {
    const { epId } = req.params as { epId: string };
    const body = asObject(req.body);
    const userId = req.user!.id;
    const episode = await owned("drama_episodes", userId, epId, "剧集");
    const modelId = asString(body.model, "model", { max: 120 });
    const shotIds = Array.isArray(body.shotIds) ? body.shotIds.map((v) => String(v)).slice(0, 50) : [];
    if (!shotIds.length) throw new ApiError(400, "invalid_param", "shotIds 不能为空");
    const promptField = body.promptField ? asString(body.promptField, "promptField", { max: 40 }) : "videoPrompt";
    const baseParams = asRecord(body.params, "params");
    const results: Array<{ shotId: string; taskId?: string; recordId?: string; error?: string; code?: string }> = [];
    for (const shotId of shotIds) {
      const recordId = randomUUID();
      const shot = await queryOne<Owned>(`SELECT * FROM drama_shots WHERE user_id = ? AND id = ? AND episode_id = ?`, [userId, shotId, epId]);
      if (!shot) { results.push({ shotId, error: "分镜不存在", code: "shot_not_found" }); continue; }
      const data = json<Record<string, unknown>>(shot.data, {});
      const prompt = String(data[promptField] ?? "").trim();
      if (!prompt) {
        // 提交前的失败也落记录，任务中心才能解释「为什么这个分镜没有任务」
        await execute(`INSERT INTO drama_generation_records (id, user_id, project_id, episode_id, shot_id, kind, task_id, status, created_at) VALUES (?, ?, ?, ?, ?, 'video', NULL, 'failed', ?)`, [recordId, userId, String(episode.project_id), epId, shotId, now()]);
        results.push({ shotId, recordId, error: `分镜缺少 ${promptField}`, code: "prompt_missing" });
        continue;
      }
      try {
        const result = await submitMediaTask({
          userId, role: req.user!.role, requestId: req.id, modelId,
          modelInput: { ...baseParams, prompt },
          projectId: String(episode.project_id), nodeId: `drama:${shotId}`,
          idempotencyKey: `drama-${recordId}`,
          log: req.log,
        });
        const taskId = result.kind === "replay" ? result.record.task_id : result.taskId;
        await execute(`INSERT INTO drama_generation_records (id, user_id, project_id, episode_id, shot_id, kind, task_id, status, created_at) VALUES (?, ?, ?, ?, ?, 'video', ?, 'submitted', ?)`,
          [recordId, userId, episode.project_id, epId, shotId, taskId, now()]);
        results.push({ shotId, taskId: taskId ?? undefined, recordId });
      } catch (err) {
        const code = err instanceof ApiError ? err.code : "submit_failed";
        const message = err instanceof ApiError ? err.message : "提交失败";
        await execute(`INSERT INTO drama_generation_records (id, user_id, project_id, episode_id, shot_id, kind, task_id, status, created_at) VALUES (?, ?, ?, ?, ?, 'video', NULL, 'failed', ?)`,
          [recordId, userId, episode.project_id, epId, shotId, now()]);
        results.push({ shotId, recordId, error: message, code });
        // 余额不足 / 会员限制：后续分镜必然同样失败，直接停止，避免无意义循环
        if (code === "insufficient_balance" || code === "insufficient_quota" || code === "membership_required" || code === "entitlement_exhausted") break;
      }
    }
    await execute(`UPDATE drama_shots SET status = 'generating', updated_at = ? WHERE user_id = ? AND id IN (${results.filter((r) => r.taskId).map(() => "?").join(",") || "NULL"})`, [now(), userId, ...results.filter((r) => r.taskId).map((r) => r.shotId)]);
    await audit(req, "drama.shots.generate", epId, { model: modelId, requested: shotIds.length, submitted: results.filter((r) => r.taskId).length });
    return ok(reply, { items: results }, 202);
  });

  app.get("/api/drama/projects/:id/generations", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { limit, offset, page } = pageOf(req.query as Record<string, unknown>, 30, 100);
    await ownedProject(req.user!.id, id);
    const rows = await queryAll<Owned>(`SELECT g.*, t.status AS task_status, t.asset_id AS task_asset_id FROM drama_generation_records g LEFT JOIN tasks t ON t.id = g.task_id WHERE g.user_id = ? AND g.project_id = ? ORDER BY g.created_at DESC LIMIT ? OFFSET ?`, [req.user!.id, id, limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM drama_generation_records WHERE user_id = ? AND project_id = ?`, [req.user!.id, id]);
    return ok(reply, { items: rows.map((r) => ({ id: r.id, episodeId: r.episode_id, shotId: r.shot_id, kind: r.kind, taskId: r.task_id, status: r.task_status ?? r.status, assetId: r.asset_id ?? r.task_asset_id ?? null, createdAt: r.created_at })), total: Number(total?.n ?? 0), page, limit });
  });
}

/* ------------------------------ 纯函数 ------------------------------ */

function episodeShape(r: Owned) {
  return { id: r.id, projectId: r.project_id, number: Number(r.number), title: r.title, synopsis: r.synopsis, script: r.script, status: r.status, version: Number(r.version), createdAt: r.created_at, updatedAt: r.updated_at };
}

function dramaAssetShape(r: Owned) {
  return { id: r.id, projectId: r.project_id, episodeId: r.episode_id, kind: r.kind, name: r.name, description: r.description, assetId: r.asset_id, traits: json(r.traits, {}), confirmed: Number(r.confirmed) === 1, createdAt: r.created_at, updatedAt: r.updated_at };
}

function shotShape(r: Owned) {
  return { id: r.id, projectId: r.project_id, episodeId: r.episode_id, number: Number(r.number), status: r.status, version: Number(r.version), data: json(r.data, {}), createdAt: r.created_at, updatedAt: r.updated_at };
}

/** 绑定的必须是当前用户在全局资产中心里拥有的资产；传空字符串表示解除绑定 */
async function bindableAsset(userId: number, raw: unknown): Promise<string | null> {
  if (raw === undefined || raw === null || raw === "") return null;
  const assetId = asString(raw, "assetId", { max: 64 });
  if (!(await queryOne(`SELECT id FROM assets WHERE user_id = ? AND id = ?`, [userId, assetId]))) throw new ApiError(404, "asset_not_found", "要绑定的资产不存在");
  return assetId;
}

/** 粗略估算集数：按「第 N 集」标题行计数；没有标题行时按每 3000 字一集兜底 */
export function estimateEpisodes(text: string): number {
  const headings = text.match(/^[ \t]*第[0-9零一二三四五六七八九十百千两]+集/gm);
  if (headings && headings.length > 0) return headings.length;
  return Math.max(1, Math.ceil(text.length / 3000));
}
