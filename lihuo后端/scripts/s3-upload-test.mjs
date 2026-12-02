#!/usr/bin/env node
/**
 * S3 预签名上传真实行为测试（对接 LocalStack / MinIO 等 S3 兼容存储）
 *
 * 用法：
 *   node scripts/s3-upload-test.mjs http://127.0.0.1:3307
 *
 * 需要后端以 STORAGE_DRIVER=s3 指向测试存储启动。
 * 断言的是「对象存储实际行为」，不是 SDK 文档推断。
 */

const BASE = (process.argv[2] || process.env.S3_TEST_BASE || "").replace(/\/+$/, "");
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS;

if (!BASE || !ADMIN_PASS) {
  console.error("用法：ADMIN_PASS=... node scripts/s3-upload-test.mjs http://127.0.0.1:3307");
  process.exit(2);
}

let pass = 0;
let fail = 0;
const failed = [];
const check = (name, ok, extra = "") => {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}${extra ? ` — ${extra}` : ""}`);
  } else {
    fail += 1;
    failed.push(name);
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
};

const jar = new Map();
const csrf = () => (jar.get("lihuo_csrf") ?? "").replace("lihuo_csrf=", "");
async function call(method, path, body) {
  const headers = {};
  if (jar.size) headers.cookie = [...jar.values()].join("; ");
  if (!["GET", "HEAD"].includes(method) && csrf()) headers["x-csrf-token"] = csrf();
  let payload;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: payload });
  for (const raw of res.headers.getSetCookie?.() ?? []) {
    const pair = raw.split(";")[0];
    const name = pair.split("=")[0];
    if (name === "lihuo_session" || name === "lihuo_csrf") jar.set(name, pair);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, json, text };
}

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const login = await call("POST", "/api/auth/login", { username: ADMIN_USER, password: ADMIN_PASS });
check("后端可登录", login.status === 200, `status=${login.status}`);

const signAndPut = async (buffer, opts = {}) => {
  const mime = opts.mime ?? "image/png";
  const declared = opts.declared ?? buffer.byteLength;
  const signed = await call("POST", "/api/media/sign", { mime, bytes: declared });
  if (signed.status !== 200) return { error: "sign_failed", signed };
  const put = await fetch(signed.json.data.uploadUrl, {
    method: "PUT",
    headers: { "content-type": opts.putMime ?? mime },
    body: buffer,
  });
  return { signed, put, key: signed.json.data.key };
};

console.log("\n[1] 正常上传");
{
  const r = await signAndPut(png);
  check("签名成功", r.signed?.status === 200 && Boolean(r.key), `status=${r.signed?.status}`);
  check("S3 接受 PUT", r.put?.status === 200 || r.put?.status === 204, `status=${r.put?.status}`);
  const commit = await call("POST", "/api/media/commit", { key: r.key });
  check("commit 成功", commit.status === 201 && commit.json?.data?.bytes === png.byteLength, commit.text.slice(0, 140));
  const again = await call("POST", "/api/media/commit", { key: r.key });
  check("重复 commit 幂等", again.status === 200 && again.json?.data?.duplicate === true, again.text.slice(0, 140));
  const urlRes = await call("GET", `/api/media/${encodeURIComponent(r.key)}/url`);
  check("可换取签名下载地址", urlRes.status === 200 && Boolean(urlRes.json?.data?.url));
}

console.log("\n[2] Content-Type 篡改与类型伪装");
{
  const jpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
    "base64",
  );
  // 声明 PNG、实际传 JPEG：头部（magic bytes）就会识别为 jpeg，必须被拒
  const r = await signAndPut(jpeg, { declared: jpeg.byteLength, putMime: "image/png" });
  console.log(`  · 观测：JPEG 冒充 PNG，PUT status=${r.put?.status}（存储不校验签名头，服务端必须兜底）`);
  if (r.key) {
    const commit = await call("POST", "/api/media/commit", { key: r.key });
    check(
      "服务端拒绝类型伪装",
      commit.status === 400 && ["image_format_mismatch", "mime_mismatch"].includes(commit.json?.error?.code),
      `status=${commit.status} ${commit.json?.error?.code ?? ""}`,
    );
  }
}

console.log("\n[3] 超过声明大小（Content-Length 是否被强制）");
{
  const bigger = Buffer.concat([png, Buffer.alloc(512, 0x41)]);
  const r = await signAndPut(bigger, { declared: png.byteLength });
  const putStatus = r.put?.status;
  console.log(`  · 观测：声明 ${png.byteLength}B，实传 ${bigger.byteLength}B，PUT status=${putStatus}`);
  const enforcedByStorage = putStatus >= 400;
  if (enforcedByStorage) {
    check("对象存储强制了签名中的 Content-Length", true, `status=${putStatus}`);
  } else {
    // 存储没拦住，必须由 commit 做二次校验
    const commit = await call("POST", "/api/media/commit", { key: r.key });
    check("存储未强制大小时，commit 二次拦截", commit.status === 413, `put=${putStatus} commit=${commit.status} ${commit.json?.error?.code ?? ""}`);
  }
}

console.log("\n[4] 过期上传凭证");
{
  const signed = await call("POST", "/api/media/sign", { mime: "image/png", bytes: png.byteLength });
  check("签发出短时效地址", signed.status === 200, `status=${signed.status}`);
  await new Promise((resolve) => setTimeout(resolve, 6500));
  const put = await fetch(signed.json.data.uploadUrl, { method: "PUT", headers: { "content-type": "image/png" }, body: png });
  console.log(`  · 观测：过期后 PUT status=${put.status}（部分实现不校验过期，服务端必须自己兜底）`);
  const commit = await call("POST", "/api/media/commit", { key: signed.json.data.key });
  check("过期意图无法 commit", commit.status === 400 && commit.json?.error?.code === "upload_expired", `status=${commit.status} ${commit.json?.error?.code ?? ""}`);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) {
  console.log("失败项：");
  for (const name of failed) console.log(`  - ${name}`);
  process.exit(1);
}
