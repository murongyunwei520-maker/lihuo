import { createHash, randomBytes } from "node:crypto";
import type { AsyncDatabase } from "../dal/types.ts";

export interface AdminGrantScope {
  purpose: "initialize" | "recovery-approval" | "webauthn";
  actor: string;
  targetUserId: number;
  version: number;
  // 来源限服务端当前会话、恢复申请或可信 CLI 初始化记录。
  context: string;
  actionDigest: string;
}

export function scopeHash(scope: AdminGrantScope): string {
  const fields = [scope.purpose, scope.actor, scope.targetUserId, scope.version, scope.context, scope.actionDigest];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export async function issueAdminGrant(db: AsyncDatabase, scope: AdminGrantScope): Promise<string> {
  await db.execute("DELETE FROM admin_grants WHERE expires_at <= ?", [Math.floor(Date.now() / 1000)]);
  const token = randomBytes(32).toString("base64url");
  const ttl = scope.purpose === "webauthn" ? 300 : 900;
  await db.execute(
    "INSERT INTO admin_grants (token_hash, user_id, scope_hash, expires_at) VALUES (?, ?, ?, ?)",
    [digest(token), scope.targetUserId, scopeHash(scope), Math.floor(Date.now() / 1000) + ttl],
  );
  return token;
}

/** 调用方先校验身份及签名，然后在写入受保护状态的同一事务内消费凭据。 */
export async function consumeAdminGrant(tx: AsyncDatabase, scope: AdminGrantScope, token: string): Promise<void> {
  const consumed = await tx.execute(
    "DELETE FROM admin_grants WHERE token_hash = ? AND scope_hash = ? AND expires_at > ?",
    [digest(token), scopeHash(scope), Math.floor(Date.now() / 1000)],
  );
  if (consumed.affectedRows !== 1) throw new Error("授权不存在、失效或已使用");
}
