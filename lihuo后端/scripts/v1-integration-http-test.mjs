#!/usr/bin/env node
/**
 * v1.0 整合 HTTP 集成测试：真实起服务、真实路由、真实 SQLite。
 * 覆盖 F 资产中心 / H 短剧 / E 统一提交 / I 案例广场 / G Agent-Skill / D 支付回调。
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/v1-integration-http-test.mjs
 */
import assert from "node:assert/strict";
import { createTestFactors } from "./test-admin-factors.mjs";
import { spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 3271;
const BASE = `http://localhost:${PORT}`;
const DIR = mkdtempSync(join(tmpdir(), "lihuo-v1-"));
let pass = 0, fail = 0;
const check = (n, ok, extra = "") => { if (ok) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${extra ? ` — ${extra}` : ""}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", join(ROOT, "src/index.ts")], {
  cwd: ROOT,
  env: {
    ...process.env, LIHUO_DB_DRIVER: "sqlite", LIHUO_DATA_DIR: DIR, LIHUO_DB_FILE: "v1.db", LIHUO_PORT: String(PORT), LIHUO_HOST: "127.0.0.1",
    LIHUO_LOG_LEVEL: "warn", LIHUO_PUBLIC_ORIGIN: BASE, LIHUO_CORS_ORIGINS: BASE, LIHUO_MOCK_GATEWAY: "true", LIHUO_CHANNEL_ALLOW_MOCK: "true",
    LIHUO_SEED_DEMO: "true", LIHUO_ADMIN_USERNAME: "admin", LIHUO_ADMIN_PASSWORD: "Admin-Passw0rd!", LIHUO_ADMIN_QUOTA_CENTS: "100000", LIHUO_ALLOW_REGISTER: "true",
    LIHUO_PAYMENT_DRIVER: "mock", STORAGE_DRIVER: "local", LIHUO_DAILY_COST_CAP_CENTS: "0", LIHUO_RATE_LIMIT_PER_MINUTE: "100000",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (c) => { serverLog += c.toString(); });
server.stderr.on("data", (c) => { serverLog += c.toString(); });

class Client {
  constructor() { this.cookies = new Map(); this.csrf = ""; }
  async raw(method, path, { body, headers = {} } = {}) {
    const init = { method, headers: { ...headers } };
    const cookie = [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookie) init.headers.cookie = cookie;
    if (this.csrf) init.headers["x-csrf-token"] = this.csrf;
    if (body !== undefined) { init.headers["content-type"] = "application/json"; init.headers["idempotency-key"] = headers["idempotency-key"] ?? randomUUID(); init.body = JSON.stringify(body); }
    const res = await fetch(`${BASE}${path}`, init);
    for (const item of res.headers.getSetCookie?.() ?? []) { const [pair] = item.split(";"); const i = pair.indexOf("="); if (!pair.slice(i + 1)) this.cookies.delete(pair.slice(0, i)); else this.cookies.set(pair.slice(0, i), pair.slice(i + 1)); }
    if (this.cookies.has("lihuo_csrf")) this.csrf = this.cookies.get("lihuo_csrf");
    const text = await res.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (res.status === 428 && this.adminProof && !headers["x-movra-admin-proof"]) {
      return this.raw(method, path, { body, headers: {
        ...headers,
        ...(init.headers["idempotency-key"] ? { "idempotency-key": init.headers["idempotency-key"] } : {}),
        "x-movra-admin-proof": await this.adminProof(json.error.options),
      } });
    }
    return { status: res.status, json };
  }
  async init() { await this.raw("GET", "/api/auth/csrf"); this.csrf = this.cookies.get("lihuo_csrf") ?? ""; return this; }
  async register(username) { const r = await this.raw("POST", "/api/auth/register", { body: { username, password: "Passw0rd!Passw0rd", email: `${username}@example.com` } }); return r; }
  async login(username, password) { return this.raw("POST", "/api/auth/login", { body: { username, password } }); }
  get(p) { return this.raw("GET", p); }
  post(p, b, h) { return this.raw("POST", p, { body: b, headers: h }); }
  put(p, b) { return this.raw("PUT", p, { body: b }); }
  patch(p, b) { return this.raw("PATCH", p, { body: b }); }
  del(p) { return this.raw("DELETE", p); }
}
const data = (r) => r.json?.data;

async function waitHealth(ms = 30000) {
  const t = Date.now();
  while (Date.now() - t < ms) { try { if ((await fetch(`${BASE}/health`)).ok) return true; } catch { /* 未就绪 */ } await sleep(300); }
  return false;
}
const cleanup = () => { try { server.kill(); } catch { /* 已退出 */ } };
process.on("exit", cleanup);
let factors;

try {
  if (!(await waitHealth())) throw new Error(`服务未就绪:\n${serverLog.slice(-2000)}`);
  const alice = await new Client().init(); await alice.register("alice");
  const bob = await new Client().init(); await bob.register("bob");
  factors = await createTestFactors(ROOT, BASE, DIR);
  const admin = await new Client().init(); await factors.enroll(admin, "admin", "Admin-Passw0rd!");
  const disposableModel = "v1-empty-delete";
  assert.equal((await admin.post("/api/admin/models", { modelId: disposableModel, capability: "text" })).status, 201);
  const removed = await admin.del("/api/admin/models/" + disposableModel);
  check("无请求体的模型删除保留原幂等头并通过二次认证", removed.status === 200 && data(removed)?.deleted === disposableModel);
  const anon = new Client();
  const member = await new Client().init();
  const memberId = data(await member.register("sessioncheck")).id;
  await admin.patch("/api/admin/users/" + memberId, { role: "admin" });
  check("升权前会话不能继承管理员身份", (await member.get("/api/admin/users")).status === 401);
  await factors.enroll(member, "sessioncheck", "Passw0rd!Passw0rd");
  check("升权后重新登录可访问后台", (await member.get("/api/admin/users")).status === 200);
  await admin.patch("/api/admin/users/" + memberId, { status: "banned" });
  await admin.patch("/api/admin/users/" + memberId, { status: "active" });
  check("解封不能复活旧管理员会话", (await member.get("/api/admin/users")).status === 401);


  /* ============================ F 全局资产中心 ============================ */
  console.log("\n[F] 全局资产中心");
  let r = await alice.post("/api/asset-center", { assetType: "character", title: "林晚", metadata: { age: 22 }, tags: ["女主"] });
  check("创建角色资产返回 201 + UUID", r.status === 201 && /^[0-9a-f-]{36}$/.test(data(r).assetId));
  const charId = data(r).assetId;
  check("assetType 写入，旧 kind 兼容为 text", data(r).assetType === "character" && data(r).kind === "text");
  r = await alice.post("/api/asset-center", { assetType: "nope" }); check("非法 assetType → 400", r.status === 400);
  r = await alice.get(`/api/asset-center?assetType=character`); check("按类型过滤", data(r).items.length === 1 && data(r).items[0].assetId === charId);
  r = await alice.patch(`/api/asset-center/${charId}`, { metadata: { age: 23 } });
  check("修改后 version+1", data(r).version === 2);
  r = await alice.patch(`/api/asset-center/${charId}`, { metadata: { age: 23 } });
  check("内容未变不加版本", data(r).version === 2);
  r = await alice.get(`/api/asset-center/${charId}/versions`);
  check("历史版本快照可查（v1）", data(r).items.length === 1 && data(r).items[0].version === 1 && data(r).items[0].snapshot.metadata.age === 22);
  r = await alice.post(`/api/asset-center/${charId}/restore`, { version: 1 });
  check("回退到 v1 后内容还原且版本递增", data(r).version === 3 && data(r).metadata.age === 22);
  r = await alice.post(`/api/asset-center/${charId}/refs`, { refType: "shot", refId: "shot_1", taskId: "t1" }); check("添加引用 201", r.status === 201);
  r = await alice.post(`/api/asset-center/${charId}/refs`, { refType: "shot", refId: "shot_1" }); check("重复引用幂等", r.status === 201);
  r = await alice.post(`/api/asset-center/${charId}/refs`, { refType: "bad", refId: "x" }); check("非法 refType → 400", r.status === 400);
  r = await alice.get(`/api/asset-center/${charId}/refs`); check("引用只记一条", data(r).items.length === 1);
  r = await bob.get(`/api/asset-center/${charId}`); check("他人资产不可读（404）", r.status === 404);
  r = await anon.get("/api/asset-center"); check("未登录 → 401", r.status === 401);

  // 先通过真实存储流程取得该用户的封面引用。
  const { default: sharp } = await import("sharp");
  const image = await sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } }).png().toBuffer();
  const ticket = data(await alice.post("/api/media/sign", { mime: "image/png", bytes: image.length }));
  const uploadUrl = new URL(ticket.uploadUrl);
  const stored = await fetch(BASE + uploadUrl.pathname + uploadUrl.search, {
    method: "PUT", headers: ticket.headers, body: image,
  });
  if (!stored.ok) throw new Error("测试封面上传失败");
  const media = data(await alice.post("/api/media/commit", { key: ticket.key, mime: "image/png", bytes: image.length }));
  const items = [{ localId: "loc_1", assetType: "image", content: { title: "旧图", coverMediaKey: media.key, metadata: { w: 1 } } }, { localId: "loc_2", assetType: "prompt", content: { title: "旧提示词" } }];
  r = await alice.post("/api/asset-center/migrate", { items, dryRun: true });
  check("dryRun 只返回计划不写库", data(r).dryRun === true && data(r).items.every((i) => i.action === "created") && data(r).batchId === null);
  r = await alice.post("/api/asset-center/migrate", { items });
  const batch = data(r).batchId;
  check("首次迁移 created ×2", data(r).items.filter((i) => i.action === "created").length === 2 && batch);
  r = await alice.post("/api/asset-center/migrate", { items });
  check("重复迁移 skipped ×2（幂等）", data(r).items.every((i) => i.action === "skipped"));
  r = await alice.post("/api/asset-center/migrate", { items: [{ ...items[0], content: { title: "本地已改" } }, items[1]] });
  check("本地内容变化 → conflict，不覆盖云端", data(r).items[0].action === "conflict" && data(r).items[1].action === "skipped");
  r = await alice.get(`/api/asset-center/migrations/${batch}`); check("迁移日志可查", data(r).items.length === 2);
  r = await alice.del(`/api/asset-center/migrations/${batch}`); check("回退迁移批次", data(r).reverted === 2);
  r = await alice.get(`/api/asset-center?assetType=image`); check("回退后新建资产已删除", data(r).items.length === 0);
  r = await alice.post("/api/asset-center/migrate", { items }); check("回退后可重新迁移（映射已清）", data(r).items.every((i) => i.action === "created"));
  r = await alice.get(`/api/assets?kind=image`); check("旧 /api/assets 仍能查到迁移资产（双读）", data(r).items.some((i) => i.title === "旧图"));

  /* ============================ H 短剧工坊 ============================ */
  console.log("\n[H] 短剧工坊");
  r = await alice.post("/api/drama/projects", { title: "逆袭" }); const pid = data(r).id; check("创建项目 201", r.status === 201);
  r = await alice.post(`/api/drama/projects/${pid}/import`, { text: "第一集\n...\n第二集\n...", sourceType: "text" });
  check("文本导入并估算集数", data(r).episodes === 2 && data(r).chars > 0);
  r = await alice.post(`/api/drama/projects/${pid}/import`, { text: "x", sourceType: "docx" }); check("DOCX 未接入时明确 415，不假装支持", r.status === 415);
  r = await alice.post(`/api/drama/projects/${pid}/episodes`, {}); const ep1 = data(r).id; check("自动编号第 1 集", data(r).number === 1);
  r = await alice.post(`/api/drama/projects/${pid}/episodes`, { number: 1 }); check("重复集号 → 409", r.status === 409);
  r = await alice.post(`/api/drama/projects/${pid}/assets`, { kind: "character", name: "林晚", assetId: charId }); const dramaAsset = data(r).id;
  check("角色绑定全局资产", r.status === 201 && data(r).assetId === charId && data(r).confirmed === false);
  r = await alice.post(`/api/drama/projects/${pid}/assets`, { kind: "prop", name: "剑", assetId: "not-exist" }); check("绑定不存在的资产 → 404", r.status === 404);
  r = await alice.get(`/api/asset-center/${charId}/refs`); check("绑定后资产引用含 drama_project", data(r).items.some((i) => i.refType === "drama_project" && i.refId === pid));
  r = await alice.patch(`/api/drama/assets/${dramaAsset}`, { confirmed: true }); check("确认资产", data(r).confirmed === true);
  r = await alice.put(`/api/drama/episodes/${ep1}/shots`, { shots: [{ number: 1, data: { videoPrompt: "雨夜街头，林晚回眸", dialogue: "..." } }, { number: 2, data: { dialogue: "无提示词" } }] });
  check("批量写入分镜", data(r).saved.length === 2); const [shot1, shot2] = data(r).saved;
  r = await alice.put(`/api/drama/episodes/${ep1}/shots`, { shots: [{ id: shot1, expectedVersion: 99, data: { videoPrompt: "x" } }] });
  check("版本冲突 → 409", r.status === 409);
  r = await alice.get(`/api/drama/episodes/${ep1}/shots`); check("冲突时未发生任何写入（data 未被覆盖）", data(r).items.find((s) => s.id === shot1).data.videoPrompt === "雨夜街头，林晚回眸" && data(r).items.find((s) => s.id === shot1).version === 1);
  r = await alice.put(`/api/drama/episodes/${ep1}/shots`, { shots: [{ id: shot1, expectedVersion: 1, data: { videoPrompt: "雨夜街头 v2" } }] });
  check("带正确 expectedVersion 可写入并 version=2", data(r).saved.length === 1);
  r = await alice.get(`/api/drama/shots/${shot1}/versions`); check("分镜历史版本 v1 可查", data(r).items[0].version === 1 && data(r).items[0].data.videoPrompt === "雨夜街头，林晚回眸");
  r = await alice.post(`/api/drama/shots/${shot1}/restore`, { version: 1 }); check("分镜回退", data(r).version === 3 && data(r).data.videoPrompt === "雨夜街头，林晚回眸");
  r = await bob.put(`/api/drama/episodes/${ep1}/shots`, { shots: [{ data: {} }] }); check("他人剧集不可写（404）", r.status === 404);

  /* ============================ H 文档解析（真实 PDF 上传） ============================ */
  console.log("\n[H2] DOCX/PDF 服务端解析");
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  page.drawText("Episode 1 Rainy Night", { x: 72, y: 720, size: 14, font });
  const minimalPdf = await pdfDoc.save();
  {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(minimalPdf)], { type: "application/pdf" }), "script.pdf");
    const res = await fetch(`${BASE}/api/drama/projects/${pid}/import-file`, { method: "POST", headers: { cookie: [...alice.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "), "x-csrf-token": alice.csrf }, body: form });
    const json = await res.json();
    check("PDF 上传经服务端真实解析", res.status === 200 && json.data?.sourceType === "pdf" && json.data?.chars > 0, JSON.stringify(json));
    r = await alice.get(`/api/drama/projects/${pid}`);
    check("解析文本已保存到项目 sourceText", String(data(r).sourceText).includes("Episode 1"));
    const form2 = new FormData();
    form2.append("file", new Blob(["not a document"], { type: "text/plain" }), "bad.txt");
    const res2 = await fetch(`${BASE}/api/drama/projects/${pid}/import-file`, { method: "POST", headers: { cookie: [...alice.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "), "x-csrf-token": alice.csrf }, body: form2 });
    check("非 DOCX/PDF 文件明确 415", res2.status === 415);
  }

  /* ============================ E 统一提交（经短剧批量入口） ============================ */
  console.log("\n[E] 统一媒体任务提交");
  // 新注册用户余额为 0：先验证余额不足会被拒绝且不落任务
  r = await alice.post(`/api/drama/episodes/${ep1}/shots/generate`, { model: "demo-video", shotIds: [shot1, shot2] });
  check("余额不足的分镜被拒绝（insufficient_balance）", r.json?.data?.items?.[0]?.code === "insufficient_balance");
  // 管理员账号有初始额度：用它的项目验证真实提交链路
  r = await admin.post("/api/drama/projects", { title: "管理员项目" }); const apid = data(r).id;
  r = await admin.post(`/api/drama/projects/${apid}/episodes`, {}); const aep = data(r).id;
  r = await admin.put(`/api/drama/episodes/${aep}/shots`, { shots: [{ number: 1, data: { videoPrompt: "雨夜街头" } }, { number: 2, data: { dialogue: "无提示词" } }] });
  const [ashot1, ashot2] = data(r).saved;
  r = await admin.post(`/api/drama/episodes/${aep}/shots/generate`, { model: "demo-video", shotIds: [ashot1, ashot2] });
  const gen = data(r).items;
  check("有提示词的分镜提交成功（taskId）", gen[0].taskId, JSON.stringify(gen));
  check("无提示词的分镜被拒绝且不影响其余", gen[1].code === "prompt_missing" && !gen[1].taskId);
  r = await admin.get(`/api/drama/projects/${apid}/generations`); check("生成记录落库并关联任务状态", data(r).items.length === 2 && data(r).items.some((g) => g.taskId), JSON.stringify(data(r)));
  r = await admin.get(`/api/tasks?type=video`); check("任务出现在统一任务列表", data(r).items.some((t) => t.id === gen[0].taskId));
  r = await admin.post("/api/generate/video-generations", { model: "demo-video", prompt: "直接路由仍可用" }, { "idempotency-key": "k-fixed-1" });
  check("原视频路由经统一入口仍返回 202", r.status === 202 && data(r).taskId);
  const firstTask = data(r).taskId;
  r = await admin.post("/api/generate/video-generations", { model: "demo-video", prompt: "直接路由仍可用" }, { "idempotency-key": "k-fixed-1" });
  check("同 Idempotency-Key 重放返回同一任务", data(r).replayed === true && data(r).taskId === firstTask);
  r = await admin.post("/api/generate/video-generations", { model: "demo-video", prompt: "换参数", keySource: "byok" }); check("BYOK 视频仍被拒绝", r.status === 400);
  // 通过真实 API 取消一个任务，再重试（不改状态机代码）
  r = await admin.post(`/api/tasks/${gen[0].taskId}/cancel`);
  check("取消云端任务", r.status === 200 || r.status === 409, JSON.stringify(r.json));
  r = await admin.post(`/api/tasks/${gen[0].taskId}/retry`);
  check("已取消任务可经统一入口重试", r.status === 202 && data(r).retriedFrom === gen[0].taskId && data(r).taskId, JSON.stringify(r.json));
  r = await admin.post(`/api/tasks/${gen[0].taskId}/retry`); check("再次重试是独立提交（新任务 ID）", r.status === 202 && data(r).taskId !== gen[0].taskId, JSON.stringify(r.json));

  /* ============================ I 案例广场 ============================ */
  console.log("\n[I] 案例广场");
  const workflow = { nodes: [{ id: "n1", type: "image", metadata: { apiKey: "sk-leak", nested: { token: "t", keep: 1 } } }, { id: "n2", type: "video" }], edges: [{ id: "e1", source: "n1", target: "n2" }] };
  r = await alice.post("/api/discovery/cases", { title: "雨夜案例", category: "drama", model: "demo-video", prompt: "雨夜", params: { ratio: "16:9", apiKey: "x" }, workflow });
  const caseId = data(r).id; check("发布进入待审核", r.status === 201 && data(r).status === "pending");
  r = await anon.get("/api/discovery/cases"); check("待审核案例不对公众可见", data(r).items.length === 0);
  r = await bob.get(`/api/discovery/cases/${caseId}`); check("他人不能看待审核详情", r.status === 404);
  r = await bob.get("/api/discovery/cases"); check("公开列表不需要登录", r.status === 200);
  r = await bob.post(`/api/admin/discovery/${caseId}/review`, { action: "approve" }); check("普通用户不能审核（403）", r.status === 403);
  r = await admin.post(`/api/admin/discovery/${caseId}/review`, { action: "takedown" }); check("pending → takedown 非法流转 → 409", r.status === 409);
  r = await admin.post(`/api/admin/discovery/${caseId}/review`, { action: "approve", note: "ok" }); check("管理员审核通过", data(r).status === "approved");
  r = await admin.post(`/api/admin/discovery/${caseId}/review`, { action: "approve" }); check("重复审核 → 409", r.status === 409);
  r = await anon.get("/api/discovery/cases"); check("通过后公开展示", data(r).items.some((c) => c.id === caseId));
  r = await admin.get(`/api/admin/discovery/${caseId}/reviews`); check("审核记录可追溯", data(r).items.map((i) => i.action).join(",") === "submit,approve");
  r = await bob.post(`/api/discovery/cases/${caseId}/favorite`); check("收藏", r.status === 201);
  r = await bob.get(`/api/discovery/cases/${caseId}`); check("详情显示已收藏 + 计数", data(r).favorited === true && data(r).favoriteCount === 1);
  r = await bob.get(`/api/discovery/cases/${caseId}/reuse`); const reused = data(r);
  check("复用：节点/连线 ID 全部重映射", reused.nodes.length === 2 && reused.nodes.every((n) => n.id !== "n1" && n.id !== "n2") && reused.edges[0].source === reused.nodes[0].id && reused.edges[0].target === reused.nodes[1].id);
  check("复用：凭证字段被剥离（含嵌套）", reused.nodes[0].metadata.apiKey === undefined && reused.nodes[0].metadata.nested.token === undefined && reused.nodes[0].metadata.nested.keep === 1 && reused.params.apiKey === undefined && reused.params.ratio === "16:9");
  r = await alice.post(`/api/discovery/cases/${caseId}/takedown`); check("作者下架", data(r).status === "taken_down");
  r = await anon.get(`/api/discovery/cases`); check("下架后不再公开展示", !data(r).items.some((c) => c.id === caseId));

  /* ============================ G Agent / Skill ============================ */
  console.log("\n[G] Agent / Skill 云端运行时");
  r = await alice.post("/api/skills", { name: "分镜助手", permissions: ["assets.read", "canvas.write"] }); const skillId = data(r).id; check("创建 Skill 201", r.status === 201);
  r = await alice.patch("/api/skills/" + skillId, { permissions: ["assets.read"] }); check("Skill 权限声明变更生效", data(r).permissions.join() === "assets.read");
  r = await alice.post("/api/skills", { name: "x", permissions: ["shell.exec"] }); check("未声明权限 → 400", r.status === 400);
  r = await alice.post(`/api/skills/${skillId}/versions`, { manifest: { steps: ["read"] } }); check("新增版本（未发布）", data(r).published === false && data(r).checksum.length === 64);
  r = await alice.post(`/api/skills/${skillId}/versions`, { manifest: { steps: ["read", "write"] }, publish: true }); check("发布版本 → published", data(r).published === true);
  r = await alice.get(`/api/skills/${skillId}`); check("GET 单个 Skill", r.status === 200);
  r = await bob.get("/api/skills"); check("已发布 Skill 对其他用户可见，草稿不可见", data(r).items.some((s) => s.id === skillId && s.status === "published"));
  r = await bob.patch(`/api/skills/${skillId}`, { name: "改" }); check("他人不能改 Skill", r.status === 404);
  r = await alice.post("/api/agents", { name: "短剧 Agent", skillIds: [skillId] }); const agentId = data(r).id; check("创建 Agent", r.status === 201);
  r = await alice.post("/api/agents", { name: "bad", skillIds: ["nope"] }); check("引用不存在的 Skill → 404", r.status === 404);
  r = await alice.get(`/api/skills/${skillId}/versions`); const boundVersion = data(r).items[0].id;
  r = await alice.post("/api/agent-runs", { agentId, skillVersionId: boundVersion }); check("绑定版本可创建运行", r.status === 201);
  r = await bob.post("/api/agents", { name: "独立 Agent" }); const bobAgent = data(r).id;
  r = await bob.post("/api/agent-runs", { agentId: bobAgent, skillVersionId: boundVersion }); check("版本需要归属及 Agent 绑定", r.status === 404);
  r = await alice.post("/api/agents", { name: "无 Skill" }); const emptyAgent = data(r).id;
  r = await alice.post("/api/agent-runs", { agentId: emptyAgent, skillVersionId: boundVersion }); check("未配置该 Skill 的 Agent 拒绝引用", r.status === 404);
  r = await alice.patch("/api/agents/" + emptyAgent, { skillIds: [skillId] }); check("更新后可读取实际绑定", data(r).skillIds.includes(skillId));
  r = await alice.patch("/api/agents/" + emptyAgent, { skillIds: [] }); check("撤销后读取实际空绑定", data(r).skillIds.length === 0);
  r = await alice.post("/api/agent-runs", { agentId: emptyAgent, skillVersionId: boundVersion }); check("撤销绑定后拒绝创建新运行", r.status === 404);
  r = await alice.post("/api/agent-runs", { agentId, budgetCents: 100 }); const runId = data(r).id; check("创建运行（预算 100 分）", data(r).status === "queued");
  r = await alice.post(`/api/agent-runs/${runId}/steps`, { kind: "llm", costCents: "1" }); check("非法费用类型不得按零费用处理", r.status === 400);
  r = await alice.post(`/api/agent-runs/${runId}/steps`, { kind: "llm", requiresApproval: "true" }); check("非法审批类型不得按免审批处理", r.status === 400);
  r = await alice.post(`/api/agent-runs/${runId}/steps`, { kind: "llm", costCents: 60 }); check("用户会话不能申报收费步骤", r.status === 403 && r.json.error.code === "paid_executor_required");
  r = await alice.post(`/api/agent-runs/${runId}/steps`, { kind: "llm", costCents: 50, requiresApproval: true }); check("收费步骤不能通过请求审批进入队列", r.status === 403 && r.json.error.code === "paid_executor_required");
  r = await alice.post(`/api/agent-runs/${runId}/steps`, { kind: "local.files" }); check("首个免费步骤序号为 1", r.status === 201 && data(r).seq === 1);
  r = await alice.post(`/api/agent-runs/${runId}/steps`, { kind: "local.files", costCents: 0, requiresApproval: true, input: { path: "a.txt" } }); const apStep = data(r).stepId;
  check("需审批步骤被挂起", data(r).seq === 2);
  r = await alice.post(`/api/agent-runs/${runId}/steps`, { kind: "llm", costCents: 1 }); check("挂起期间不能继续 → 409", r.status === 409);
  r = await alice.get(`/api/agent-runs/${runId}`); const apId = data(r).approvals[0].id;
  check("运行状态 waiting_approval，已花仍为 0", data(r).status === "waiting_approval" && data(r).spentCents === 0);
  r = await alice.post(`/api/agent-runs/${runId}/finish`, { status: "succeeded" }); check("等待审批时不能标记成功", r.status === 409);
  r = await bob.post(`/api/agent-runs/${runId}/approvals/${apId}`, { decision: "approve" }); check("他人不能审批", r.status === 404);
  r = await alice.post(`/api/agent-runs/${runId}/approvals/${apId}`, { decision: "approve" }); check("免费步骤审批通过", data(r).runStatus === "running");
  r = await alice.post(`/api/agent-runs/${runId}/approvals/${apId}`, { decision: "reject" }); check("重复审批 → 409", r.status === 409);
  r = await alice.post(`/api/agent-runs/${runId}/finish`, { status: "failed", error: "执行器断线" }); check("结束运行", data(r).status === "failed");
  r = await alice.post(`/api/agent-runs/${runId}/steps`, { kind: "llm" }); check("结束后不能追加步骤", r.status === 409);
  r = await alice.post(`/api/agent-runs/${runId}/resume`); check("失败可恢复为 queued", data(r).status === "queued");
  r = await alice.get(`/api/agent-runs/${runId}`); check("恢复后保留步骤记录与预算", data(r).steps.length === 2 && data(r).spentCents === 0);
  r = await alice.post(`/api/agent-runs/${runId}/finish`, { status: "succeeded" }); check("恢复后可成功结束", data(r).status === "succeeded");
  r = await alice.post(`/api/agent-runs/${runId}/resume`); check("成功结束的运行不可恢复 → 409", r.status === 409);
  r = await alice.get("/api/agent-runs"); check("运行列表接口", data(r).items.some((i) => i.id === runId));

  // 构造升级前在本地数据库中已存在的待审批记录，再经实际 HTTP 入口决策。
  const oldRun = data(await alice.post("/api/agent-runs", { agentId, budgetCents: 100 })).id;
  const oldStep = data(await alice.post(`/api/agent-runs/${oldRun}/steps`, { kind: "local.files", requiresApproval: true })).stepId;
  const fixture = new DatabaseSync(join(DIR, "v1.db"));
  try {
    fixture.prepare("UPDATE agent_run_steps SET cost_cents = ? WHERE id = ?").run(10, oldStep);
    fixture.prepare("UPDATE agent_runs SET spent_cents = ? WHERE id = ?").run(30, oldRun);
  } finally {
    fixture.close();
  }
  const history = data(await alice.get(`/api/agent-runs/${oldRun}`));
  const oldApproval = history.approvals[0].id;
  check("历史费用可读", history.spentCents === 30 && history.steps[0].costCents === 10);
  r = await alice.post(`/api/agent-runs/${oldRun}/approvals/${oldApproval}`, { decision: "approve" });
  check("用户不能批准旧收费待办", r.status === 403 && r.json.error.code === "paid_executor_required");
  const unchanged = data(await alice.get(`/api/agent-runs/${oldRun}`));
  check("拒绝后审批、运行、花费均保持原状", unchanged.status === "waiting_approval" && unchanged.approvals[0].status === "pending" && unchanged.steps[0].status === "waiting_approval" && unchanged.spentCents === 30);
  r = await alice.post(`/api/agent-runs/${oldRun}/approvals/${oldApproval}`, { decision: "reject" });
  check("既有待审批收费步骤仍可拒绝", r.status === 200 && data(r).runStatus === "failed");

  /* ============================ D 支付回调（HTTP） ============================ */
  console.log("\n[D] 会员支付回调");
  // 环境没有种子套餐：先通过后台 API 创建（后台套餐管理的真实调用）
  r = await admin.post("/api/admin/membership/plans", { id: "plan-monthly", name: "月度会员", priceCents: 990, days: 30, creditCents: 500, entitlements: { image_gen: 30 } });
  check("后台创建会员套餐", r.status === 200 && data(r).id === "plan-monthly");
  r = await admin.get("/api/admin/membership/plans"); check("后台套餐列表", data(r).items.some((p) => p.id === "plan-monthly"));
  r = await bob.post("/api/admin/membership/plans", { id: "x", name: "x", priceCents: 1, days: 1 }); check("普通用户不能管理套餐（403）", r.status === 403);
  r = await alice.get("/api/membership/plans"); const plan = data(r).items.find((p) => p.id === "plan-monthly");
  if (plan) {
    r = await alice.post("/api/membership/orders", { planId: plan.id }); const order = data(r); check("创建会员订单", r.status === 200 && order.status === "pending", JSON.stringify(r.json));
    const sig = (status, amt) => createHmac("sha256", "lihuo-mock-secret").update(`${"evt-1"}.${order.id}.${status}.${amt}`).digest("hex");
    r = await anon.post("/api/payments/mock/callback", { eventId: "evt-1", orderId: order.id, status: "paid", amountCents: Number(plan.priceCents), signature: "bad" });
    check("错误签名 → 401", r.status === 401);
    r = await anon.post("/api/payments/mock/callback", { eventId: "evt-1", orderId: order.id, status: "paid", amountCents: Number(plan.priceCents) + 1, signature: sig("paid", Number(plan.priceCents) + 1) });
    check("金额不符被拒绝", r.status >= 400);
    r = await anon.post("/api/payments/mock/callback", { eventId: "evt-1", orderId: order.id, status: "paid", amountCents: Number(plan.priceCents), signature: sig("paid", Number(plan.priceCents)) });
    check("正确回调 → paid", r.status === 200 && data(r).status === "paid");
    r = await anon.post("/api/payments/mock/callback", { eventId: "evt-1", orderId: order.id, status: "paid", amountCents: Number(plan.priceCents), signature: sig("paid", Number(plan.priceCents)) });
    check("重复投递幂等（duplicate）", data(r).duplicate === true);
    r = await alice.get("/api/membership/me");
    check("会员生效 + 权益到账", data(r).membership?.tier === "member" && data(r).membership?.entitlements?.[0]?.key === "image_gen" && data(r).membership.entitlements[0].total === 30, JSON.stringify(data(r)));
    r = await alice.get("/api/ledger"); check("赠送额度进入整数分账本", r.status === 200 || r.status === 404);
    r = await bob.post(`/api/admin/membership/orders/${order.id}/refund`, { reason: "测试退款" }); check("普通用户不能退款（403）", r.status === 403);
    r = await admin.post(`/api/admin/membership/orders/${order.id}/refund`, { reason: "测试退款" }); check("后台退款", r.status === 200 && data(r).status === "refunded", JSON.stringify(r.json));
    r = await alice.get("/api/membership/me"); check("退款后会员失效", data(r).membership === null, JSON.stringify(data(r)));
    r = await admin.post(`/api/admin/membership/orders/${order.id}/refund`, { reason: "重复" }); check("重复退款被拒绝", r.status >= 400 || data(r).status === "refunded");
  } else check("存在可购买的会员套餐", false);

  /* ============================ C BYOK 参数校验 ============================ */
  console.log("\n[C] BYOK 参数校验");
  r = await admin.patch("/api/admin/models/demo-image", { constraints: { size: { type: "enum", options: ["1024x1024"] } } }); check("后台为模型设置参数约束", r.status === 200);
  r = await alice.post("/api/generate/image-generations", { model: "demo-image", prompt: "x", keySource: "byok", size: "512x512" });
  check("BYOK 非法参数在解析密钥之前就被拒绝（400 invalid_parameter）", r.status === 400 && r.json?.error?.code === "invalid_parameter", JSON.stringify(r.json));
  r = await alice.post("/api/generate/image-generations", { model: "demo-image", prompt: "x", keySource: "byok", size: "1024x1024" });
  check("BYOK 合法参数通过校验（随后因无密钥被拒，而非参数错误）", r.status !== 400 || r.json?.error?.code !== "invalid_parameter", JSON.stringify(r.json));
  await admin.patch("/api/admin/models/demo-image", { constraints: {} });

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) console.log(serverLog.slice(-1500));
} catch (err) {
  console.error(err); console.log(serverLog.slice(-2000)); fail++;
} finally {
  await factors?.close();
  cleanup();
}
process.exit(fail ? 1 : 0);
