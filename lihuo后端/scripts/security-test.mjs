#!/usr/bin/env node
/**
 * P0 安全专项测试
 *
 * 用法：
 *   node scripts/security-test.mjs                # 只跑与网络无关的单元部分
 *   node scripts/security-test.mjs http://127.0.0.1:3200
 *
 * 依赖环境变量（API 部分）：
 *   ADMIN_USER / ADMIN_PASS / INVITE_CODE
 *
 * 说明：这里只做可复现的断言，不做「看起来安全」的静态声明。
 */

const BASE = (process.argv[2] || process.env.SEC_BASE || "").replace(/\/+$/, "");
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS;
if (!ADMIN_PASS) {
  console.error("缺少 ADMIN_PASS 环境变量（本地体检口令见 .env.docker，不要写死到脚本里）");
  process.exit(2);
}
const INVITE = process.env.INVITE_CODE || "dev-invite";

let pass = 0;
let fail = 0;
const failed = [];

function check(name, ok, extra = "") {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failed.push(name);
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

/* ============================ 单元部分 ============================ */

async function unit() {
  console.log("\n[1] 上游错误脱敏");
  const { sanitizeUpstreamMessage } = await import("../src/core/upstream.ts");
  const dirty = Buffer.from(
    JSON.stringify({ error: { message: "connect failed to http://10.1.2.3:3001/v1 with Bearer sk-live-abcdef123456" } }),
  );
  const clean = sanitizeUpstreamMessage(dirty);
  check("URL 被替换", !clean.includes("10.1.2.3"), clean);
  check("密钥被替换", !clean.includes("sk-live"), clean);

  console.log("\n[2] SSRF 地址校验");
  const { safeFetch } = await import("../src/core/safe-fetch.ts");
  const blocked = async (url) => {
    try {
      await safeFetch(url, { timeoutMs: 1500 });
      return false;
    } catch {
      return true;
    }
  };
  check("拒绝云元数据地址", await blocked("http://169.254.169.254/latest/meta-data/"));
  check("拒绝回环地址", await blocked("https://127.0.0.1/x"));
  check("拒绝私网 10/8", await blocked("https://10.0.0.5/x"));
  check("拒绝私网 192.168/16", await blocked("https://192.168.1.1/x"));
  check("拒绝 IPv6 回环", await blocked("https://[::1]/x"));
  check("拒绝 IPv4-mapped 十六进制写法", await blocked("https://[::ffff:7f00:1]/x"));
  check("拒绝 file 协议", await blocked("file:///etc/passwd"));

  console.log("\n[3] 计费幂等与并发安全");
  process.env.LIHUO_DATA_DIR = "./data-security-test";
  process.env.LIHUO_DB_FILE = "security.db";
  const { rawDb, now } = await import("../src/db.ts");
  // 测试脚本专用同步句柄（业务代码不允许这样用）
  const getOne = (sql, ...params) => rawDb().prepare(sql).get(...params);
  const run = (sql, ...params) => rawDb().prepare(sql).run(...params);
  const { reserve, settle, refund } = await import("../src/modules/billing.ts");
  rawDb();
  run(`DELETE FROM usage_records`);
  run(`DELETE FROM users WHERE username = 'sec_user'`);
  const ts = now();
  run(
    `INSERT INTO users (username, password_hash, role, status, quota_cents, created_at, updated_at)
     VALUES ('sec_user', 'x', 'user', 'active', 1000, ?, ?)`,
    ts,
    ts,
  );
  const userId = getOne(`SELECT id FROM users WHERE username = 'sec_user'`).id;
  const balanceOf = () => Number(getOne(`SELECT quota_cents FROM users WHERE id = ?`, userId).quota_cents);

  // 资金接口在 5.1B-1 起为异步：必须 await，否则断言读到的是 Promise
  const first = await reserve({ userId, cents: 100, model: "m", endpoint: "e" });
  check("预扣后余额减少", balanceOf() === 900);
  await settle(first.recordId, { costCents: 100 });
  check("结算后余额不变（按实际扣费）", balanceOf() === 900);
  await settle(first.recordId, { costCents: 100 });
  check("重复结算不重复扣费", balanceOf() === 900);
  const lateRefund = await refund(first.recordId, "late");
  check("结算后退款无效", lateRefund === 0 && balanceOf() === 900);

  const second = await reserve({ userId, cents: 100, model: "m", endpoint: "e" });
  await refund(second.recordId, "failed");
  await refund(second.recordId, "failed");
  check("重复退款只退一次", balanceOf() === 900);

  const overdraft = await reserve({ userId, cents: 10, model: "m", endpoint: "e" });
  // 把余额清零，模拟「超预扣且补扣不到」的场景
  run(`UPDATE users SET quota_cents = 0 WHERE id = ?`, userId);
  await settle(overdraft.recordId, { costCents: 500 });
  const record = getOne(`SELECT cost_cents, error FROM usage_records WHERE id = ?`, overdraft.recordId);
  check("超预扣按真实成本记账", record.cost_cents === 500, JSON.stringify(record));
  check("未收回部分有记录", String(record.error ?? "").startsWith("overdraft_unpaid"), String(record.error));
  check("余额不会为负", balanceOf() === 0, `balance=${balanceOf()}`);
}

/* ============================ API 部分 ============================ */

class Client {
  constructor(label) {
    this.label = label;
    this.jar = new Map();
  }

  get csrf() {
    const pair = this.jar.get("lihuo_csrf");
    return pair ? pair.slice("lihuo_csrf=".length) : "";
  }

  async call(method, path, body) {
    const headers = {};
    if (this.jar.size) headers.cookie = [...this.jar.values()].join("; ");
    if (!["GET", "HEAD"].includes(method) && this.csrf) headers["x-csrf-token"] = this.csrf;
    let payload;
    if (body !== undefined) {
      if (body instanceof Uint8Array) {
        payload = body;
      } else {
        headers["content-type"] = "application/json";
        payload = JSON.stringify(body);
      }
    }
    const res = await fetch(`${BASE}${path}`, { method, headers, body: payload });
    for (const raw of res.headers.getSetCookie?.() ?? []) {
      const pair = raw.split(";")[0];
      const name = pair.split("=")[0];
      if (name === "lihuo_session" || name === "lihuo_csrf") this.jar.set(name, pair);
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON */
    }
    return { status: res.status, json, text, headers: res.headers };
  }

  get(p) {
    return this.call("GET", p);
  }
  post(p, b) {
    return this.call("POST", p, b);
  }
  put(p, b) {
    return this.call("PUT", p, b);
  }
}

async function api() {
  const suffix = Date.now().toString(36);
  const alpha = new Client("alpha");
  const beta = new Client("beta");
  const anon = new Client("anon");

  console.log("\n[4] 未登录访问受保护接口");
  check("GET /api/me 返回 401", (await anon.get("/api/me")).status === 401);
  const anonProject = await anon.post("/api/projects", { id: "p", title: "x", payload: {} });
  check("未登录建项目被拒（401）", anonProject.status === 401, `status=${anonProject.status}`);

  console.log("\n[5] CSRF 防护");
  const admin = new Client("admin");
  await admin.get("/api/auth/csrf");
  const login = await admin.post("/api/auth/login", { username: ADMIN_USER, password: ADMIN_PASS });
  check("管理员登录成功", login.status === 200, `status=${login.status}`);

  const noToken = await fetch(`${BASE}/api/projects`, {
    method: "POST",
    headers: { cookie: [...admin.jar.values()].join("; "), "content-type": "application/json" },
    body: JSON.stringify({ id: `p_csrf_${suffix}`, title: "x", payload: { nodes: [], connections: [] } }),
  });
  check("缺少 CSRF 令牌被拒（403）", noToken.status === 403, `status=${noToken.status}`);

  const badOrigin = await fetch(`${BASE}/api/projects`, {
    method: "POST",
    headers: {
      cookie: [...admin.jar.values()].join("; "),
      "content-type": "application/json",
      "x-csrf-token": admin.csrf,
      origin: "https://evil.example",
    },
    body: JSON.stringify({ id: `p_origin_${suffix}`, title: "x", payload: { nodes: [], connections: [] } }),
  });
  check("不可信 Origin 被拒（403）", badOrigin.status === 403, `status=${badOrigin.status}`);

  const withToken = await admin.post("/api/projects", {
    id: `p_ok_${suffix}`,
    title: "ok",
    payload: { nodes: [], connections: [], chatSessions: [], backgroundMode: "lines", showImageInfo: false, viewport: { x: 0, y: 0, k: 1 } },
  });
  check("带令牌的正常写请求通过", withToken.status === 201, `status=${withToken.status}`);

  console.log("\n[6] 媒体上传安全");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const sign = await admin.post("/api/media/sign", { mime: "image/png", bytes: png.byteLength });
  check("签发返回 key 与上传地址", sign.status === 200 && Boolean(sign.json?.data?.uploadUrl));
  const key = sign.json.data.key;
  const uploadUrl = sign.json.data.uploadUrl;

  const wrongType = await fetch(uploadUrl, { method: "PUT", headers: { "content-type": "image/jpeg" }, body: png });
  check("改 Content-Type 上传被拒（415）", wrongType.status === 415, `status=${wrongType.status}`);

  const tooBig = await fetch(uploadUrl, { method: "PUT", headers: { "content-type": "image/png" }, body: Buffer.concat([png, Buffer.alloc(256)]) });
  check("超过声明大小被拒（413）", tooBig.status === 413, `status=${tooBig.status}`);

  const goodUpload = await fetch(uploadUrl, { method: "PUT", headers: { "content-type": "image/png" }, body: png });
  check("合法上传成功", goodUpload.ok, `status=${goodUpload.status}`);

  const commit = await admin.post("/api/media/commit", { key });
  check("commit 成功并记录真实大小", commit.status === 201 && commit.json?.data?.bytes === png.byteLength, commit.text.slice(0, 140));
  const commitAgain = await admin.post("/api/media/commit", { key });
  check("重复 commit 幂等", commitAgain.status === 200 && commitAgain.json?.data?.duplicate === true, commitAgain.text.slice(0, 140));

  const forged = await admin.post("/api/media/commit", { key: "image:AAAAAAAAAAAAAAAA" });
  check("伪造 key 无法 commit", forged.status === 400, `status=${forged.status}`);

  const traversal = await admin.post("/api/media/commit", { key: "../../etc/passwd" });
  check("路径穿越 key 被拒", traversal.status === 400, `status=${traversal.status}`);

  // 另一个用户不能提交/读取别人的对象
  const betaSign = await beta.post("/api/auth/register", {
    username: `sec_beta_${suffix}`,
    password: "Str0ng-Pass-123",
    email: `sec_beta_${suffix}@example.com`,
    inviteCode: INVITE,
  });
  check("第二用户注册成功", betaSign.status === 201, `status=${betaSign.status}`);
  const betaCommit = await beta.post("/api/media/commit", { key });
  check("B 不能 commit A 的对象（404）", betaCommit.status === 404, `status=${betaCommit.status}`);
  const betaRead = await beta.get(`/api/media/${encodeURIComponent(key)}/url`);
  check("B 不能取 A 的下载地址（404）", betaRead.status === 404, `status=${betaRead.status}`);

  console.log("\n[6b] 图片真实解码");
  const uploadImage = async (buffer, label) => {
    const signed = await admin.post("/api/media/sign", { mime: "image/png", bytes: buffer.byteLength });
    if (signed.status !== 200) return { status: signed.status, json: signed.json, text: signed.text };
    const put = await fetch(signed.json.data.uploadUrl, { method: "PUT", headers: { "content-type": "image/png" }, body: buffer });
    if (!put.ok) return { status: put.status, json: null, text: `put=${put.status}` };
    const committed = await admin.post("/api/media/commit", { key: signed.json.data.key });
    return { ...committed, label };
  };

  const okImage = await uploadImage(png, "valid");
  check("合法图片通过解码并记录尺寸", okImage.status === 201 && okImage.json?.data?.bytes === png.byteLength, okImage.text.slice(0, 120));
  const meta = okImage.status === 201 ? await admin.get(`/api/media/${encodeURIComponent(okImage.json.data.key)}/url`) : null;
  check("合法图片可换取下载地址", Boolean(meta?.json?.data?.url));

  // 头部合法、像素数据缺失：只有 magic bytes 会被骗过，真实解码必须拒绝
  const corrupt = Buffer.concat([png.subarray(0, 33), Buffer.from("not-a-real-png-payload")]);
  const corruptResult = await uploadImage(corrupt, "corrupt");
  check("损坏图片被拒绝", corruptResult.status === 400 && ["image_decode_failed", "image_invalid"].includes(corruptResult.json?.error?.code), corruptResult.text.slice(0, 140));

  // 尺寸炸弹：IHDR 声明 20000x20000，文件本身很小
  const huge = Buffer.from(png);
  huge.writeUInt32BE(20000, 16);
  huge.writeUInt32BE(20000, 20);
  const hugeResult = await uploadImage(huge, "huge");
  check("超大尺寸图片被拒绝", [400, 413].includes(hugeResult.status) && ["image_too_large", "image_decode_failed", "image_invalid"].includes(hugeResult.json?.error?.code), `${hugeResult.status} ${hugeResult.json?.error?.code}`);

  console.log("\n[7] 支付与权限");
  const pkg = await admin.get("/api/point-packages");
  const pkgId = pkg.json?.data?.items?.[0]?.id;
  check("套餐列表可读", Boolean(pkgId));
  const order = await beta.post("/api/point-orders", { packageId: pkgId });
  const orderId = order.json?.data?.order?.id;
  check("用户可下单", order.status === 201 && Boolean(orderId), `status=${order.status}`);
  const forbiddenConfirm = await beta.post(`/api/admin/point-orders/${orderId}/confirm`, {});
  check("普通用户不能确认到账（403）", forbiddenConfirm.status === 403, `status=${forbiddenConfirm.status}`);
  const otherPay = await admin.post(`/api/point-orders/${orderId}/pay`, {});
  check("不能支付他人订单（404）", otherPay.status === 404, `status=${otherPay.status}`);

  console.log("\n[8] 任务取消与结算");
  const balanceBefore = (await beta.get("/api/me/summary")).json?.data?.balanceCents ?? 0;
  const task = await beta.post("/api/generate/video-generations", { model: "demo-video", prompt: "cancel me" });
  check("创建视频任务成功", task.status === 202 && Boolean(task.json?.data?.taskId), task.text.slice(0, 140));
  const balanceAtCreate = (await beta.get("/api/me/summary")).json?.data?.balanceCents ?? 0;
  const taskId = task.json?.data?.taskId;
  if (taskId) {
    const cancel = await beta.post(`/api/tasks/${taskId}/cancel`, {});
    check("取消任务成功", cancel.status === 200, `status=${cancel.status}`);
    const again = await beta.post(`/api/tasks/${taskId}/cancel`, {});
    check("重复取消被拒（409）", again.status === 409, `status=${again.status}`);
    await new Promise((r) => setTimeout(r, 4500));
    const final = await beta.get(`/api/tasks/${taskId}`);
    check("取消后状态保持 canceled", final.json?.data?.status === "canceled", final.json?.data?.status);
    // Phase 5.3I：取消成功不再等于零费用。旧网关不返回费用字段 → charge_unknown，
    // 账务停在 review 等人工核对，因此余额应保持「创建后」的值，且不得被重复退款。
    const balanceAfter = (await beta.get("/api/me/summary")).json?.data?.balanceCents ?? 0;
    check("费用未知时不自动退款（只扣一次）", balanceAfter === balanceAtCreate, `create=${balanceAtCreate} after=${balanceAfter}`);
    check("余额未被退回原值", balanceAfter !== balanceBefore, `before=${balanceBefore} after=${balanceAfter}`);
  }

  console.log("\n[9] 管理端越权");
  check("普通用户读用户列表 403", (await beta.get("/api/admin/users")).status === 403);
  check("普通用户调积分 403", (await beta.post("/api/admin/users/1/points", { amount: 10, reason: "x" })).status === 403);
}

/* ============================ 入口 ============================ */

await unit();
if (BASE) {
  await api();
} else {
  console.log("\n（未提供 baseUrl，跳过 API 部分）");
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) {
  console.log("失败项：");
  for (const name of failed) console.log(`  - ${name}`);
  process.exit(1);
}
