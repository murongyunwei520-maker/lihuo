import { createPublicKey, verify } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";

import { newId, newToken, sha256 } from "../core/session.ts";
import { transaction, type AsyncDatabase } from "../dal/index.ts";
import { now } from "../db.ts";
import { env } from "../env.ts";
import { ApiError, asObject, asString, ok, pageOf, requireUser } from "../http/context.ts";
import { LEASE_SECONDS } from "./tasks.ts";

const webOperations = new Set(["upload", "create", "status", "file", "cancel", "upgrade-options",
  "upgrade-submit", "upgrade-status", "upgrade-resume", "upgrade-file"]);
const workerOperations = new Set(["start", "heartbeat", "deliver", "fail",
  "upgrade-heartbeat", "upgrade-deliver", "upgrade-fail"]);
const digest = /^[0-9a-f]{64}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

function denied(): never {
  throw new ApiError(403, "bridge_not_authorized", "桥接任务授权已失效或不适用于本次操作");
}

interface Binding {
  binding_id: string;
  user_id: number;
  device_id: string;
  public_key: string;
}
interface Task extends Binding {
  id: string;
  project_id: string;
  status: string;
  lease_token: number;
  lease_until: number | null;
}

// The transaction holds the session, device, binding, project and task rows through redemption.
const bindingJoin = ` FROM agent_device_bindings b JOIN agent_devices d ON d.id=b.device_id
  JOIN sessions s ON s.id=b.session_id AND s.user_id=d.user_id JOIN users u ON u.id=s.user_id`;
const activeBinding = `d.revoked_at IS NULL AND s.expires_at>? AND u.status='active' AND u.deleted_at IS NULL
  AND (u.role<>'admin' OR EXISTS (SELECT 1 FROM admin_verified_sessions v WHERE v.session_id=s.id))`;
const subject = "b.id AS binding_id,d.id AS device_id,d.public_key,s.user_id";
const taskJoin = `${bindingJoin} JOIN bridge_task_bindings x ON x.binding_id=b.id
  JOIN tasks t ON t.id=x.task_id AND t.user_id=s.user_id AND t.lease_owner=b.id AND t.type='local_bridge'
  JOIN projects p ON p.user_id=t.user_id AND p.id=t.project_id AND p.deleted_at IS NULL`;
const selectTask = `SELECT ${subject},t.id,t.project_id,t.status,t.lease_until,t.lease_token ${taskJoin}`;

function sessionHash(req: FastifyRequest) {
  return req.sessionToken ? sha256(req.sessionToken) : denied();
}
function bearerHash(req: FastifyRequest) {
  const value = req.headers.authorization;
  if (!value?.startsWith("Bearer ") || !tokenPattern.test(value.slice(7))) denied();
  return sha256(value.slice(7));
}
function shape(row: Task) {
  return {taskId:row.id,localJobId:row.id,projectId:row.project_id,deviceId:row.device_id,
    userId:row.user_id,bindingId:row.binding_id,leaseToken:row.lease_token,status:row.status==="running" && Number(row.lease_until)<=now()?"lease_expired":row.status};
}
function allowed(row: Task, operation: string) {
  const running = row.status === "running" && Number(row.lease_until) > now();
  switch (operation) {
    case "upload": case "create": return row.status === "bridge_registered";
    case "start": return row.status === "bridge_queued";
    case "heartbeat": case "deliver": return running;
    case "fail": return running || row.status === "bridge_queued";
    case "cancel": return running || ["bridge_registered","bridge_queued"].includes(row.status);
    case "status": return true;
    default: return row.status === "succeeded";
  }
}
function readWebAction(body: Record<string, unknown>) {
  if (typeof body.operation !== "string" || !webOperations.has(body.operation) ||
      typeof body.resource !== "string" || !digest.test(body.resource)) denied();
  return {operation:body.operation,resource:body.resource};
}

export default async function bridgeTaskRoutes(app: FastifyInstance) {
  app.addHook("onSend", async (_req, reply) => {reply.header("Cache-Control", "no-store");});

  app.post("/api/bridge-tasks", {preHandler:requireUser}, async (req,reply) => {
    const input = asObject(req.body);
    const projectId = asString(input.projectId,"projectId",{max:64});
    const deviceId = asString(input.deviceId,"deviceId",{max:36});
    const requestId = asString(input.requestId,"requestId",{max:env.idempotency.keyMaxLength});
    const data = await transaction(async tx => {
      const owner = await tx.queryOne<Binding>(`SELECT ${subject} ${bindingJoin}
        JOIN projects p ON p.user_id=s.user_id AND p.id=? AND p.deleted_at IS NULL
        WHERE d.id=? AND s.token_hash=? AND ${activeBinding}`,
        [projectId,deviceId,sessionHash(req),now()],{lock:"update"});
      if (!owner) denied();
      const existing = await tx.queryOne<Task>(`${selectTask} WHERE b.id=? AND x.request_id=?`,
        [owner.binding_id,requestId]);
      if (existing) {
        if (existing.project_id!==projectId) denied();
        return shape(existing);
      }
      const id = newId("t_"), ts=now();
      await tx.execute(`INSERT INTO tasks(id,user_id,project_id,type,model,status,lease_owner,lease_token,created_at)
        VALUES(?,?,?,'local_bridge','local_bridge','bridge_registered',?,1,?)`,[id,owner.user_id,projectId,owner.binding_id,ts]);
      await tx.execute("INSERT INTO bridge_task_bindings(task_id,binding_id,request_id) VALUES(?,?,?)",
        [id,owner.binding_id,requestId]);
      return shape({...owner,id,project_id:projectId,lease_token:1,lease_until:null,status:"bridge_registered"});
    });
    return ok(reply,data);
  });

  app.get("/api/bridge-tasks",{preHandler:requireUser},async (req,reply) => {
    const query=asObject(req.query);
    const {page,limit,offset}=pageOf(query,30,100);
    const filter=` WHERE d.id=? AND p.id=? AND s.token_hash=? AND ${activeBinding}`;
    const args=[asString(query.deviceId,"deviceId",{max:36}),asString(query.projectId,"projectId",{max:64}),sessionHash(req),now()];
    const data=await transaction(async tx=>{
      const count=await tx.queryOne<{n:number}>(`SELECT COUNT(*) AS n ${taskJoin}${filter}`,args);
      const rows=await tx.queryAll<Task>(`${selectTask}${filter} ORDER BY t.created_at DESC,t.id LIMIT ? OFFSET ?`,[...args,limit,offset]);
      return {items:rows.map(shape),page,limit,total:Number(count?.n??0)};
    });
    return ok(reply,data);
  });

  app.post("/api/bridge-tasks/:id/grants",{preHandler:requireUser},async (req,reply) => {
    const {id}=req.params as {id:string};
    const {operation,resource}=readWebAction(asObject(req.body));
    const grant=newToken();
    await transaction(async tx=>{
      const row=await tx.queryOne<Task>(`${selectTask} WHERE t.id=? AND s.token_hash=? AND ${activeBinding}`,
        [id,sessionHash(req),now()],{lock:"update"});
      if (!row || !allowed(row,operation)) denied();
      const expires=row.status==="running" && operation!=="status"?Math.min(now()+60,Number(row.lease_until)):now()+60;
      await tx.execute("DELETE FROM bridge_action_grants WHERE expires_at<=?",[now()]);
      await tx.execute("INSERT INTO bridge_action_grants(token_hash,task_id,lease_token,operation,resource,expires_at) VALUES(?,?,?,?,?,?)",
        [sha256(grant),id,row.lease_token,operation,resource,expires]);
    });
    return ok(reply,{grant});
  });

  for (const stage of ["challenges","redeem"] as const) {
    app.post(`/api/bridge-tasks/:id/${stage}`,async (req,reply) => {
      const {id}=req.params as {id:string};
      const body=asObject(req.body);
      const credential=bearerHash(req);
      const result=await transaction(async tx=>{
        const row=await tx.queryOne<Task>(`${selectTask} WHERE t.id=? AND b.secret_hash=? AND ${activeBinding}`,
          [id,credential,now()],{lock:"update"});
        if (!row) denied();
        const {operation,resource,grant="",nonce,signature,childId,childLeaseToken}=body;
        if (typeof operation!=="string" || typeof resource!=="string" || !allowed(row,operation)) denied();
        const isWeb=webOperations.has(operation);
        const childWork=operation==="upgrade-heartbeat" || operation==="upgrade-deliver" || operation==="upgrade-fail";
        const childAdmission=operation==="upgrade-submit" || operation==="upgrade-resume";
        const childRead=operation==="upgrade-status" || operation==="upgrade-file";
        const childById=childAdmission || childRead;
        const grantArgs:unknown[]=[sha256(typeof grant==="string"?grant:""),id,row.lease_token,operation,resource];
        const validGrant="token_hash=? AND task_id=? AND lease_token=? AND operation=? AND resource=? AND expires_at>?";
        if (isWeb) {
          if (typeof grant!=="string" || !tokenPattern.test(grant) || !digest.test(resource) ||
              !await tx.queryOne(`SELECT token_hash FROM bridge_action_grants WHERE ${validGrant}`,[...grantArgs,now()])) denied();
        } else if (!workerOperations.has(operation) || grant!=="" || body.leaseToken!==row.lease_token ||
            (childWork?!digest.test(resource):resource!==id)) denied();

        if ((stage==="redeem" || body.leaseToken!==undefined) && body.leaseToken!==row.lease_token) denied();
        if (childById && (typeof childId!=="string" || !digest.test(childId))) denied();
        const child=(childById || childWork) ? await tx.queryOne<{status:string;token:number;lease_until:number|null}>(
          "SELECT status,token,lease_until FROM bridge_child_leases WHERE task_id=? AND child_id=?",
          [id,childById?childId:resource],{lock:"update"}) : undefined;
        if (childWork && (!child || child.token!==childLeaseToken || child.status!=="running" || Number(child.lease_until)<=now())) denied();
        if (childRead && (!child || (operation==="upgrade-file" && child.status!=="succeeded"))) denied();
        if (operation==="upgrade-submit" && child) denied();
        if (operation==="upgrade-resume" && (!child || child.status==="succeeded" || Number(child.lease_until)>now())) denied();

        const signedAction=(challenge:string) => JSON.stringify(["movra-bridge-action-v1",id,row.lease_token,operation,resource,grant,challenge,
          ...(childById?[childId]:childWork?[childLeaseToken]:[])]);
        if (stage==="challenges") {
          const value=newToken();
          const expires=Math.min(now()+60,row.status==="running" && operation!=="status"?Number(row.lease_until):Infinity,childWork?Number(child!.lease_until):Infinity);
          await tx.execute("DELETE FROM bridge_action_challenges WHERE expires_at<=?",[now()]);
          await tx.execute("INSERT INTO bridge_action_challenges(nonce_hash,task_id,action_hash,expires_at) VALUES(?,?,?,?)",
            [sha256(value),id,sha256(signedAction(value)),expires]);
          return {nonce:value,leaseToken:row.lease_token};
        }
        if(typeof nonce!=="string" || !tokenPattern.test(nonce) || typeof signature!=="string" || !/^[A-Za-z0-9_-]{86}$/.test(signature)) denied();
        const message=signedAction(nonce);
        const key=createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:row.public_key},format:"jwk"});
        if (!verify(null,Buffer.from(message),key,Buffer.from(signature,"base64url"))) denied();
        if (!(await tx.execute("DELETE FROM bridge_action_challenges WHERE nonce_hash=? AND task_id=? AND action_hash=? AND expires_at>?",
          [sha256(nonce),id,sha256(message),now()])).affectedRows) denied();
        if (isWeb && !(await tx.execute(`DELETE FROM bridge_action_grants WHERE ${validGrant}`,[...grantArgs,now()])).affectedRows) denied();
        const ts=now();
        if (!allowed(row,operation)) denied();
        if (childAdmission) {
          const token=(child?.token??0)+1;
          await tx.execute(`INSERT INTO bridge_child_leases(task_id,child_id,token,status,lease_until) VALUES(?,?,?,'running',?)
            ON CONFLICT(task_id,child_id) DO UPDATE SET token=excluded.token,status=excluded.status,lease_until=excluded.lease_until`,
            [id,childId,token,ts+LEASE_SECONDS]);
          return {...shape(row),childLeaseToken:token};
        }
        if (childWork) {
          const state=operation==="upgrade-deliver"?"succeeded":operation==="upgrade-fail"?"failed":"running";
          const updated=await tx.execute(`UPDATE bridge_child_leases SET status=?,lease_until=?
            WHERE task_id=? AND child_id=? AND status='running' AND token=? AND lease_until>?`,
            [state,state==="running"?ts+LEASE_SECONDS:null,id,resource,childLeaseToken,ts]);
          if (!updated.affectedRows) denied();
        } else {
          await advance(tx,row,operation,ts);
        }
        return shape(row);
      });
      return ok(reply,result);
    });
  }
}

async function advance(tx:AsyncDatabase,row:Task,op:string,ts:number) {
  const states:Record<string,string>={create:"bridge_queued",start:"running",heartbeat:"running",deliver:"succeeded",fail:"failed",cancel:"canceled"};
  const state=states[op];
  if (!state) return;
  const updated=await tx.execute(`UPDATE tasks SET status=?,lease_token=?,lease_until=?,lease_heartbeat_at=?,started_at=COALESCE(started_at,?),finished_at=?
    WHERE id=? AND type='local_bridge' AND lease_owner=? AND lease_token=? AND status=?
    AND (status<>'running' OR lease_until>?)`,[state,op==="start"?row.lease_token+1:row.lease_token,state==="running"?ts+LEASE_SECONDS:null,ts,op==="start"?ts:null,
    ["succeeded","failed","canceled"].includes(state)?ts:null,row.id,row.binding_id,row.lease_token,row.status,ts]);
  if (!updated.affectedRows) denied();
  if (op==="start") row.lease_token++;
  row.status=state;
}

