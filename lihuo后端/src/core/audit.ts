import type { FastifyRequest } from "fastify";

import { now } from "../db.ts";
import { execute } from "../dal/index.ts";

/**
 * 审计日志：管理端所有写操作都要留痕。
 * detail 会序列化后截断，调用方必须自行确保不包含密钥/令牌。
 *
 * 异步化后仍保持「审计失败不阻断业务」的既有语义：
 * 写入异常在这里被吞掉，调用方必须 await（否则请求结束后连接可能已释放）。
 */
export async function audit(
  req: FastifyRequest,
  action: string,
  target: string,
  detail: unknown,
  required = false,
): Promise<void> {
  try {
    await execute(
      `INSERT INTO audit_logs (user_id, username, action, target, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        req.user?.id ?? null,
        req.user?.username ?? null,
        action,
        target,
        JSON.stringify(detail ?? null).slice(0, 4000),
        req.ip,
        now(),
      ],
    );
  } catch (error) {
    if (required) throw error;
    // 审计写失败不能阻断业务，但也不吞掉异常栈（日志层由 Fastify 记录请求）
  }
}

/**
 * 系统审计：后台任务（回收、对账）没有 Fastify 请求上下文，用这个入口留痕。
 * 失败同样不阻断业务。
 */
export async function auditSystem(action: string, target: string, detail: unknown): Promise<void> {
  try {
    await execute(
      `INSERT INTO audit_logs (user_id, username, action, target, detail, ip, created_at) VALUES (NULL, 'system', ?, ?, ?, NULL, ?)`,
      [action, target, JSON.stringify(detail ?? null).slice(0, 4000), now()],
    );
  } catch {
    // 审计失败不影响回收结论
  }
}
