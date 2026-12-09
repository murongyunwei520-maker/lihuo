import { ownedCover, ownedProjectId } from "../core/asset-ownership.ts";
import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

import { now, parseJson } from "../db.ts";
import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { audit } from "../core/audit.ts";
import { ApiError, asObject, asString, ok, pageOf, requireUser } from "../http/context.ts";

/**
 * 全局资产中心（v1.0 F）
 * ------------------------------------------------------------
 * - 旧 `assets` 表与 `/api/assets` 路由原样保留；本模块只在同一张表上增加
 *   asset_type / project_id / version / permissions 等可空扩展列。
 * - 资产 ID 用 UUID；旧本地（localforage）ID 通过 asset_local_mappings 建立映射，
 *   同一 local_id 只会迁移一次（幂等），并逐条写 asset_migrations 日志。
 * - 修改内容时把上一版快照写入 asset_versions，可按版本回看 / 回退。
 */

export const ASSET_TYPES = new Set([
  "character", "scene", "prop", "costume", "image", "video", "audio", "prompt", "storyboard", "text", "other",
]);

/** asset_type → 旧 kind 的兼容映射，保证旧 `/api/assets?kind=` 仍能查到新资产 */
const KIND_OF_TYPE: Record<string, string> = {
  character: "text", scene: "text", prop: "text", costume: "text", prompt: "text", storyboard: "text", other: "text",
  image: "image", video: "video", audio: "video",
};

interface CenterRow {
  user_id: number;
  id: string;
  kind: string;
  title: string;
  cover_media_key: string | null;
  tags: string;
  source: string | null;
  note: string | null;
  metadata: string;
  asset_type: string | null;
  project_id: string | null;
  version: number;
  permissions: string;
  storage_location: string | null;
  legacy_local_id: string | null;
  created_at: number;
  updated_at: number;
}

function shape(row: CenterRow) {
  return {
    assetId: row.id,
    id: row.id,
    kind: row.kind,
    assetType: row.asset_type ?? (row.kind === "image" ? "image" : row.kind === "video" ? "video" : "text"),
    title: row.title,
    projectId: row.project_id,
    coverMediaKey: row.cover_media_key,
    storageLocation: row.storage_location,
    tags: parseJson<string[]>(row.tags, []),
    source: row.source,
    note: row.note,
    metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
    version: Number(row.version ?? 1),
    permissions: parseJson<Record<string, unknown>>(row.permissions, {}),
    legacyLocalId: row.legacy_local_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function contentHash(row: Pick<CenterRow, "title" | "cover_media_key" | "metadata" | "tags" | "note">): string {
  return createHash("sha256").update(JSON.stringify([row.title, row.cover_media_key, row.metadata, row.tags, row.note])).digest("hex").slice(0, 32);
}

function jsonField(value: unknown, field: string, fallback: unknown): unknown {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "object" || Array.isArray(value)) throw new ApiError(400, "invalid_param", `${field} 必须是对象`);
  return value;
}

async function ownedAsset(userId: number, id: string): Promise<CenterRow> {
  const row = await queryOne<CenterRow>(`SELECT * FROM assets WHERE user_id = ? AND id = ?`, [userId, id]);
  if (!row) throw new ApiError(404, "asset_not_found", "资产不存在");
  return row;
}

export default async function assetCenterRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/asset-center", { preHandler: requireUser }, async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const { limit, offset, page } = pageOf(q, 30, 100);
    const clauses = ["user_id = ?"];
    const params: unknown[] = [req.user!.id];
    if (q.assetType && ASSET_TYPES.has(String(q.assetType))) { clauses.push("asset_type = ?"); params.push(String(q.assetType)); }
    if (q.projectId) { clauses.push("project_id = ?"); params.push(String(q.projectId).slice(0, 64)); }
    if (q.keyword) {
      clauses.push("(title LIKE ? OR note LIKE ?)");
      const kw = `%${String(q.keyword).replace(/[\\%_]/g, (m) => `\\${m}`).slice(0, 60)}%`;
      params.push(kw, kw);
    }
    const where = clauses.join(" AND ");
    const rows = await queryAll<CenterRow>(`SELECT * FROM assets WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`, [...params, limit, offset]);
    const total = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM assets WHERE ${where}`, params);
    return ok(reply, { items: rows.map(shape), total: Number(total?.n ?? 0), page, limit });
  });

  app.post("/api/asset-center", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const userId = req.user!.id;
    const assetType = asString(body.assetType, "assetType", { max: 20 });
    if (!ASSET_TYPES.has(assetType)) throw new ApiError(400, "invalid_asset_type", `assetType 只能是 ${[...ASSET_TYPES].join(" / ")}`);
    const id = typeof body.assetId === "string" && body.assetId ? body.assetId.slice(0, 64) : randomUUID();
    if (await queryOne(`SELECT id FROM assets WHERE user_id = ? AND id = ?`, [userId, id])) throw new ApiError(409, "asset_exists", "资产已存在");
    const ts = now();
    const projectId = await ownedProjectId(userId, body.projectId);
    const cover = await ownedCover(userId, body.coverMediaKey);
    const metadata = JSON.stringify(jsonField(body.metadata, "metadata", {}));
    await execute(
      `INSERT INTO assets (user_id, id, kind, title, cover_media_key, tags, source, note, metadata, asset_type, project_id, version, permissions, storage_location, legacy_local_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      [userId, id, KIND_OF_TYPE[assetType] ?? "text", asString(body.title, "title", { max: 120, optional: true }) || "未命名资产",
       cover,
       JSON.stringify(Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === "string").slice(0, 20) : []),
       body.source ? asString(body.source, "source", { max: 200 }) : null,
       body.note ? asString(body.note, "note", { max: 2000 }) : null, metadata, assetType, projectId,
       JSON.stringify(jsonField(body.permissions, "permissions", {})),
       body.storageLocation ? asString(body.storageLocation, "storageLocation", { max: 512 }) : cover,
       body.legacyLocalId ? asString(body.legacyLocalId, "legacyLocalId", { max: 128 }) : null, ts, ts],
    );
    return ok(reply, shape(await ownedAsset(userId, id)), 201);
  });

  app.get("/api/asset-center/:id", { preHandler: requireUser }, async (req, reply) => ok(reply, shape(await ownedAsset(req.user!.id, (req.params as { id: string }).id))));

  /** 修改：内容变化时 version+1，并把修改前快照写入 asset_versions */
  app.patch("/api/asset-center/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const userId = req.user!.id;
    const before = await ownedAsset(userId, id);
    const next = {
      title: body.title !== undefined ? (asString(body.title, "title", { max: 120, optional: true }) || "未命名资产") : before.title,
      cover_media_key: body.coverMediaKey !== undefined ? await ownedCover(userId, body.coverMediaKey) : before.cover_media_key,
      metadata: body.metadata !== undefined ? JSON.stringify(jsonField(body.metadata, "metadata", {})) : before.metadata,
      tags: body.tags !== undefined ? JSON.stringify(Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === "string").slice(0, 20) : []) : before.tags,
      note: body.note !== undefined ? (body.note ? asString(body.note, "note", { max: 2000 }) : null) : before.note,
    };
    const changed = contentHash(before) !== contentHash(next);
    const projectId = body.projectId !== undefined ? await ownedProjectId(userId, body.projectId) : before.project_id;
    const ts = now();
    await transaction(async (tx) => {
      if (changed) {
        await tx.execute(`INSERT INTO asset_versions (user_id, asset_id, version, snapshot, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, asset_id, version) DO NOTHING`,
          [userId, id, before.version, JSON.stringify(shape(before)), ts]);
      }
      const sets = ["title = ?", "cover_media_key = ?", "metadata = ?", "tags = ?", "note = ?", "project_id = ?", "updated_at = ?"];
      const values: unknown[] = [next.title, next.cover_media_key, next.metadata, next.tags, next.note, projectId, ts];
      if (changed) { sets.push("version = ?"); values.push(Number(before.version) + 1); }
      if (body.permissions !== undefined) { sets.push("permissions = ?"); values.push(JSON.stringify(jsonField(body.permissions, "permissions", {}))); }
      if (body.storageLocation !== undefined) { sets.push("storage_location = ?"); values.push(body.storageLocation ? asString(body.storageLocation, "storageLocation", { max: 512 }) : null); }
      values.push(userId, id);
      await tx.execute(`UPDATE assets SET ${sets.join(", ")} WHERE user_id = ? AND id = ?`, values);
    });
    return ok(reply, shape(await ownedAsset(userId, id)));
  });

  app.get("/api/asset-center/:id/versions", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const userId = req.user!.id;
    await ownedAsset(userId, id);
    const rows = await queryAll<{ version: number; snapshot: string; created_at: number }>(
      `SELECT version, snapshot, created_at FROM asset_versions WHERE user_id = ? AND asset_id = ? ORDER BY version DESC`, [userId, id]);
    return ok(reply, { items: rows.map((r) => ({ version: Number(r.version), snapshot: parseJson(r.snapshot, {}), createdAt: r.created_at })) });
  });

  /** 回退到某个历史版本：当前内容先存快照，再用历史快照覆盖 */
  app.post("/api/asset-center/:id/restore", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const userId = req.user!.id;
    const target = Number(body.version);
    if (!Number.isInteger(target) || target < 1) throw new ApiError(400, "invalid_param", "version 必须是正整数");
    const current = await ownedAsset(userId, id);
    if (target === Number(current.version)) return ok(reply, shape(current));
    const snap = await queryOne<{ snapshot: string }>(`SELECT snapshot FROM asset_versions WHERE user_id = ? AND asset_id = ? AND version = ?`, [userId, id, target]);
    if (!snap) throw new ApiError(404, "version_not_found", "该版本不存在");
    const old = parseJson<Record<string, unknown>>(snap.snapshot, {});
    const cover = await ownedCover(userId, old.coverMediaKey);
    const ts = now();
    await transaction(async (tx) => {
      await tx.execute(`INSERT INTO asset_versions (user_id, asset_id, version, snapshot, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, asset_id, version) DO NOTHING`, [userId, id, current.version, JSON.stringify(shape(current)), ts]);
      await tx.execute(
        `UPDATE assets SET title = ?, cover_media_key = ?, metadata = ?, tags = ?, note = ?, version = ?, updated_at = ? WHERE user_id = ? AND id = ?`,
        [String(old.title ?? current.title), cover, JSON.stringify(old.metadata ?? {}), JSON.stringify(old.tags ?? []),
         (old.note as string | null) ?? null, Number(current.version) + 1, ts, userId, id],
      );
    });
    return ok(reply, shape(await ownedAsset(userId, id)));
  });

  /* ------------------------------ 引用追踪 ------------------------------ */

  const REF_TYPES = new Set(["project", "drama_project", "episode", "shot", "workflow", "task"]);

  app.get("/api/asset-center/:id/refs", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const userId = req.user!.id;
    await ownedAsset(userId, id);
    const rows = await queryAll<{ id: number; ref_type: string; ref_id: string; task_id: string | null; created_at: number }>(
      `SELECT id, ref_type, ref_id, task_id, created_at FROM asset_refs WHERE user_id = ? AND asset_id = ? ORDER BY created_at DESC`, [userId, id]);
    return ok(reply, { items: rows.map((r) => ({ id: r.id, refType: r.ref_type, refId: r.ref_id, taskId: r.task_id, createdAt: r.created_at })) });
  });

  app.post("/api/asset-center/:id/refs", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = asObject(req.body);
    const userId = req.user!.id;
    await ownedAsset(userId, id);
    const refType = asString(body.refType, "refType", { max: 20 });
    if (!REF_TYPES.has(refType)) throw new ApiError(400, "invalid_ref_type", `refType 只能是 ${[...REF_TYPES].join(" / ")}`);
    const refId = asString(body.refId, "refId", { max: 64 });
    const taskId = body.taskId ? asString(body.taskId, "taskId", { max: 64 }) : null;
    await execute(`INSERT INTO asset_refs (user_id, asset_id, ref_type, ref_id, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, asset_id, ref_type, ref_id) DO NOTHING`, [userId, id, refType, refId, taskId, now()]);
    return ok(reply, { linked: true }, 201);
  });

  app.delete("/api/asset-center/:id/refs/:refId", { preHandler: requireUser }, async (req, reply) => {
    const { id, refId } = req.params as { id: string; refId: string };
    const r = await execute(`DELETE FROM asset_refs WHERE user_id = ? AND asset_id = ? AND id = ?`, [req.user!.id, id, Number(refId)]);
    if (r.affectedRows === 0) throw new ApiError(404, "ref_not_found", "引用不存在");
    return ok(reply, { deleted: Number(refId) });
  });

  /* ------------------------------ 本地 → 云端迁移 ------------------------------ */

  /**
   * 批量迁移本地资产。每条按 local_id 幂等：
   * - 已映射且内容 hash 未变 → skipped
   * - 已映射但本地内容变化 → conflict（不覆盖云端，由用户决定）
   * - 未映射 → created
   * dryRun=true 只返回计划，不写库。
   */
  app.post("/api/asset-center/migrate", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const userId = req.user!.id;
    if (!Array.isArray(body.items) || body.items.length === 0) throw new ApiError(400, "invalid_param", "items 必须是非空数组");
    if (body.items.length > 200) throw new ApiError(400, "too_many_items", "单次最多迁移 200 条");
    const dryRun = body.dryRun === true;
    const batchId = randomUUID();
    const ts = now();
    const results: Array<{ localId: string; assetId: string | null; action: string; detail?: string }> = [];

    for (const raw of body.items) {
      const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const localId = String(item.localId ?? "").slice(0, 128);
      if (!localId) { results.push({ localId, assetId: null, action: "failed", detail: "缺少 localId" }); continue; }
      const hash = createHash("sha256").update(JSON.stringify(item.content ?? null)).digest("hex").slice(0, 32);
      const assetType = ASSET_TYPES.has(String(item.assetType)) ? String(item.assetType) : "other";
      const existing = await queryOne<{ asset_id: string; local_hash: string | null }>(`SELECT asset_id, local_hash FROM asset_local_mappings WHERE user_id = ? AND local_id = ?`, [userId, localId]);
      let action: string; let assetId: string | null = existing?.asset_id ?? null; let detail: string | null = null;
      if (existing) {
        action = existing.local_hash === hash ? "skipped" : "conflict";
        if (action === "conflict") detail = "本地内容在迁移后又发生变化，未覆盖云端";
      } else {
        action = "created";
        assetId = randomUUID();
        const content = (item.content && typeof item.content === "object" ? item.content : {}) as Record<string, unknown>;
        let cover: string | null = null;
        let projectId: string | null = null;
        try {
          cover = await ownedCover(userId, content.coverMediaKey);
          projectId = await ownedProjectId(userId, content.projectId);
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          action = "failed"; assetId = null; detail = error.message;
        }
        if (!dryRun && action === "created") {
          await transaction(async (tx) => {
            await tx.execute(
              `INSERT INTO assets (user_id, id, kind, title, cover_media_key, tags, source, note, metadata, asset_type, project_id, version, permissions, storage_location, legacy_local_id, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, 'local-migration', ?, ?, ?, ?, 1, '{}', ?, ?, ?, ?)`,
              [userId, assetId, KIND_OF_TYPE[assetType] ?? "text", String(content.title ?? "未命名资产").slice(0, 120) || "未命名资产",
               cover,
               JSON.stringify(Array.isArray(content.tags) ? content.tags.slice(0, 20) : []),
               content.note ? String(content.note).slice(0, 2000) : null, JSON.stringify(content.metadata ?? {}), assetType,
               projectId,
               content.storageLocation ? String(content.storageLocation).slice(0, 512) : null, localId, ts, ts]);
            await tx.execute(`INSERT INTO asset_local_mappings (user_id, local_id, asset_id, local_hash, migrated_at) VALUES (?, ?, ?, ?, ?)`, [userId, localId, assetId, hash, ts]);
          });
        }
      }
      if (!dryRun) await execute(`INSERT INTO asset_migrations (user_id, batch_id, local_id, asset_id, action, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [userId, batchId, localId, assetId, action, action === "created" || action === "skipped" ? "ok" : action, detail, ts]);
      results.push({ localId, assetId, action, ...(detail ? { detail } : {}) });
    }
    if (!dryRun) await audit(req, "asset_center.migrate", batchId, { total: results.length, created: results.filter((r) => r.action === "created").length, conflict: results.filter((r) => r.action === "conflict").length });
    return ok(reply, { batchId: dryRun ? null : batchId, dryRun, items: results }, 201);
  });

  app.get("/api/asset-center/migrations/:batchId", { preHandler: requireUser }, async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    const rows = await queryAll<{ local_id: string; asset_id: string | null; action: string; status: string; detail: string | null; created_at: number }>(
      `SELECT local_id, asset_id, action, status, detail, created_at FROM asset_migrations WHERE user_id = ? AND batch_id = ? ORDER BY id`, [req.user!.id, batchId]);
    if (rows.length === 0) throw new ApiError(404, "batch_not_found", "迁移批次不存在");
    return ok(reply, { items: rows.map((r) => ({ localId: r.local_id, assetId: r.asset_id, action: r.action, status: r.status, detail: r.detail, createdAt: r.created_at })) });
  });

  /** 回退一次迁移：只删除该批次新建的云端资产与映射，不碰旧 assets */
  app.delete("/api/asset-center/migrations/:batchId", { preHandler: requireUser }, async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    const userId = req.user!.id;
    const rows = await queryAll<{ asset_id: string | null }>(`SELECT asset_id FROM asset_migrations WHERE user_id = ? AND batch_id = ? AND action = 'created'`, [userId, batchId]);
    if (rows.length === 0) throw new ApiError(404, "batch_not_found", "迁移批次不存在");
    const ids = rows.map((r) => r.asset_id).filter((v): v is string => !!v);
    await transaction(async (tx) => {
      for (const assetId of ids) {
        await tx.execute(`DELETE FROM asset_refs WHERE user_id = ? AND asset_id = ?`, [userId, assetId]);
        await tx.execute(`DELETE FROM asset_versions WHERE user_id = ? AND asset_id = ?`, [userId, assetId]);
        await tx.execute(`DELETE FROM assets WHERE user_id = ? AND id = ? AND legacy_local_id IS NOT NULL`, [userId, assetId]);
        await tx.execute(`DELETE FROM asset_local_mappings WHERE user_id = ? AND asset_id = ?`, [userId, assetId]);
      }
      await tx.execute(`UPDATE asset_migrations SET status = 'reverted' WHERE user_id = ? AND batch_id = ?`, [userId, batchId]);
    });
    await audit(req, "asset_center.migrate_revert", batchId, { reverted: ids.length });
    return ok(reply, { reverted: ids.length });
  });
}
