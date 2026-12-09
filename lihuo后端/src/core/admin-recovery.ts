import type { FastifyInstance } from "fastify";
import { generateAuthenticationOptions, verifyAuthenticationResponse, type AuthenticationResponseJSON } from "@simplewebauthn/server";
import { transaction } from "../dal/index.ts";
import type { AsyncDatabase } from "../dal/types.ts";
import { env } from "../env.ts";
import { ApiError, asObject, ok } from "../http/context.ts";
import { bootstrapScope } from "./admin-login-factor.ts";
import { consumeAdminGrant, issueAdminGrant, type AdminGrantScope } from "./admin-authorization.ts";
import { recoveryApprover } from "./platform-owner.ts";
import { newToken, sha256 } from "./session.ts";

const now = () => Math.floor(Date.now() / 1000);
interface Account { id:number; username:string; password_hash:string }
interface Recovery {id:string; user_id:number; claim_hash:string; factor_id:string; approval_key:string|null;owner_hash:string|null; approved_at:number|null}
async function ownerFor(row:Recovery,credential:string) {
  try {return await recoveryApprover(process.env.LIHUO_PLATFORM_OWNER_DIRECTORY ?? "", row.user_id, row.user_id, credential)}
  catch {throw new ApiError(403,"independent_owner_required","需要独立的平台 Owner")}
}
async function record(tx:AsyncDatabase, id:number, action:string, requestId:string, owner?:{issuer:string;subject:string}){
  await tx.execute("INSERT INTO audit_logs (user_id,action,target,detail,created_at) VALUES (?,?,?,?,?)",[id,action,"user:"+id,JSON.stringify({requestId,owner:owner && [owner.issuer,owner.subject]}),now()]);
}
export async function passwordVerifiedRecovery(tx:AsyncDatabase,user:Account,body:Record<string,unknown>,factorId?:string){
  if (body.recovery === "request") {
    const prior = await tx.queryOne<{factor_id:string}>("SELECT factor_id FROM admin_recoveries WHERE user_id=? AND approved_at IS NOT NULL",[user.id]);
    if (!factorId && !prior) throw new ApiError(409,"not_enrolled","首次绑定请使用初始化凭据");
    const requestId=newToken(), claimSecret=newToken();
    await tx.execute("INSERT INTO admin_recoveries(id,user_id,claim_hash,factor_id) VALUES(?,?,?,?)",[requestId,user.id,sha256(claimSecret),factorId ?? prior!.factor_id]);
    await record(tx,user.id,"admin.recovery.request",requestId);
    return {step:"recovery",requestId,claimSecret};
  }
  if (body.recovery !== "claim") throw new ApiError(400,"invalid_recovery","无效恢复动作");
  const row=await tx.queryOne<Recovery>("SELECT * FROM admin_recoveries WHERE id=? AND user_id=? AND claim_hash=?",[body.requestId,user.id,sha256(String(body.claimSecret))],{lock:"update"});
  if(!row) throw new ApiError(403,"invalid_recovery","恢复凭据无效");
  if(!row.approved_at) throw new ApiError(409,"recovery_pending","等待独立 Owner 审批");
  if(Number(row.approved_at)+900<=now() || !row.approval_key || factorId) throw new ApiError(403,"approval_invalid","请重新申请");
  const owner=await ownerFor(row,row.approval_key);
  if(sha256(JSON.stringify(owner))!==row.owner_hash) throw new ApiError(403,"approval_invalid","Owner 授权已变更");
  const token=await issueAdminGrant(tx,bootstrapScope(user));
  // 保留已冻结的身份锚点，过期或丢失绑定票时可以重新申请独立审批。
  await tx.execute("UPDATE admin_recoveries SET claim_hash=? WHERE id=?",[sha256(newToken()),row.id]);
  await record(tx,user.id,"admin.recovery.claim",row.id,owner);
  return {step:"register",initializationToken:token};
}
export function registerRecoveryApproval(app:FastifyInstance) {
  app.post("/api/auth/admin-recovery/approval",async(req,reply)=>{
    reply.header("Cache-Control", "no-store");
    const body=asObject(req.body);
    const result=await transaction(async tx=>{
      const found=await tx.queryOne<{user_id:number}>("SELECT user_id FROM admin_recoveries WHERE id=?",[body.requestId]);
      if(!found) throw new ApiError(403,"invalid_recovery","恢复凭据无效");
      const user=await tx.queryOne<{username:string;role:string;status:string}>("SELECT username,role,status FROM users WHERE id=? AND deleted_at IS NULL",[found.user_id],{lock:"update"});
      const row=await tx.queryOne<Recovery>("SELECT * FROM admin_recoveries WHERE id=? AND user_id=?",[body.requestId,found.user_id],{lock:"update"});
      if(!row || row.approved_at || user?.role!=="admin" || user.status!=="active")throw new ApiError(403,"invalid_recovery","恢复凭据无效");
      const factor = await tx.queryOne<{credential_id:string}>("SELECT credential_id FROM admin_factors WHERE user_id=?", [row.user_id]);
      if (factor && factor.credential_id !== row.factor_id) throw new ApiError(403,"invalid_recovery","管理员因子已变更");
      const owner=await ownerFor(row,String(body.credentialId)),digest=sha256(JSON.stringify(owner));
      const scope:AdminGrantScope={purpose:"webauthn",actor:digest,context:row.id,targetUserId:row.user_id,version:1,actionDigest:sha256("approve:"+row.factor_id)};
      const origin=new URL(env.publicOrigin);
      if (!Object.hasOwn(body, "assertion")) {
        const challenge=await issueAdminGrant(tx,scope);
        return {requestId:row.id,target:user.username,targetUserId:row.user_id,options:await generateAuthenticationOptions({rpID:origin.hostname,userVerification:"required",timeout:300000,allowCredentials:[{id:owner.credentialId}],challenge:Buffer.from(challenge,"base64url")})};
      }
      await tx.execute("INSERT INTO admin_owner_counters(credential_id,counter) VALUES(?,0) ON CONFLICT(credential_id) DO NOTHING",[owner.credentialId]);
      const current=await tx.queryOne<{counter:number}>("SELECT counter FROM admin_owner_counters WHERE credential_id=?",[owner.credentialId],{lock:"update"});
      try{
        const assertion=asObject(body.assertion) as unknown as AuthenticationResponseJSON;
        if(assertion.id!==owner.credentialId)throw new Error();
        const result=await verifyAuthenticationResponse({response:assertion,expectedOrigin:origin.origin,expectedRPID:origin.hostname,expectedChallenge:String(body.challenge),requireUserVerification:true,credential:{id:owner.credentialId,publicKey:Buffer.from(owner.publicKey,"base64url"),counter:Number(current!.counter)}});
        if(!result.verified)throw new Error();
        await consumeAdminGrant(tx,scope,String(body.challenge));
        await tx.execute("UPDATE admin_owner_counters SET counter=? WHERE credential_id=?",[result.authenticationInfo.newCounter,owner.credentialId]);
      }catch{throw new ApiError(403,"owner_assertion_invalid","Owner 验证未通过")}
      await tx.execute("DELETE FROM admin_recoveries WHERE user_id=? AND id<>?",[row.user_id,row.id]);
      await tx.execute("UPDATE admin_recoveries SET approval_key=?,owner_hash=?,approved_at=? WHERE id=?",[owner.credentialId,digest,now(),row.id]);
      await tx.execute("DELETE FROM admin_factors WHERE user_id=?",[row.user_id]);
      await tx.execute("DELETE FROM admin_grants WHERE user_id=?",[row.user_id]);
      await tx.execute("DELETE FROM sessions WHERE user_id=?",[row.user_id]);
      await tx.execute("UPDATE agent_devices SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL",[now(),row.user_id]);
      await tx.execute("UPDATE password_resets SET used_at=? WHERE user_id=? AND used_at IS NULL",[now(),row.user_id]);
      await tx.execute("UPDATE email_verifications SET used_at=? WHERE user_id=? AND used_at IS NULL",[now(),row.user_id]);
      await record(tx,row.user_id,"admin.recovery.approve",row.id,owner);
      return {approved:true};
    });
    return ok(reply,result,"options" in result ? 202 : 200);
  });
}
