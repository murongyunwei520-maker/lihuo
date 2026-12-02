import type { FastifyInstance } from "fastify";

import { now, parseJson } from "../db.ts";
import { execute, queryAll, queryOne } from "../dal/index.ts";
import { ApiError, asObject, asString, ok, pageOf, requireUser } from "../http/context.ts";

interface AssetRow {
  user_id: number;
  id: string;
  kind: string;
  title: string;
  cover_media_key: string | null;
  tags: string;
  source: string | null;
  note: string | null;
  metadata: string;
  created_at: number;
  updated_at: number;
}

function shape(row: AssetRow) {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    coverMediaKey: row.cover_media_key,
    tags: parseJson<string[]>(row.tags, []),
    source: row.source,
    note: row.note,
    metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const KINDS = new Set(["text", "image", "video"]);

function normalizeTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ApiError(400, "invalid_tags", "tags 必须是字符串数组");
  return value.filter((t): t is string => typeof t === "string").slice(0, 20);
}

export default async function assetRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/assets", { preHandler: requireUser }, async (req, reply) => {
    const { limit, offset, page } = pageOf(req.query as Record<string, unknown>, 30, 100);
    const kind = String((req.query as Record<string, unknown>).kind ?? "");
    const userId = req.user!.id;
    const where = kind && KINDS.has(kind) ? "user_id = ? AND kind = ?" : "user_id = ?";
    const params = kind && KINDS.has(kind) ? [userId, kind] : [userId];

    const rows = await queryAll<AssetRow>(
      `SELECT * FROM assets WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM assets WHERE ${where}`, params);
    return ok(reply, { items: rows.map(shape), total: Number(total?.n ?? 0), page, limit });
  });

  app.post("/api/assets", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const userId = req.user!.id;
    const kind = asString(body.kind, "kind", { max: 10 });
    if (!KINDS.has(kind)) throw new ApiError(400, "invalid_kind", "kind 只能是 text / image / video");

    const id = asString(body.id, "素材 id", { max: 64, optional: true }) || `a_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    if (await queryOne(`SELECT id FROM assets WHERE user_id = ? AND id = ?`, [userId, id])) {
      throw new ApiError(409, "asset_exists", "素材已存在");
    }

    const ts = now();
    await execute(
      `INSERT INTO assets (user_id, id, kind, title, cover_media_key, tags, source, note, metadata, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        id,
        kind,
        asString(body.title, "标题", { max: 120, optional: true }) || "未命名素材",
        body.coverMediaKey ? asString(body.coverMediaKey, "coverMediaKey", { max: 120 }) : null,
        JSON.stringify(normalizeTags(body.tags)),
        body.source ? asString(body.source, "来源", { max: 200 }) : null,
        body.note ? asString(body.note, "备注", { max: 2000 }) : null,
        JSON.stringify(body.metadata && typeof body.metadata === "object" ? body.metadata : {}),
        ts,
        ts,
      ],
    );

    const row = (await queryOne<AssetRow>(`SELECT * FROM assets WHERE user_id = ? AND id = ?`, [userId, id]))!;
    return ok(reply, shape(row), 201);
  });

  app.get("/api/assets/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await queryOne<AssetRow>(`SELECT * FROM assets WHERE user_id = ? AND id = ?`, [req.user!.id, id]);
    if (!row) throw new ApiError(404, "asset_not_found", "素材不存在");
    return ok(reply, shape(row));
  });

  app.patch("/api/assets/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const userId = req.user!.id;
    if (!(await queryOne(`SELECT id FROM assets WHERE user_id = ? AND id = ?`, [userId, id]))) {
      throw new ApiError(404, "asset_not_found", "素材不存在");
    }

    const sets: string[] = [];
    const values: unknown[] = [];
    if (body.title !== undefined) {
      sets.push("title = ?");
      values.push(asString(body.title, "标题", { max: 120, optional: true }) || "未命名素材");
    }
    if (body.coverMediaKey !== undefined) {
      sets.push("cover_media_key = ?");
      values.push(body.coverMediaKey ? asString(body.coverMediaKey, "coverMediaKey", { max: 120 }) : null);
    }
    if (body.tags !== undefined) {
      sets.push("tags = ?");
      values.push(JSON.stringify(normalizeTags(body.tags)));
    }
    if (body.note !== undefined) {
      sets.push("note = ?");
      values.push(body.note ? asString(body.note, "备注", { max: 2000 }) : null);
    }
    if (body.metadata !== undefined) {
      sets.push("metadata = ?");
      values.push(JSON.stringify(typeof body.metadata === "object" && body.metadata ? body.metadata : {}));
    }
    if (sets.length === 0) throw new ApiError(400, "no_changes", "没有需要更新的字段");

    sets.push("updated_at = ?");
    values.push(now(), userId, id);
    await execute(`UPDATE assets SET ${sets.join(", ")} WHERE user_id = ? AND id = ?`, values);

    const row = (await queryOne<AssetRow>(`SELECT * FROM assets WHERE user_id = ? AND id = ?`, [userId, id]))!;
    return ok(reply, shape(row));
  });

  app.delete("/api/assets/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const r = await execute(`DELETE FROM assets WHERE user_id = ? AND id = ?`, [req.user!.id, id]);
    if (r.affectedRows === 0) throw new ApiError(404, "asset_not_found", "素材不存在");
    return ok(reply, { deleted: id });
  });
}
