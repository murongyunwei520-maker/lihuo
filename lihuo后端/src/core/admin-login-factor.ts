import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { AsyncDatabase } from "../dal/types.ts";
import { env } from "../env.ts";
import { ApiError } from "../http/context.ts";
import { consumeAdminGrant, issueAdminGrant, scopeHash, type AdminGrantScope } from "./admin-authorization.ts";
import { sha256 } from "./session.ts";

interface Account { id: number; username: string; password_hash: string }
interface Factor { credential_id: string; public_key: string; counter: number }
export function bootstrapScope(user: Account): AdminGrantScope {
  return { purpose: "initialize", actor: String(user.id), targetUserId: user.id, version: 1, context: "initial-enrollment", actionDigest: sha256(user.password_hash) };
}
export async function adminLoginFactor(tx: AsyncDatabase, user: Account, body: Record<string, unknown>) {
  const origin = new URL(env.publicOrigin).origin;
  const rpID = new URL(origin).hostname;
  const expected = { expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true };
  const factor = await tx.queryOne<Factor>("SELECT credential_id, public_key, counter FROM admin_factors WHERE user_id = ?", [user.id]);
  if (body.recovery) return (await import("./admin-recovery.ts")).passwordVerifiedRecovery(tx,user,body,factor?.credential_id);
  const initial = bootstrapScope(user);
  const scope: AdminGrantScope = { ...initial, purpose: "webauthn", context: factor?.credential_id ?? "registration" };
  const challenge = typeof body.challenge === "string" ? body.challenge : "";
  if (!factor) {
    const grant = typeof body.initializationToken === "string" ? body.initializationToken : "";
    const record = await tx.queryOne("SELECT 1 AS valid FROM admin_grants WHERE token_hash = ? AND scope_hash = ? AND expires_at > ?", [sha256(grant), scopeHash(initial), Math.floor(Date.now()/1000)]);
    if (!record) throw new ApiError(403, "admin_initialization_required", "需要有效的一次性管理员初始化凭据");
    scope.actionDigest = sha256(scope.actionDigest + ":" + sha256(grant));
    if (!body.registration) {
      const token = await issueAdminGrant(tx, scope);
      return { step: "register", options: await generateRegistrationOptions({ rpName: "Movra", rpID,
        userName: user.username, timeout: 300000, challenge: Buffer.from(token, "base64url"),
        authenticatorSelection: { userVerification: "required" } }) };
    }
    let proof;
    try {
      proof = await verifyRegistrationResponse({ ...expected, expectedChallenge: challenge, response: body.registration as RegistrationResponseJSON });
      await consumeAdminGrant(tx, scope, challenge);
      await consumeAdminGrant(tx, initial, grant);
    } catch { throw new ApiError(403, "admin_factor_invalid", "管理员注册验证未通过"); }
    if (!proof.verified || !proof.registrationInfo) throw new ApiError(403, "admin_factor_invalid", "管理员注册验证未通过");
    const key = proof.registrationInfo.credential;
    await tx.execute("INSERT INTO admin_factors (user_id, credential_id, public_key, counter) VALUES (?, ?, ?, ?)",
      [user.id, key.id, Buffer.from(key.publicKey).toString("base64url"), key.counter]);
    await tx.execute("DELETE FROM admin_recoveries WHERE user_id=?", [user.id]);
    await tx.execute("DELETE FROM sessions WHERE user_id = ?", [user.id]);
    return { step: "authenticate" };
  }
  if (!body.assertion) {
    const token = await issueAdminGrant(tx, scope);
    return { step: "authenticate", options: await generateAuthenticationOptions({ rpID, timeout: 300000, userVerification: "required",
      challenge: Buffer.from(token, "base64url"), allowCredentials: [{ id: factor.credential_id }] }) };
  }
  try {
    const assertion = body.assertion as AuthenticationResponseJSON;
    if (assertion.id !== factor.credential_id) throw new Error();
    const result = await verifyAuthenticationResponse({ ...expected, expectedChallenge: challenge, response: assertion,
      credential: { id: factor.credential_id, publicKey: Buffer.from(factor.public_key,"base64url"), counter: Number(factor.counter) } });
    if (!result.verified) throw new Error();
    await consumeAdminGrant(tx, scope, challenge);
    await tx.execute("UPDATE admin_factors SET counter = ? WHERE user_id = ?", [result.authenticationInfo.newCounter, user.id]);
  } catch { throw new ApiError(403, "admin_factor_invalid", "管理员二次认证未通过"); }
  return null;
}

/** 与撤销事务锁同一用户行，使受保护写入和撤销按提交顺序生效。 */
export async function liveAdminSession(tx: AsyncDatabase, req: import("fastify").FastifyRequest) {
    const userId = req.user!.id;
    const account = await tx.queryOne<{role:string; status:string}>("SELECT role,status FROM users WHERE id = ?", [userId], {lock:"update"});
    // Serialize writes with logout and removal of this session, including on PostgreSQL.
    const session = await tx.queryOne<{id:string}>(`SELECT s.id FROM sessions s
      WHERE s.user_id=? AND s.token_hash=? AND s.expires_at>?
        AND EXISTS (SELECT 1 FROM admin_verified_sessions v WHERE v.session_id=s.id)`,
      [userId, sha256(req.sessionToken!), Math.floor(Date.now()/1000)], {lock:"update"});
    if (account?.role !== "admin" || account.status !== "active" || !session) throw new ApiError(403,"admin_session_invalid","管理员授权已失效");
    return session;
}

/** 在受保护业务处理器之前复查当前会话、因子与一次性请求授权。 */
export async function adminWriteProof(req: import("fastify").FastifyRequest) {
  const { transaction } = await import("../dal/index.ts");
  return transaction(async tx => {
    const userId = req.user!.id;
    // 使用同一账号行锁序列化登录、恢复和重新认证。
    const session = await liveAdminSession(tx, req);
    const factor = await tx.queryOne<Factor>("SELECT credential_id, public_key, counter FROM admin_factors WHERE user_id = ?", [userId]);
    if (!factor) throw new ApiError(403,"admin_session_invalid","管理员授权已失效");
    const digest = sha256(JSON.stringify([req.method,req.url,req.headers["content-type"] ?? "",req.headers["idempotency-key"] ?? "",req.body ?? null]));
    const scope: AdminGrantScope = {purpose:"webauthn",actor:String(userId),targetUserId:userId,version:1,context:session.id,actionDigest:digest};
    const origin = new URL(env.publicOrigin), raw = req.headers["x-movra-admin-proof"];
    if (!raw) {
      const challenge = await issueAdminGrant(tx,scope);
      return generateAuthenticationOptions({rpID:origin.hostname,userVerification:"required",timeout:300000,challenge:Buffer.from(challenge,"base64url"),allowCredentials:[{id:factor.credential_id}]});
    }
    try {
      if (typeof raw !== "string") throw new Error();
      const {challenge, assertion} = JSON.parse(Buffer.from(raw,"base64url").toString("utf8"));
      if (typeof challenge !== "string" || assertion.id !== factor.credential_id) throw new Error();
      const result = await verifyAuthenticationResponse({response:assertion,expectedChallenge:challenge,expectedOrigin:origin.origin,expectedRPID:origin.hostname,requireUserVerification:true,credential:{id:factor.credential_id,publicKey:Buffer.from(factor.public_key,"base64url"),counter:Number(factor.counter)}});
      if(!result.verified) throw new Error();
      await consumeAdminGrant(tx,scope,challenge);
      await tx.execute("UPDATE admin_factors SET counter=? WHERE user_id=?", [result.authenticationInfo.newCounter,userId]);
    }catch{throw new ApiError(403,"admin_step_up_invalid","操作验证已失效，请重新认证")}
  });
}
