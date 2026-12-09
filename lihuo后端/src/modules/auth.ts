import deviceRoutes from "./agent-device.ts";
import { adminLoginFactor } from "../core/admin-login-factor.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { env } from "../env.ts";
import { now } from "../db.ts";
import { execute, insertReturningId, queryAll, queryOne, transaction } from "../dal/index.ts";
import { hashPassword, validatePassword, validateUsername, verifyPassword } from "../core/password.ts";
import { createSession, newToken, revokeAllSessions, revokeSession, sessionIdOf, sha256, toSessionUser } from "../core/session.ts";
import { sendMail } from "../core/mailer.ts";
import { issueCsrfToken } from "../core/csrf.ts";
import { awardPoints } from "./points.ts";
import { ApiError, asObject, asString, ok, pageOf, requireUser } from "../http/context.ts";
import { accountSummary, credit, listLedger } from "./billing.ts";

interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: string;
  status: string;
  quota_cents: number;
  points: number;
  display_name: string | null;
  email: string | null;
  email_verified_at: number | null;
  avatar_media_key: string | null;
  created_at: number;
  deleted_at: number | null;
}

async function getUserByUsername(username: string): Promise<UserRow | undefined> {
  return queryOne<UserRow>(
    `SELECT id, username, password_hash, role, status, quota_cents, points, display_name, email, email_verified_at,
            avatar_media_key, created_at, deleted_at
     FROM users WHERE username = ?`,
    [username],
  );
}

function setSessionCookie(reply: FastifyReply, token: string): void {
  // 登录成功同时下发 CSRF 令牌 Cookie（前端读出来放进请求头）
  issueCsrfToken(reply);
  reply.setCookie(env.sessionCookieName, token, {
    path: "/",
    httpOnly: true,
    sameSite: env.cookieSameSite,
    secure: env.cookieSecure,
    maxAge: env.sessionTtlHours * 3600,
  });
}

function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(env.sessionCookieName, { path: "/" });
}

/** 登录限流：同一用户名 + IP 在窗口内的失败次数 */
async function tooManyAttempts(username: string, ip: string): Promise<boolean> {
  const since = now() - env.limits.loginWindowSeconds;
  const row = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM login_attempts WHERE username = ? AND ip = ? AND ok = 0 AND created_at >= ?`,
    [username, ip, since],
  );
  return Number(row?.n ?? 0) >= env.limits.loginMaxAttempts;
}

async function recordAttempt(username: string, ip: string, okFlag: boolean): Promise<void> {
  await execute(`INSERT INTO login_attempts (username, ip, ok, created_at) VALUES (?, ?, ?, ?)`, [username, ip, okFlag ? 1 : 0, now()]);
}

function emailLooksValid(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

/**
 * 签发并发送邮箱验证链接。
 * 同一账号一小时最多 3 封，超量返回 sent=false（接口仍然成功，避免被刷）。
 */
async function issueEmailVerification(input: { userId: number; email: string; username: string }): Promise<{ sent: boolean }> {
  const token = newToken();
  const issued = await transaction(async (db) => {
    const account = await db.queryOne<{ email: string | null }>(`SELECT email FROM users WHERE id = ?`, [input.userId], { lock: "update" });
    if (account?.email !== input.email) return false;
    const ts = now();
    const recent = await db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM email_verifications WHERE user_id = ? AND created_at >= ?`, [input.userId, ts - 3600]);
    if (Number(recent?.n ?? 0) >= 3) return false;
    await db.execute(`UPDATE email_verifications SET used_at = ? WHERE user_id = ? AND used_at IS NULL`, [ts, input.userId]);
    await db.execute(`INSERT INTO email_verifications (user_id, email, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`, [input.userId, input.email, sha256(token), ts + env.mail.verifyTtlHours * 3600, ts]);
    return true;
  });
  if (!issued) return { sent: false };

  const link = `${env.publicOrigin}/verify-email?token=${token}`;
  const mail = await sendMail({
    to: input.email,
    subject: "验证你的离火邮箱",
    text: `你好 ${input.username}：\n\n请在 ${env.mail.verifyTtlHours} 小时内打开链接，或在邮箱验证页填写一次性验证码。\n${link}\n\n验证码：${token}\n\n如果不是你本人注册，忽略这封邮件即可。`,
  });
  if (!mail.delivered) console.warn(`[mail] 验证邮件发送失败 via=${mail.via} reason=${mail.reason}`);
  return { sent: mail.delivered };
}

export default async function authRoutes(app: FastifyInstance): Promise<void> {
  await app.register(deviceRoutes);
  (await import("../core/admin-recovery.ts")).registerRecoveryApproval(app);
  /* ------------------------------ 注册 / 登录 ------------------------------ */

  app.post("/api/auth/register", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    handler: async (req, reply) => {
      if (!env.allowRegister) throw new ApiError(403, "register_disabled", "当前未开放注册，请联系管理员开通");

      const body = asObject(req.body);
      if (env.inviteCode && asString(body.inviteCode, "邀请码", { optional: true }) !== env.inviteCode) {
        throw new ApiError(403, "invalid_invite", "邀请码不正确");
      }

      const username = asString(body.username, "用户名", { max: 32 }).trim();
      // 首尾空白一律忽略：复制粘贴最容易带上，且肉眼不可见
      const password = asString(body.password, "密码", { max: 128 }).trim();
      const email = asString(body.email, "邮箱", { max: 120 }).trim().toLowerCase();

      const uErr = validateUsername(username);
      if (uErr) throw new ApiError(400, "invalid_username", uErr);
      const pErr = validatePassword(password);
      if (pErr) throw new ApiError(400, "weak_password", pErr);
      if (!emailLooksValid(email)) throw new ApiError(400, "invalid_email", "请填写有效的邮箱，用于找回密码");
      // 唯一性检查与插入放在同一事务：异步化后 await 间隙会让两个并发注册都通过检查
      const { newUserId, token } = await transaction(async (db) => {
        if (await db.queryOne<UserRow>(`SELECT id FROM users WHERE username = ?`, [username])) {
          throw new ApiError(409, "username_taken", "用户名已被占用");
        }
        if (await db.queryOne(`SELECT id FROM users WHERE email = ?`, [email])) {
          throw new ApiError(409, "email_taken", "该邮箱已被使用");
        }

        const ts = now();
        const newUserId = await db.insertReturningId(
          `INSERT INTO users (username, password_hash, role, status, quota_cents, email, created_at, updated_at)
           VALUES (?, ?, 'user', 'active', 0, ?, ?, ?)`,
          [username, hashPassword(password), email, ts, ts],
        );
        return { newUserId, token: await createSession(newUserId, req.ip, req.headers["user-agent"] ?? null) };
      });
      await issueEmailVerification({ userId: newUserId, email, username });

      if (env.newUserQuotaCents > 0) {
        await credit({
          userId: newUserId,
          amountCents: env.newUserQuotaCents,
          kind: "grant",
          reason: "新用户注册赠送",
        });
      }
      if (env.newUserPoints > 0) {
        await awardPoints({ userId: newUserId, amount: env.newUserPoints, kind: "grant", reason: "新用户注册赠送积分" });
      }

      setSessionCookie(reply, token);
      const user = (await getUserByUsername(username))!;
      return ok(reply, toSessionUser(user), 201);
    },
  });

  app.post("/api/auth/login", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
    handler: async (req, reply) => {
      const body = asObject(req.body);
      const login = asString(body.username, "用户名或邮箱", { max: 120 }).trim();
      const password = asString(body.password, "密码", { max: 128 }).trim();
      const ip = req.ip;

      const email = login.includes("@") ? login.toLowerCase() : undefined;
      const match = email ? await queryOne<{ username: string }>(`SELECT username FROM users WHERE email = ? AND email_verified_at IS NOT NULL AND deleted_at IS NULL`, [email]) : undefined;
      const username = match?.username ?? email ?? login;

      if (await tooManyAttempts(username, ip)) throw new ApiError(429, "too_many_attempts", "失败次数过多，请稍后再试");

      const user = !email || match ? await getUserByUsername(username) : undefined;
      // 用户不存在与密码错误返回同一句，避免枚举
      const valid = user && !user.deleted_at ? verifyPassword(password, user.password_hash) : false;
      if (!valid) {
        await recordAttempt(username, ip, false);
        throw new ApiError(401, "invalid_credentials", "登录信息有误，请检查密码，使用邮箱时请先完成验证");
      }
      if (user!.status === "banned") throw new ApiError(403, "banned", "账号已被封禁");

      const outcome = await transaction(async db => {
        const current = await db.queryOne<UserRow>("SELECT password_hash, role, status, deleted_at FROM users WHERE id = ?", [user!.id], { lock: "update" });
        if (!current || current.deleted_at || current.password_hash !== user!.password_hash || current.role !== user!.role) {
          throw new ApiError(401, "invalid_credentials", "账号信息已变更，请重新登录");
        }
        if (current.status !== "active") throw new ApiError(403, "banned", "账号已被封禁");
        if (current.role === "admin") {
          const step = await adminLoginFactor(db, user!, body);
          if (step) return { step };
        }
        await db.execute("UPDATE users SET last_login_at = ? WHERE id = ?", [now(), user!.id]);
        await recordAttempt(username, ip, true);
        const token = await createSession(user!.id, ip, req.headers["user-agent"] ?? null);
        if (current.role === "admin") await db.execute("INSERT INTO admin_verified_sessions (session_id) SELECT id FROM sessions WHERE token_hash = ?", [sha256(token)]);
        return { token };
      });
      if (outcome.step) {
        reply.header("Cache-Control", "no-store");
        return ok(reply, outcome.step, 202);
      }
      setSessionCookie(reply, outcome.token);
      return ok(reply, toSessionUser(user!));
    },
  });

  /* ------------------------------ 找回密码 ------------------------------ */

  // 无论邮箱是否存在都返回同样的结果，避免被用来枚举账号
  app.post("/api/auth/forgot-password", {
    config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
    handler: async (req, reply) => {
      const body = asObject(req.body);
      const email = asString(body.email, "邮箱", { max: 120 }).trim().toLowerCase();
      if (!emailLooksValid(email)) throw new ApiError(400, "invalid_email", "邮箱格式不正确");

      const token = newToken();
      const user = await transaction(async (db) => {
        const account = await db.queryOne<{ id: number; username: string }>(
          `SELECT id, username FROM users WHERE email = ? AND deleted_at IS NULL AND status = 'active' AND role = 'user'`,
          [email], { lock: "update" },
        );
        if (!account) return null;
        const ts = now();
        const recent = await db.queryOne<{ n: number }>(
          `SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND created_at >= ?`, [account.id, ts - 3600],
        );
        if (Number(recent?.n ?? 0) >= 3) return null;
        // 保留签发记录供小时配额计数，撤销上一封邮件的使用权。
        await db.execute(`UPDATE password_resets SET expires_at = ? WHERE user_id = ? AND used_at IS NULL AND expires_at >= ?`, [ts - 1, account.id, ts]);
        await db.execute(
          `INSERT INTO password_resets (user_id, token_hash, expires_at, ip, created_at) VALUES (?, ?, ?, ?, ?)`,
          [account.id, sha256(token), ts + env.mail.resetTtlMinutes * 60, req.ip, ts],
        );
        return account;
      });
      if (!user) return ok(reply, { sent: true });

      const link = `${env.publicOrigin}/reset-password?token=${token}`;
      const mail = await sendMail({
        to: email,
        subject: "重置你的离火密码",
        text: `你好 ${user.username}：\n\n请在 ${env.mail.resetTtlMinutes} 分钟内打开下面的链接重置密码（只能用一次）：\n${link}\n\n如果不是你本人操作，忽略这封邮件即可。`,
      });
      if (!mail.delivered) req.log.warn({ via: mail.via, reason: mail.reason }, "重置邮件发送失败");
      return ok(reply, { sent: true });
    },
  });

  app.post("/api/auth/reset-password", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    handler: async (req, reply) => {
      const body = asObject(req.body);
      const token = asString(body.token, "重置令牌", { max: 200 });
      const password = asString(body.password, "新密码", { max: 128 }).trim();

      const pErr = validatePassword(password);
      if (pErr) throw new ApiError(400, "weak_password", pErr);

      // 令牌一次性消费：读取未使用令牌、改密、置为已用必须在同一事务内完成，
      // 否则异步 await 间隙会让同一令牌被并发使用两次（同步实现下天然是原子的）。
      const consumed = await transaction(async (db) => {
        const reset = await db.queryOne<{ id: number; user_id: number; expires_at: number }>(
          `SELECT id, user_id, expires_at FROM password_resets WHERE token_hash = ? AND used_at IS NULL`,
          [sha256(token)],
        );
        if (!reset) throw new ApiError(400, "invalid_token", "链接无效或已使用，请重新申请");
        if (reset.expires_at < now()) throw new ApiError(400, "token_expired", "链接已过期，请重新申请");

        const target = await db.queryOne<{ role: string; status: string; deleted_at: number | null }>(
          "SELECT role, status, deleted_at FROM users WHERE id = ?", [reset.user_id], { lock: "update" },
        );
        if (!target || target.role !== "user" || target.status !== "active" || target.deleted_at !== null) {
          throw new ApiError(400, "invalid_token", "链接无效或已使用，请重新申请");
        }
        const used = await db.execute(`UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at >= ?`, [
          now(),
          reset.id, now(),
        ]);
        if (used.affectedRows === 0) throw new ApiError(400, "invalid_token", "链接无效或已使用，请重新申请");

        await db.execute(`UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?`, [
          hashPassword(password),
          now(),
          reset.user_id,
        ]);
        return { userId: reset.user_id };
      });
      const revoked = await revokeAllSessions(consumed.userId);
      await execute(
        `INSERT INTO audit_logs (user_id, username, action, target, detail, ip, created_at) VALUES (?, NULL, 'user.reset_password', ?, ?, ?, ?)`,
        [consumed.userId, `user:${consumed.userId}`, JSON.stringify({ revokedSessions: revoked }), req.ip, now()],
      );

      return ok(reply, { reset: true, revokedSessions: revoked });
    },
  });

  app.post("/api/auth/verify-email", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    handler: async (req, reply) => {
      const body = asObject(req.body);
      const token = asString(body.token, "验证令牌", { max: 200 });

      // 同样是一次性令牌：校验 + 置用 + 更新用户需在同一事务内
      await transaction(async (db) => {
        const record = await db.queryOne<{ id: number; user_id: number; email: string; expires_at: number }>(
          `SELECT id, user_id, email, expires_at FROM email_verifications WHERE token_hash = ? AND used_at IS NULL`,
          [sha256(token)],
        );
        if (!record) throw new ApiError(400, "invalid_token", "链接无效或已使用");
        if (record.expires_at < now()) throw new ApiError(400, "token_expired", "链接已过期，请重新发送");

        // 令牌必须只验证它签发时的邮箱。否则在「改邮箱」与「点击旧验证链接」并发时，
        // 旧令牌可能把新邮箱标成已验证。
        const verified = await db.execute(
          `UPDATE users SET email_verified_at = ?, updated_at = ? WHERE id = ? AND email = ?`,
          [now(), now(), record.user_id, record.email],
        );
        if (verified.affectedRows === 0) {
          throw new ApiError(400, "email_changed", "邮箱已变更，请使用新邮箱收到的验证链接");
        }

        const used = await db.execute(`UPDATE email_verifications SET used_at = ? WHERE id = ? AND used_at IS NULL`, [now(), record.id]);
        if (used.affectedRows === 0) throw new ApiError(400, "invalid_token", "链接无效或已使用");

      });
      return ok(reply, { verified: true });
    },
  });

  app.post("/api/auth/resend-verification", { preHandler: requireUser }, async (req, reply) => {
    const user = req.user!;
    if (user.emailVerified) throw new ApiError(400, "already_verified", "邮箱已验证");
    const row = await getUserByUsername(user.username);
    if (!row?.email) throw new ApiError(400, "email_missing", "账号还没绑定邮箱，请先在账户中心填写");

    const result = await issueEmailVerification({ userId: user.id, email: row.email, username: user.username });
    return ok(reply, { sent: result.sent });
  });

  app.post("/api/auth/logout", async (req, reply) => {
    if (req.sessionToken) await revokeSession(req.sessionToken);
    clearSessionCookie(reply);
    return ok(reply, { loggedOut: true });
  });

  /* ------------------------------ 我的账户 ------------------------------ */

  app.get("/api/me", { preHandler: requireUser }, async (req, reply) => ok(reply, req.user));

  app.patch("/api/me", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const user = req.user!;
    const updates: string[] = [];
    const values: unknown[] = [];

    if (body.displayName !== undefined) {
      const name = asString(body.displayName, "昵称", { max: 32, optional: true }).trim();
      updates.push("display_name = ?");
      values.push(name || null);
    }

    let verificationEmail = "";
    if (body.email !== undefined) {
      const email = asString(body.email, "邮箱", { max: 120, optional: true }).trim().toLowerCase();
      if (email !== (user.email ?? "")) {
        if (email && !emailLooksValid(email)) throw new ApiError(400, "invalid_email", "邮箱格式不正确");
        if (email) {
          const taken = await queryOne<{ id: number }>(`SELECT id FROM users WHERE email = ? AND id <> ?`, [email, user.id]);
          if (taken) throw new ApiError(409, "email_taken", "该邮箱已被使用");
        }
        updates.push("email = ?", "email_verified_at = NULL");
        values.push(email || null);
        verificationEmail = email;
      }
    }

    if (body.avatarMediaKey !== undefined) {
      const key = asString(body.avatarMediaKey, "头像", { max: 120, optional: true });
      if (key) {
        const media = await queryOne<{ key: string }>(`SELECT key FROM media WHERE key = ? AND user_id = ?`, [key, user.id]);
        if (!media) throw new ApiError(400, "media_not_found", "头像文件不存在或不属于当前用户");
      }
      updates.push("avatar_media_key = ?");
      values.push(key || null);
    }

    if (updates.length === 0) throw new ApiError(400, "no_changes", "没有需要更新的字段");
    updates.push("updated_at = ?");
    values.push(now(), user.id);
    await execute(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`, values);

    if (verificationEmail) await issueEmailVerification({ userId: user.id, email: verificationEmail, username: user.username });

    const fresh = (await getUserByUsername(user.username))!;
    return ok(reply, toSessionUser(fresh));
  });

  app.post("/api/me/password", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const oldPassword = asString(body.oldPassword, "原密码", { max: 128 }).trim();
    const newPassword = asString(body.newPassword, "新密码", { max: 128 }).trim();
    const user = req.user!;

    const row = (await getUserByUsername(user.username))!;
    if (!verifyPassword(oldPassword, row.password_hash)) throw new ApiError(400, "invalid_password", "原密码不正确");

    const pErr = validatePassword(newPassword);
    if (pErr) throw new ApiError(400, "weak_password", pErr);
    if (oldPassword === newPassword) throw new ApiError(400, "same_password", "新密码不能与原密码相同");

    await execute(`UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?`, [hashPassword(newPassword), now(), user.id]);

    // 保留当前会话，踢掉其余设备：全局吊销会让用户自己掉线，体验像 bug
    const currentId = req.sessionToken ? await sessionIdOf(req.sessionToken) : null;
    const revoked = await revokeAllSessions(user.id, currentId ?? undefined);
    return ok(reply, { changed: true, revokedSessions: revoked });
  });

  app.get("/api/me/sessions", { preHandler: requireUser }, async (req, reply) => {
    const currentId = req.sessionToken ? await sessionIdOf(req.sessionToken) : null;
    const rows = await queryAll<{
      id: string;
      ip: string | null;
      user_agent: string | null;
      created_at: number;
      last_seen_at: number;
      expires_at: number;
    }>(
      `SELECT id, ip, user_agent, created_at, last_seen_at, expires_at
       FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC`,
      [req.user!.id],
    );

    return ok(reply, {
      items: rows.map((row) => ({
        id: row.id,
        ip: row.ip,
        userAgent: row.user_agent,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        expiresAt: row.expires_at,
        current: row.id === currentId,
      })),
    });
  });

  app.delete("/api/me/sessions/:id", { preHandler: requireUser }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const user = req.user!;
    const currentId = req.sessionToken ? await sessionIdOf(req.sessionToken) : null;
    if (id === currentId) throw new ApiError(400, "current_session", "不能用这个接口下线当前设备，请使用退出登录");

    const r = await execute(`DELETE FROM sessions WHERE id = ? AND user_id = ?`, [id, user.id]);
    if (r.affectedRows === 0) throw new ApiError(404, "session_not_found", "设备不存在");
    return ok(reply, { revoked: true });
  });

  app.delete("/api/me/sessions", { preHandler: requireUser }, async (req, reply) => {
    const user = req.user!;
    const currentId = req.sessionToken ? await sessionIdOf(req.sessionToken) : null;
    const revoked = await revokeAllSessions(user.id, currentId ?? undefined);
    return ok(reply, { revoked });
  });

  app.delete("/api/me", { preHandler: requireUser }, async (req, reply) => {
    const body = asObject(req.body);
    const password = asString(body.password, "密码", { max: 128 }).trim();
    const user = req.user!;
    const row = (await getUserByUsername(user.username))!;
    if (!verifyPassword(password, row.password_hash)) throw new ApiError(400, "invalid_password", "密码不正确");

    // 软删 + 冷却期：注销但保留账单，30 天内登录可撤销
    await execute(`UPDATE users SET deleted_at = ?, email = NULL, updated_at = ? WHERE id = ?`, [now(), now(), user.id]);
    await revokeAllSessions(user.id);
    clearSessionCookie(reply);
    return ok(reply, { deleted: true, cooldownDays: 30 });
  });

  app.get("/api/me/summary", { preHandler: requireUser }, async (req, reply) => {
    return ok(reply, await accountSummary(req.user!.id));
  });

  app.get("/api/me/ledger", { preHandler: requireUser }, async (req, reply) => {
    const { limit, offset, page } = pageOf(req.query as Record<string, unknown>, 20, 100);
    const { items, total } = await listLedger(req.user!.id, limit, offset);
    return ok(reply, { items, total, page, limit });
  });
}
