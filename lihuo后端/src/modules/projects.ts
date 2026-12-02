import type { FastifyInstance } from "fastify";

import { now, parseJson } from "../db.ts";
import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { ApiError, asInt, asObject, asString, ok, pageOf, requireUser } from "../http/context.ts";
import { env } from "../env.ts";
import { recordVersion } from "./versions.ts";

/**
 * 项目 = 整包画布快照。
 * 保存语义：客户端带 revision，不匹配返回 409 并回传服务端当前 revision，
 * 由前端决定「覆盖 / 另存 / 放弃」。不做 CRDT，也不做字段级合并。
 */

interface ProjectRow {
  user_id: number;
  id: string;
  title: string;
  revision: number;
  schema_version: number;
  payload: string;
  node_count: number;
  connection_count: number;
  cover_media_key: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

function summarize(row: Omit<ProjectRow, "payload">) {
  return {
    id: row.id,
    title: row.title,
    revision: row.revision,
    schemaVersion: row.schema_version,
    nodeCount: row.node_count,
    connectionCount: row.connection_count,
    coverMediaKey: row.cover_media_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizePayload(payload: unknown): { json: string; nodeCount: number; connectionCount: number } {
  if (payload === undefined || payload === null) return { json: "{}", nodeCount: 0, connectionCount: 0 };
  if (typeof payload !== "object") throw new ApiError(400, "invalid_payload", "payload 必须是对象");

  const json = JSON.stringify(payload);
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > env.limits.maxProjectBytes) {
    throw new ApiError(413, "payload_too_large", `项目快照超过上限（${Math.round(env.limits.maxProjectBytes / 1024 / 1024)}MB）`);
  }

  // 内联 base64 会让 payload 迅速膨胀到 MB 级，且无法做对象存储生命周期管理
  if (bytes > 256 * 1024 && json.includes("data:image/")) {
    throw new ApiError(400, "payload_inline_media", "画布中仍有内联图片（data:image），请先上传到媒体库并改为引用 mediaKey");
  }

  const nodes = (payload as { nodes?: unknown }).nodes;
  const connections = (payload as { connections?: unknown }).connections;
  return {
    json,
    nodeCount: Array.isArray(nodes) ? nodes.length : 0,
    connectionCount: Array.isArray(connections) ? connections.length : 0,
  };
}

export default async function projectRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects", { preHandler: requireUser }, async (req, reply) => {
    const { limit, offset, page } = pageOf(req.query as Record<string, unknown>, 30, 100);
    const includeDeleted = String((req.query as Record<string, unknown>).includeDeleted ?? "") === "true";
    const userId = req.user!.id;

    const where = includeDeleted ? "user_id = ?" : "user_id = ? AND deleted_at IS NULL";
    const rows = await queryAll<Omit<ProjectRow, "payload">>(
      `SELECT user_id, id, title, revision, schema_version, node_count, connection_count, cover_media_key, created_at, updated_at, deleted_at
       FROM projects WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
      [userId, limit, offset],
    );
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM projects WHERE ${where}`, [userId]);

    return ok(reply, {
      items: rows.map((row) => ({ ...summarize(row), deletedAt: row.deleted_at })),
      total: Number(total?.n ?? 0),
      page,
      limit,
    });
  });

  app.post("/api/projects", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const userId = req.user!.id;
    const id = asString(body.id, "项目 id", { max: 64, optional: true }) || `p_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const title = asString(body.title, "标题", { max: 120, optional: true }) || "未命名画布";
    const schemaVersion = body.schemaVersion === undefined ? 1 : asInt(body.schemaVersion, "schemaVersion", { min: 1 });
    const { json, nodeCount, connectionCount } = normalizePayload(body.payload);

    const exists = await queryOne<{ revision: number }>(`SELECT revision FROM projects WHERE user_id = ? AND id = ?`, [userId, id]);
    if (exists) throw new ApiError(409, "project_exists", "项目已存在");

    const ts = now();
    await execute(
      `INSERT INTO projects (user_id, id, title, revision, schema_version, payload, node_count, connection_count, cover_media_key, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        id,
        title,
        schemaVersion,
        json,
        nodeCount,
        connectionCount,
        body.coverMediaKey ? asString(body.coverMediaKey, "coverMediaKey", { max: 120 }) : null,
        ts,
        ts,
      ],
    );

    await recordVersion(userId, id, { revision: 1, title, payload: json, nodeCount, connectionCount }, { force: true, label: "初始版本" });

    return ok(reply, { id, revision: 1, schemaVersion, nodeCount, connectionCount, createdAt: ts, updatedAt: ts }, 201);
  });

  app.get("/api/projects/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await queryOne<ProjectRow>(`SELECT * FROM projects WHERE user_id = ? AND id = ?`, [req.user!.id, id]);
    if (!row || row.deleted_at) throw new ApiError(404, "project_not_found", "项目不存在");

    return ok(reply, {
      ...summarize(row),
      deletedAt: null,
      payload: parseJson<Record<string, unknown>>(row.payload, {}),
    });
  });

  app.put("/api/projects/:id", {
    preHandler: requireUser,
    bodyLimit: env.limits.maxProjectBytes,
    handler: async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = asObject(req.body);
      const userId = req.user!.id;
      const revision = asInt(body.revision, "revision", { min: 1 });

      const current = await queryOne<{ revision: number; deleted_at: number | null }>(
        `SELECT revision, deleted_at FROM projects WHERE user_id = ? AND id = ?`,
        [userId, id],
      );
      if (!current || current.deleted_at) throw new ApiError(404, "project_not_found", "项目不存在");
      if (current.revision !== revision) {
        throw new ApiError(409, "revision_conflict", "项目已在其他地方被修改", { currentRevision: current.revision });
      }

      const sets: string[] = [];
      const values: unknown[] = [];

      if (body.title !== undefined) {
        sets.push("title = ?");
        values.push(asString(body.title, "标题", { max: 120, optional: true }) || "未命名画布");
      }
      if (body.schemaVersion !== undefined) {
        sets.push("schema_version = ?");
        values.push(asInt(body.schemaVersion, "schemaVersion", { min: 1 }));
      }
      if (body.coverMediaKey !== undefined) {
        const key = asString(body.coverMediaKey, "coverMediaKey", { max: 120, optional: true });
        sets.push("cover_media_key = ?");
        values.push(key || null);
      }
      if (body.payload !== undefined) {
        const { json, nodeCount, connectionCount } = normalizePayload(body.payload);
        sets.push("payload = ?", "node_count = ?", "connection_count = ?");
        values.push(json, nodeCount, connectionCount);
      }

      sets.push("revision = revision + 1", "updated_at = ?");
      values.push(now(), userId, id);

      const r = await execute(`UPDATE projects SET ${sets.join(", ")} WHERE user_id = ? AND id = ?`, values);
      if (r.affectedRows === 0) throw new ApiError(404, "project_not_found", "项目不存在");

      const fresh = await queryOne<{ revision: number; updated_at: number; title: string; payload: string; node_count: number; connection_count: number }>(
        `SELECT revision, updated_at, title, payload, node_count, connection_count FROM projects WHERE user_id = ? AND id = ?`,
        [userId, id],
      );
      if (fresh) {
        await recordVersion(userId, id, {
          revision: fresh.revision,
          title: fresh.title,
          payload: fresh.payload,
          nodeCount: fresh.node_count,
          connectionCount: fresh.connection_count,
        });
      }
      return ok(reply, { id, revision: fresh?.revision ?? revision + 1, updatedAt: fresh?.updated_at ?? now() });
    },
  });

  app.delete("/api/projects/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const r = await execute(
      `UPDATE projects SET deleted_at = ?, updated_at = ? WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
      [now(), now(), req.user!.id, id],
    );
    if (r.affectedRows === 0) throw new ApiError(404, "project_not_found", "项目不存在");
    return ok(reply, { deleted: id });
  });

  /** 本地数据迁移：可重复执行，已存在的 id 默认跳过 */
  app.post("/api/projects/import", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const items = body.projects;
    if (!Array.isArray(items)) throw new ApiError(400, "invalid_body", "projects 必须是数组");
    if (items.length > 200) throw new ApiError(400, "too_many_items", "单次最多导入 200 个项目");

    const userId = req.user!.id;
    const overwrite = body.overwrite === true;
    let imported = 0;
    let skipped = 0;

    await transaction(async (db) => {
      for (const raw of items) {
        const item = asObject(raw);
        const id = asString(item.id, "项目 id", { max: 64 });
        const title = asString(item.title, "标题", { max: 120, optional: true }) || "未命名画布";
        const { json, nodeCount, connectionCount } = normalizePayload(item.payload ?? item);

        const exists = await db.queryOne<{ revision: number }>(`SELECT revision FROM projects WHERE user_id = ? AND id = ?`, [userId, id]);
        if (exists && !overwrite) {
          skipped += 1;
          continue;
        }

        const ts = now();
        if (exists) {
          await db.execute(
            `UPDATE projects SET title = ?, payload = ?, node_count = ?, connection_count = ?, revision = revision + 1,
                    updated_at = ?, deleted_at = NULL WHERE user_id = ? AND id = ?`,
            [title, json, nodeCount, connectionCount, ts, userId, id],
          );
        } else {
          await db.execute(
            `INSERT INTO projects (user_id, id, title, revision, schema_version, payload, node_count, connection_count, created_at, updated_at)
             VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, ?)`,
            [userId, id, title, json, nodeCount, connectionCount, ts, ts],
          );
        }
        imported += 1;
      }
    });

    return ok(reply, { imported, skipped });
  });
}
