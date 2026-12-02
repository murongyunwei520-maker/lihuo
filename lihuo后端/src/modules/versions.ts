import type { FastifyInstance } from "fastify";

import { now } from "../db.ts";
import { execute, queryAll, queryOne, transaction } from "../dal/index.ts";
import { ApiError, asInt, asObject, ok, requireUser } from "../http/context.ts";

/**
 * 项目历史版本
 * ------------------------------------------------------------
 * 保存时按时间节流留档（默认 5 分钟一版，最多留 30 版），恢复前先给当前内容存一版，
 * 避免「恢复即后悔」。只存整包 payload，和 projects 表结构一致。
 */

const KEEP_VERSIONS = 30;
const INTERVAL_SECONDS = 5 * 60;

interface VersionRow {
  id: number;
  revision: number;
  title: string;
  payload: string;
  node_count: number;
  connection_count: number;
  label: string | null;
  created_at: number;
}

function shapeSummary(row: Omit<VersionRow, "payload">) {
  return {
    id: row.id,
    revision: row.revision,
    title: row.title,
    nodeCount: row.node_count,
    connectionCount: row.connection_count,
    label: row.label,
    createdAt: row.created_at,
  };
}

/** 保存时调用：够时间间隔就留一版，并裁掉超量旧版 */
export async function recordVersion(
  userId: number,
  projectId: string,
  snapshot: { revision: number; title: string; payload: string; nodeCount: number; connectionCount: number },
  options: { force?: boolean; label?: string } = {},
): Promise<void> {
  await transaction(async (db) => {
    const last = await db.queryOne<{ created_at: number; revision: number }>(
      `SELECT created_at, revision FROM project_versions WHERE user_id = ? AND project_id = ? ORDER BY id DESC LIMIT 1`,
      [userId, projectId],
    );
    const stale = !last || now() - last.created_at >= INTERVAL_SECONDS || snapshot.revision - last.revision >= 20;
    if (!options.force && !stale) return;

    await db.execute(
      `INSERT INTO project_versions (user_id, project_id, revision, title, payload, node_count, connection_count, label, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        projectId,
        snapshot.revision,
        snapshot.title,
        snapshot.payload,
        snapshot.nodeCount,
        snapshot.connectionCount,
        options.label ?? null,
        now(),
      ],
    );

    await db.execute(
      `DELETE FROM project_versions
       WHERE user_id = ? AND project_id = ? AND id NOT IN (
         SELECT id FROM project_versions WHERE user_id = ? AND project_id = ? ORDER BY id DESC LIMIT ?
       )`,
      [userId, projectId, userId, projectId, KEEP_VERSIONS],
    );
  });
}

export async function recordRestoreBackup(userId: number, projectId: string): Promise<void> {
  const current = await queryOne<{ revision: number; title: string; payload: string; node_count: number; connection_count: number }>(
    `SELECT revision, title, payload, node_count, connection_count FROM projects WHERE user_id = ? AND id = ?`,
    [userId, projectId],
  );
  if (!current) return;
  await recordVersion(
    userId,
    projectId,
    { revision: current.revision, title: current.title, payload: current.payload, nodeCount: current.node_count, connectionCount: current.connection_count },
    { force: true, label: "恢复前备份" },
  );
}

export default async function versionRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects/:id/versions", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const rows = await queryAll<Omit<VersionRow, "payload">>(
      `SELECT id, revision, title, node_count, connection_count, label, created_at
       FROM project_versions WHERE user_id = ? AND project_id = ? ORDER BY id DESC LIMIT ?`,
      [req.user!.id, id, KEEP_VERSIONS],
    );
    return ok(reply, { items: rows.map(shapeSummary) });
  });

  app.get("/api/projects/:id/versions/:versionId", { preHandler: requireUser }, async (req, reply) => {
    const { id, versionId } = req.params as { id: string; versionId: string };
    const row = await queryOne<VersionRow>(
      `SELECT id, revision, title, payload, node_count, connection_count, label, created_at
       FROM project_versions WHERE id = ? AND user_id = ? AND project_id = ?`,
      [asInt(versionId, "versionId", { min: 1 }), req.user!.id, id],
    );
    if (!row) throw new ApiError(404, "version_not_found", "历史版本不存在");
    return ok(reply, { ...shapeSummary(row), payload: JSON.parse(row.payload) as unknown });
  });

  app.post("/api/projects/:id/versions/:versionId/restore", { preHandler: requireUser }, async (req, reply) => {
    const { id, versionId } = req.params as { id: string; versionId: string };
    const body = asObject(req.body);
    const revision = asInt(body.revision, "revision", { min: 1 });
    const userId = req.user!.id;

    const project = await queryOne<{ revision: number; deleted_at: number | null }>(
      `SELECT revision, deleted_at FROM projects WHERE user_id = ? AND id = ?`,
      [userId, id],
    );
    if (!project || project.deleted_at) throw new ApiError(404, "project_not_found", "项目不存在");
    if (project.revision !== revision) {
      throw new ApiError(409, "revision_conflict", "画布已在别处修改，请刷新后再恢复", { currentRevision: project.revision });
    }

    const version = await queryOne<VersionRow>(
      `SELECT id, revision, title, payload, node_count, connection_count, label, created_at
       FROM project_versions WHERE id = ? AND user_id = ? AND project_id = ?`,
      [asInt(versionId, "versionId", { min: 1 }), userId, id],
    );
    if (!version) throw new ApiError(404, "version_not_found", "历史版本不存在");

    // 先把当前内容存一版，恢复后还能再退回来
    await recordRestoreBackup(userId, id);

    await execute(
      `UPDATE projects SET payload = ?, node_count = ?, connection_count = ?, revision = revision + 1, updated_at = ?
       WHERE user_id = ? AND id = ?`,
      [version.payload, version.node_count, version.connection_count, now(), userId, id],
    );

    const fresh = await queryOne<{ revision: number; updated_at: number }>(
      `SELECT revision, updated_at FROM projects WHERE user_id = ? AND id = ?`,
      [userId, id],
    );
    return ok(reply, { restoredFrom: version.id, revision: fresh?.revision ?? revision + 1, updatedAt: fresh?.updated_at ?? now() });
  });
}
