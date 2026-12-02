#!/usr/bin/env node
/**
 * 端到端冒烟：账户 → 项目 → 媒体 → 生成 → 计费 → 越权
 * 用法：node scripts/smoke.mjs [baseUrl]
 * 默认 http://127.0.0.1:3100，管理员账号取 ADMIN_USER / ADMIN_PASS
 */

const BASE = (process.argv[2] || process.env.SMOKE_BASE || "http://127.0.0.1:3100").replace(/\/+$/, "");
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS;
if (!ADMIN_PASS) {
  console.error("缺少 ADMIN_PASS 环境变量（本地体检口令见 .env.docker，不要写死到脚本里）");
  process.exit(2);
}
const INVITE = process.env.INVITE_CODE || "dev-invite";

let pass = 0;
let fail = 0;
const failures = [];

function check(name, condition, extra = "") {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

class Client {
  constructor(label) {
    this.label = label;
    this.cookie = "";
    this.csrf = "";
  }

  async call(method, path, body, headers = {}) {
    const init = { method, headers: { ...headers } };
    if (this.cookie) init.headers.cookie = this.cookie;
    // 写操作需要 CSRF 令牌（后端 double-submit Cookie 校验）
    if (!["GET", "HEAD", "OPTIONS"].includes(method) && this.csrf) {
      init.headers["x-csrf-token"] = this.csrf;
    }
    if (body !== undefined && !(body instanceof Uint8Array)) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    } else if (body instanceof Uint8Array) {
      init.body = body;
    }

    const res = await fetch(`${BASE}${path}`, init);
    const setCookie = res.headers.getSetCookie?.() ?? [];
    const jar = new Map(this.cookie ? this.cookie.split("; ").map((item) => [item.split("=")[0], item]) : []);
    for (const raw of setCookie) {
      const pair = raw.split(";")[0];
      const name = pair.split("=")[0];
      if (name === "lihuo_session") jar.set(name, pair);
      if (name === "lihuo_csrf") {
        jar.set(name, pair);
        this.csrf = pair.slice("lihuo_csrf=".length);
      }
    }
    this.cookie = [...jar.values()].join("; ");

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* 二进制或非 JSON */
    }
    return { status: res.status, json, text, headers: res.headers };
  }

  get(path) {
    return this.call("GET", path);
  }

  post(path, body, headers) {
    return this.call("POST", path, body, headers);
  }

  put(path, body, headers) {
    return this.call("PUT", path, body, headers);
  }

  patch(path, body) {
    return this.call("PATCH", path, body);
  }

  del(path, body) {
    return this.call("DELETE", path, body);
  }
}

async function main() {
  console.log(`\n离火后端冒烟测试 → ${BASE}\n`);

  const anon = new Client("anon");
  const admin = new Client("admin");
  const alice = new Client("alice");
  const bob = new Client("bob");

  /* ---------- 健康 ---------- */
  console.log("[1] 健康检查");
  const health = await anon.get("/health");
  check("GET /health 200", health.status === 200 && health.json?.ok === true);
  check("报告存储与网关模式", Boolean(health.json?.data?.storage) && Boolean(health.json?.data?.gateway));

  /* ---------- 认证 ---------- */
  console.log("\n[2] 管理员登录");
  const adminLogin = await admin.post("/api/auth/login", { username: ADMIN_USER, password: ADMIN_PASS });
  check("管理员登录成功", adminLogin.status === 200 && Boolean(admin.cookie), `status=${adminLogin.status} ${adminLogin.text.slice(0, 120)}`);
  const me = await admin.get("/api/me");
  check("GET /api/me 返回管理员角色", me.json?.data?.role === "admin");

  console.log("\n[3] 注册与登录（邀请码）");
  const suffix = Date.now().toString(36).slice(-6);
  const aliceUser = `alice_${suffix}`;
  const bobUser = `bob_${suffix}`;
  const badInvite = await anon.post("/api/auth/register", {
    username: `x_${suffix}`,
    password: "Str0ng-Pass-123",
    email: `x_${suffix}@example.com`,
    inviteCode: "wrong",
  });
  check("错误邀请码被拒", badInvite.status === 403, `status=${badInvite.status}`);

  const reg = await alice.post("/api/auth/register", {
    username: aliceUser,
    password: "Str0ng-Pass-123",
    email: `alice_${suffix}@example.com`,
    inviteCode: INVITE,
  });
  check("注册成功并下发会话", reg.status === 201 && Boolean(alice.cookie), `status=${reg.status} ${reg.text.slice(0, 120)}`);
  const weak = await anon.post("/api/auth/register", {
    username: `weak_${suffix}`,
    password: "12345678",
    email: `weak_${suffix}@example.com`,
    inviteCode: INVITE,
  });
  check("弱密码被拒", weak.status === 400, `status=${weak.status}`);

  const regBob = await bob.post("/api/auth/register", {
    username: bobUser,
    password: "Str0ng-Pass-123",
    email: `bob_${suffix}@example.com`,
    inviteCode: INVITE,
  });
  check("第二个用户注册成功", regBob.status === 201 && Boolean(bob.cookie));

  /* ---------- 项目 ---------- */
  console.log("\n[4] 项目与乐观锁");
  const projectId = `p_smoke_${suffix}`;
  const created = await alice.post("/api/projects", {
    id: projectId,
    title: "冒烟画布",
    payload: { nodes: [{ id: "n1" }, { id: "n2" }], connections: [], viewport: { x: 0, y: 0, k: 1 } },
  });
  check("创建项目 201", created.status === 201 && created.json?.data?.revision === 1, `status=${created.status}`);

  const got = await alice.get(`/api/projects/${projectId}`);
  check("读取项目返回 payload", got.status === 200 && got.json?.data?.payload?.nodes?.length === 2);

  const saved = await alice.put(`/api/projects/${projectId}`, { revision: 1, payload: { nodes: [{ id: "n1" }] } });
  check("保存成功并递增 revision", saved.status === 200 && saved.json?.data?.revision === 2, `status=${saved.status}`);

  const conflict = await alice.put(`/api/projects/${projectId}`, { revision: 1, payload: { nodes: [] } });
  check("旧 revision 触发 409", conflict.status === 409 && conflict.json?.error?.code === "revision_conflict");
  check("409 回传当前 revision", conflict.json?.error?.details?.currentRevision === 2);

  const list = await alice.get("/api/projects");
  check("列表不含 payload", list.status === 200 && Array.isArray(list.json?.data?.items) && !("payload" in (list.json.data.items[0] || {})));

  const inline = await alice.post("/api/projects", {
    id: `p_big_${suffix}`,
    payload: { nodes: [], blob: "data:image/png;base64," + "A".repeat(300 * 1024) },
  });
  check("内联图片被拒（payload_inline_media）", inline.status === 400 && inline.json?.error?.code === "payload_inline_media");

  /* ---------- 越权 ---------- */
  console.log("\n[5] 越权隔离");
  const bobRead = await bob.get(`/api/projects/${projectId}`);
  check("B 读 A 的项目返回 404", bobRead.status === 404, `status=${bobRead.status}`);
  const bobDelete = await bob.del(`/api/projects/${projectId}`);
  check("B 删 A 的项目返回 404", bobDelete.status === 404, `status=${bobDelete.status}`);

  /* ---------- 媒体 ---------- */
  console.log("\n[6] 媒体直传");
  // 必须是真实 PNG：commit 会做 magic bytes 识别，假数据会被拒
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const sign = await alice.post("/api/media/sign", { mime: "image/png", bytes: bytes.byteLength });
  check("签名成功并返回 key", sign.status === 200 && String(sign.json?.data?.key ?? "").startsWith("image:"), sign.text.slice(0, 150));

  const key = sign.json?.data?.key;
  const uploadUrl = sign.json?.data?.uploadUrl;
  const uploaded = await fetch(uploadUrl, { method: "PUT", headers: { "content-type": "image/png" }, body: bytes });
  check("直传地址可用", uploaded.ok, `status=${uploaded.status}`);

  const commit = await alice.post("/api/media/commit", { key, bytes: bytes.byteLength, mime: "image/png" });
  check("commit 写库", commit.status === 201 && commit.json?.data?.bytes === bytes.byteLength, commit.text.slice(0, 150));

  const signedUrl = await alice.get(`/api/media/${encodeURIComponent(key)}/url`);
  check("取到短期可读地址", signedUrl.status === 200 && Boolean(signedUrl.json?.data?.url));
  if (signedUrl.json?.data?.url) {
    const download = await fetch(signedUrl.json.data.url);
    const got = Buffer.from(await download.arrayBuffer());
    check("下载内容一致", download.ok && got.equals(bytes));
  }

  const bobUrl = await bob.get(`/api/media/${encodeURIComponent(key)}/url`);
  check("B 取 A 的文件地址返回 404", bobUrl.status === 404, `status=${bobUrl.status}`);

  /* ---------- 生成与计费 ---------- */
  console.log("\n[7] 生成与计费");
  const before = await alice.get("/api/me/summary");
  const balanceBefore = before.json?.data?.balanceCents ?? 0;

  const gen = await alice.post("/api/generate/image-generations", { model: "demo-image", prompt: "a cat" });
  check("生图代理 200", gen.status === 200, `status=${gen.status} ${gen.text.slice(0, 150)}`);
  check("响应体是上游原样 JSON", Boolean(gen.json?.data?.length));
  const cost = Number(gen.headers.get("x-lihuo-cost-cents"));
  check("计费响应头存在", cost === 5, `cost=${cost}`);

  const after = await alice.get("/api/me/summary");
  check("余额按次扣减", (after.json?.data?.balanceCents ?? 0) === balanceBefore - cost, `${balanceBefore} → ${after.json?.data?.balanceCents}`);

  const rejected = await alice.post("/api/generate/image-generations", { model: "demo-image", prompt: "x", bad_param: 1 });
  check("未知参数被拒 400", rejected.status === 400 && rejected.json?.error?.code === "unsupported_parameter");

  const empty = await alice.post("/api/generate/image-generations", { prompt: "no model" });
  check("缺 model 被拒 400", empty.status === 400);

  /* ---------- 视频任务 ---------- */
  console.log("\n[8] 异步任务");
  const task = await alice.post("/api/generate/video-generations", { model: "demo-video", prompt: "a running horse", nodeId: "n1" });
  check("创建视频任务 202", task.status === 202 && Boolean(task.json?.data?.taskId), task.text.slice(0, 150));
  const taskId = task.json?.data?.taskId;

  let final = null;
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const poll = await alice.get(`/api/tasks/${taskId}`);
    final = poll.json?.data;
    if (final && ["succeeded", "failed", "canceled"].includes(final.status)) break;
  }
  check("任务最终成功", final?.status === "succeeded", `status=${final?.status} error=${final?.errorCode}`);
  check("任务产物落到媒体库", String(final?.result?.mediaKey ?? "").startsWith("video:"));

  /* ---------- 账户与账本 ---------- */
  console.log("\n[9] 账户自助与额度流水");
  const sessions = await alice.get("/api/me/sessions");
  check("设备列表含当前会话", sessions.status === 200 && sessions.json?.data?.items?.some((s) => s.current));

  const aliceId = (await alice.get("/api/me")).json?.data?.id;
  const creditRes = await admin.post(`/api/admin/users/${aliceId}/credit`, { amountCents: 500, reason: "冒烟测试充值" });
  check("管理员入账成功", creditRes.status === 200 && creditRes.json?.data?.balanceCents > 0, creditRes.text.slice(0, 150));

  const ledger = await alice.get("/api/me/ledger");
  check("用户能查到入账记录", ledger.status === 200 && ledger.json?.data?.items?.some((i) => i.reason === "冒烟测试充值"));

  const noReason = await admin.post(`/api/admin/users/${aliceId}/credit`, { amountCents: 100 });
  check("入账缺原因被拒", noReason.status === 400, `status=${noReason.status}`);

  const patchQuota = await admin.patch(`/api/admin/users/${aliceId}`, { quotaCents: 999999 });
  check("直接改余额被拒并提示走 credit", patchQuota.status === 400 && patchQuota.json?.error?.code === "use_credit_endpoint");

  const dup = await admin.post(`/api/admin/users/${aliceId}/credit`, { amountCents: 100, reason: "重复单号", refId: `order-${suffix}` });
  const dup2 = await admin.post(`/api/admin/users/${aliceId}/credit`, { amountCents: 100, reason: "重复单号", refId: `order-${suffix}` });
  check("同一单号重复入账被拒", dup.status === 200 && dup2.status === 409, `second=${dup2.status}`);

  const passwordChange = await alice.post("/api/me/password", { oldPassword: "Str0ng-Pass-123", newPassword: "Str0ng-Pass-456" });
  check("改密码成功且保留当前会话", passwordChange.status === 200 && passwordChange.json?.data?.changed === true);
  const stillMe = await alice.get("/api/me");
  check("改密后当前会话仍有效", stillMe.status === 200);

  const relogin = await new Client("alice2").post("/api/auth/login", { username: aliceUser, password: "Str0ng-Pass-456" });
  check("新密码可登录", relogin.status === 200);

  /* ---------- 管理员视角 ---------- */
  console.log("\n[10] 管理与统计");
  const stats = await admin.get("/api/admin/stats");
  check("统计接口返回用户与今日消耗", stats.status === 200 && typeof stats.json?.data?.users?.total === "number");
  const usage = await admin.get("/api/admin/usage?limit=5");
  check("用量流水可查", usage.status === 200 && Array.isArray(usage.json?.data?.items));
  const audit = await admin.get("/api/admin/audit-logs?limit=5");
  check("审计日志可查", audit.status === 200 && Array.isArray(audit.json?.data?.items));
  const users = await admin.get(`/api/admin/users?q=${encodeURIComponent(aliceUser)}`);
  check("用户搜索命中", users.status === 200 && users.json?.data?.items?.length >= 1);

  const bobAdmin = await bob.get("/api/admin/stats");
  check("普通用户访问管理接口 403", bobAdmin.status === 403, `status=${bobAdmin.status}`);

  /* ---------- 收尾 ---------- */
  console.log(`\n${fail === 0 ? "全部通过" : "存在失败"}：${pass} 通过 / ${fail} 失败`);
  if (fail > 0) {
    console.log("失败项：\n  - " + failures.join("\n  - "));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("\n冒烟测试异常：", err);
  process.exit(1);
});
