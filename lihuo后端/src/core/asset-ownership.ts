import { queryOne } from "../dal/index.ts";
import { ApiError, asString } from "../http/context.ts";

export async function ownedCover(userId: number, value: unknown): Promise<string | null> {
  if (!value) return null;
  const key = asString(value, "coverMediaKey", { max: 120 });
  if (!await queryOne("SELECT key FROM media WHERE key = ? AND user_id = ?", [key, userId])) {
    throw new ApiError(404, "media_not_found", "封面媒体不存在");
  }
  return key;
}

export async function ownedProjectId(userId: number, value: unknown): Promise<string | null> {
  if (!value) return null;
  const id = asString(value, "projectId", { max: 64 });
  if (!await queryOne("SELECT id FROM projects WHERE id = ? AND user_id = ? AND deleted_at IS NULL", [id, userId])) {
    throw new ApiError(404, "project_not_found", "项目不存在");
  }
  return id;
}
