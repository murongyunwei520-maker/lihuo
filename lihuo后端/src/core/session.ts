import { createHash, randomBytes } from "node:crypto";

import { now } from "../db.ts";
import { execute, queryOne } from "../dal/index.ts";

export interface SessionUser {
  id: number;
  username: string;
  role: "admin" | "user";
  status: "active" | "banned";
  quotaCents: number;
  /** 虚拟积分，独立于额度（人民币分） */
  points: number;
  displayName: string | null;
  email: string | null;
  emailVerified: boolean;
  avatarMediaKey: string | null;
  createdAt: number;
}

interface UserRow {
  id: number;
  username: string;
  role: string;
  status: string;
  quota_cents: number;
  points: number;
  display_name: string | null;
  email: string | null;
  email_verified_at: number | null;
  avatar_media_key: string | null;
  created_at: number;
}

export function toSessionUser(row: UserRow): SessionUser {
  return {
    id: row.id,
    username: row.username,
    role: row.role === "admin" ? "admin" : "user",
    status: row.status === "banned" ? "banned" : "active",
    quotaCents: row.quota_cents,
    points: row.points,
    displayName: row.display_name,
    email: row.email,
    emailVerified: Boolean(row.email_verified_at),
    avatarMediaKey: row.avatar_media_key,
    createdAt: row.created_at,
  };
}

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function newId(prefix = ""): string {
  return `${prefix}${randomBytes(12).toString("base64url")}`;
}

/** 签发会话，返回明文 token（只在这一刻存在，库里只有哈希） */
export async function createSession(userId: number, ip: string | null, ua: string | null): Promise<string> {
  const token = newToken();
  const created = now();
  await execute(
    `INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      newId("s_"),
      userId,
      sha256(token),
      created,
      created + SESSION_TTL_SECONDS(),
      created,
      ip,
      ua,
    ],
  );
  return token;
}

function SESSION_TTL_SECONDS(): number {
  // 延迟读取，避免 config 与 db 的循环依赖
  const hours = Number(process.env.LIHUO_SESSION_TTL_HOURS || 168);
  return (Number.isFinite(hours) && hours > 0 ? hours : 168) * 3600;
}

/** 解析会话；封禁/注销/过期一律视为未登录 */
export async function resolveSession(token: string | null): Promise<SessionUser | null> {
  if (!token) return null;
  const row = await queryOne<UserRow & { session_id: string; expires_at: number }>(
    `SELECT s.id AS session_id, s.expires_at, u.id, u.username, u.role, u.status, u.quota_cents, u.points,
            u.display_name, u.email, u.email_verified_at, u.avatar_media_key, u.created_at FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND u.status = 'active' AND u.deleted_at IS NULL
       AND (u.role <> 'admin' OR EXISTS (SELECT 1 FROM admin_verified_sessions v WHERE v.session_id = s.id))`,
    [sha256(token)],
  );
  if (!row) return null;

  const ts = now();
  if (row.expires_at <= ts) {
    await execute(`DELETE FROM sessions WHERE id = ?`, [row.session_id]);
    return null;
  }

  // 滑动续期：剩余不足一半时才写库，避免每个请求都 UPDATE
  if (row.expires_at - ts < SESSION_TTL_SECONDS() / 2) {
    await execute(`UPDATE sessions SET expires_at = ?, last_seen_at = ? WHERE id = ?`, [
      ts + SESSION_TTL_SECONDS(),
      ts,
      row.session_id,
    ]);
  }

  return toSessionUser(row);
}

export async function revokeSession(token: string): Promise<void> {
  await execute(`DELETE FROM sessions WHERE token_hash = ?`, [sha256(token)]);
}

export async function revokeAllSessions(userId: number, exceptSessionId?: string): Promise<number> {
  const r = exceptSessionId
    ? await execute(`DELETE FROM sessions WHERE user_id = ? AND id <> ?`, [userId, exceptSessionId])
    : await execute(`DELETE FROM sessions WHERE user_id = ?`, [userId]);
  return r.affectedRows;
}

export async function sessionIdOf(token: string): Promise<string | null> {
  const row = await queryOne<{ id: string }>(`SELECT id FROM sessions WHERE token_hash = ?`, [sha256(token)]);
  return row?.id ?? null;
}
