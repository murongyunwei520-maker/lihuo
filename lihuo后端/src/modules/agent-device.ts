import { createPublicKey, randomUUID, verify } from "node:crypto";
import bridgeTaskRoutes from "./bridge-tasks.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { now } from "../db.ts";
import { execute, queryOne, transaction } from "../dal/index.ts";
import { newToken, sessionIdOf, sha256 } from "../core/session.ts";
import { ApiError, asObject, ok, requireUser } from "../http/context.ts";

function denied(): never {
  throw new ApiError(403, "device_not_authorized", "设备或会话授权无效");
}

function encoded(value: unknown, bytes: number): string {
  if (typeof value !== "string" || value.length !== Math.ceil(bytes * 4 / 3) ||
      Buffer.from(value, "base64url").toString("base64url") !== value) {
    throw new ApiError(400, "invalid_device_input", "设备凭据格式错误");
  }
  return value;
}

async function currentSession(req: FastifyRequest): Promise<string> {
  return (req.sessionToken && await sessionIdOf(req.sessionToken)) || denied();
}

// Only the device receives the binding secret, directly over authenticated TLS.
export async function activeDeviceBinding(secret: string) {
  return queryOne<{ device_id: string; binding_id: string; user_id: number; session_id: string }>(
    `SELECT d.id AS device_id, b.id AS binding_id, s.user_id, s.id AS session_id
       FROM agent_device_bindings b JOIN agent_devices d ON d.id=b.device_id
       JOIN sessions s ON s.id=b.session_id AND s.user_id=d.user_id JOIN users u ON u.id=s.user_id
      WHERE b.secret_hash=? AND d.revoked_at IS NULL AND s.expires_at>? AND u.status='active' AND u.deleted_at IS NULL AND (u.role <> 'admin' OR EXISTS (SELECT 1 FROM admin_verified_sessions v WHERE v.session_id=s.id))`,
    [sha256(secret), now()]);
}

export default async function deviceRoutes(app: FastifyInstance) {
  await app.register(bridgeTaskRoutes);
  app.post("/api/agent-devices/challenges", { preHandler: requireUser }, async (req, reply) => {
    const session = await currentSession(req);
    const publicKey = encoded(asObject(req.body).publicKey, 32);
    const nonce = newToken();
    await execute(`INSERT INTO agent_device_challenges(session_id,nonce,public_key,expires_at) VALUES(?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET nonce=excluded.nonce, public_key=excluded.public_key, expires_at=excluded.expires_at`,
      [session, nonce, publicKey, now()+60]);
    reply.header("Cache-Control", "no-store");
    return ok(reply, { nonce, userId: req.user!.id });
  });

  app.post("/api/agent-devices/confirm", async (req, reply) => {
    const { nonce, signature, userId } = asObject(req.body);
    if (typeof nonce !== "string" || !Number.isSafeInteger(userId)) denied();
    const sig = Buffer.from(encoded(signature, 64), "base64url");
    const result = await transaction(async tx => {
      const row = await tx.queryOne<{ public_key: string; session_id: string }>(
        `SELECT c.public_key,c.session_id FROM agent_device_challenges c JOIN sessions s ON s.id=c.session_id
         JOIN users u ON u.id=s.user_id WHERE c.nonce=? AND s.user_id=? AND c.expires_at>? AND s.expires_at>?
         AND u.status='active' AND u.deleted_at IS NULL AND (u.role <> 'admin' OR EXISTS (SELECT 1 FROM admin_verified_sessions v WHERE v.session_id=s.id))`, [nonce,userId,now(),now()]);
      if (!row) denied();
      const key = createPublicKey({ key: {kty:"OKP",crv:"Ed25519",x:row.public_key}, format:"jwk" });
      if (!verify(null, Buffer.from(JSON.stringify(["movra-device-enrollment-v1",userId,nonce,row.public_key])),key,sig)) denied();
      if (!(await tx.execute("DELETE FROM agent_device_challenges WHERE nonce=? AND expires_at>?",[nonce,now()])).affectedRows) denied();
      await tx.execute("INSERT INTO agent_devices(id,public_key,user_id) VALUES(?,?,?) ON CONFLICT(public_key) DO NOTHING",
        [randomUUID(),row.public_key,userId]);
      const device = await tx.queryOne<{id:string}>("SELECT id FROM agent_devices WHERE public_key=? AND user_id=? AND revoked_at IS NULL",[row.public_key,userId]);
      if (!device) denied();
      const bindingId=randomUUID(), secret=newToken();
      await tx.execute("DELETE FROM agent_device_bindings WHERE device_id=? AND session_id=?",[device.id,row.session_id]);
      await tx.execute("INSERT INTO agent_device_bindings(id,device_id,session_id,secret_hash) VALUES(?,?,?,?)",
        [bindingId,device.id,row.session_id,sha256(secret)]);
      return {deviceId:device.id,bindingId,secret};
    });
    reply.header("Cache-Control", "no-store");
    return ok(reply,result);
  });

  app.get("/api/agent-devices/:id/binding", {preHandler:requireUser}, async (req,reply) => {
    const {id}=req.params as {id:string};
    const session=await currentSession(req);
    const row=await queryOne<{id:string}>(`SELECT b.id FROM agent_device_bindings b JOIN agent_devices d ON d.id=b.device_id
      WHERE d.id=? AND b.session_id=? AND d.user_id=? AND d.revoked_at IS NULL`,[id,session,req.user!.id]);
    if (!row) denied();
    reply.header("Cache-Control", "no-store");
    return ok(reply,{bindingId:row.id});
  });

  app.post("/api/agent-devices/:id/read-grants", {preHandler:requireUser}, async (req,reply) => {
    const {id}=req.params as {id:string};
    const {clientId,resource}=asObject(req.body);
    const origin=req.headers.origin;
    if (typeof origin !== "string" || typeof clientId !== "string" || !clientId ||
        typeof resource !== "string" || (resource !== "/events" && !/^http:[a-f0-9]{64}$/.test(resource) && !/^\/agent\/message-assets\/[a-f0-9]{64}\/[a-f0-9]{64}\.(?:gif|jpe?g|png|webp)$/.test(resource))) denied();
    const session=await currentSession(req);
    const grant=newToken();
    await transaction(async tx => {
      await tx.execute("DELETE FROM agent_read_grants WHERE expires_at<=?",[now()]);
      const inserted=await tx.execute(`INSERT INTO agent_read_grants(token_hash,binding_id,client_id,resource,origin,expires_at)
        SELECT ?,b.id,?,?,?,? FROM agent_device_bindings b JOIN agent_devices d ON d.id=b.device_id
        WHERE d.id=? AND b.session_id=? AND d.user_id=? AND d.revoked_at IS NULL`,[sha256(grant),clientId,resource,origin,now()+60,id,session,req.user!.id]);
      if (!inserted.affectedRows) denied();
    });
    reply.header("Cache-Control","no-store");
    return ok(reply,{grant});
  });

  app.post("/api/agent-devices/redeem", async (req,reply) => {
    const secret=req.headers.authorization;
    if (!secret?.startsWith("Bearer ")) denied();
    const binding=await activeDeviceBinding(secret.slice(7));
    if (!binding) denied();
    const {grant,clientId,resource,origin}=asObject(req.body);
    const ts=now();
    const used=await execute(`DELETE FROM agent_read_grants WHERE token_hash=? AND binding_id=? AND client_id=? AND resource=? AND origin=? AND expires_at>?
      AND EXISTS (SELECT 1 FROM agent_device_bindings b JOIN agent_devices d ON d.id=b.device_id
        JOIN sessions s ON s.id=b.session_id AND s.user_id=d.user_id JOIN users u ON u.id=s.user_id
        WHERE b.id=agent_read_grants.binding_id AND b.secret_hash=? AND d.revoked_at IS NULL
          AND s.expires_at>? AND u.status='active' AND u.deleted_at IS NULL AND (u.role <> 'admin' OR EXISTS (SELECT 1 FROM admin_verified_sessions v WHERE v.session_id=s.id)))`,
      [sha256(encoded(grant,32)),binding.binding_id,clientId,resource,origin,ts,sha256(secret.slice(7)),ts]);
    if (!used.affectedRows) denied();
    reply.header("Cache-Control","no-store");
    return ok(reply,{deviceId:binding.device_id,userId:binding.user_id,bindingId:binding.binding_id});
  });

  app.post("/api/agent-devices/check", async (req,reply) => {
    const bearer = req.headers.authorization;
    if (!bearer?.startsWith("Bearer ")) denied();
    const row = await activeDeviceBinding(bearer.slice(7));
    if (!row) denied();
    reply.header("Cache-Control", "no-store");
    return ok(reply,{deviceId:row.device_id,bindingId:row.binding_id,userId:row.user_id});
  });

  app.delete("/api/agent-devices/:id", {preHandler:requireUser}, async (req,reply) => {
    const {id}=req.params as {id:string};
    if (!(await execute("UPDATE agent_devices SET revoked_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL",
      [now(),id,req.user!.id])).affectedRows) denied();
    return ok(reply,{revoked:true});
  });
}

