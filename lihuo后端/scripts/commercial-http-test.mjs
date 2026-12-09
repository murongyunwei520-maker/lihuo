import { fileURLToPath } from "node:url";
import { createTestFactors, enrollTestOperator } from "./test-admin-factors.mjs";
import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";

const web = process.env.MOVRA_TEST_WEB_URL;
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { format: "pem", type: "pkcs8" }, publicKeyEncoding: { format: "pem", type: "spki" } }).privateKey;
const provider = generateKeyPairSync("rsa", { modulusLength: 2048 });
const emails = new Map();
const mail = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const data = JSON.parse(Buffer.concat(chunks).toString());
  emails.set(data.to, data.text.match(/验证码：([\w-]+)/)?.[1]);
  res.writeHead(204).end();
});
await new Promise((resolve) => mail.listen(0, "127.0.0.1", resolve));
const dir = await mkdtemp(join(tmpdir(), "movra-commercial-"));
const publicOrigin = web || "http://localhost:33232";
const password = "Test-Passw0rd!";
Object.assign(process.env, {
  NODE_ENV: "test", LIHUO_DB_DRIVER: "sqlite", LIHUO_DATA_DIR: dir, STORAGE_DRIVER: "local",
  LIHUO_MOCK_GATEWAY: "true", LIHUO_CHANNEL_ALLOW_MOCK: "true", LIHUO_SEED_DEMO: "true", LIHUO_ALLOW_REGISTER: "true", LIHUO_INVITE_CODE: "",
  LIHUO_ADMIN_USERNAME: "admin", LIHUO_ADMIN_PASSWORD: password, LIHUO_NEW_USER_POINTS: "0", LIHUO_NEW_USER_QUOTA_CENTS: "0",
  LIHUO_PUBLIC_ORIGIN: publicOrigin, LIHUO_CORS_ORIGINS: web || publicOrigin, LIHUO_COOKIE_SECURE: "false", LIHUO_CSRF_ENFORCE: "true",
  MAIL_DRIVER: "webhook", MAIL_WEBHOOK_URL: `http://127.0.0.1:${mail.address().port}`, MAIL_WEBHOOK_TOKEN: "",
  PAYMENT_DRIVER: "alipay", ALIPAY_SANDBOX: "true", ALIPAY_APP_ID: "2021000000000011", ALIPAY_SELLER_ID: "2088000000000011",
  ALIPAY_PRIVATE_KEY: privateKey, ALIPAY_PUBLIC_KEY: provider.publicKey.export({ format: "pem", type: "spki" }),
  ALIPAY_NOTIFY_URL: "https://example.invalid/api/payments/alipay/notify",
});
const { buildApp } = await import("../src/app.ts");
const { env, prepareDirs } = await import("../src/env.ts");
const { seed } = await import("../src/seed.ts");
const { rawDb, closeDb } = await import("../src/db.ts");
const { initStorage } = await import("../src/core/storage.ts");
prepareDirs();
const app = await buildApp();
let factors, browser;
const check = (label, test) => { assert.ok(test, label); console.log(`✓ ${label}`); };

try {
  rawDb();
  await seed(app.log);
  await initStorage();
  const address = await app.listen({ host: "127.0.0.1", port: 33232 });
  const backendUrl = new URL(address);
  if (web && new URL(web).hostname === "localhost") backendUrl.hostname = "localhost";
  const api = backendUrl.origin;
  const client = () => {
    const cookies = new Map();
    return async (method, path, body, proof) => {
      const headers = { cookie: [...cookies.values()].join("; "), origin: publicOrigin };
      if (proof) headers["x-movra-admin-proof"] = proof;
      if (cookies.has(env.csrf.cookieName)) headers[env.csrf.headerName] = cookies.get(env.csrf.cookieName).split("=")[1];
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(`${api}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
      for (const cookie of res.headers.getSetCookie()) cookies.set(cookie.split("=")[0], cookie.split(";")[0]);
      return { status: res.status, location: res.headers.get("location"), json: res.headers.get("content-type")?.includes("application/json") ? await res.json() : null };
    };
  };
  const ok = (result) => { assert.ok(result.json?.ok, JSON.stringify(result)); return result.json.data; };
  const anon = client(), account = client(), buyer = client(), other = client();
  factors = await createTestFactors(fileURLToPath(new URL("..", import.meta.url)), publicOrigin);
  const { admin, operatorPage } = await enrollTestOperator(factors, account, "admin", password);
  ok(await buyer("POST", "/api/auth/register", { username: "buyer", password, email: "buyer@example.test" }));
  ok(await other("POST", "/api/auth/register", { username: "other", password, email: "other@example.test" }));
  const code = emails.get("buyer@example.test");
  check("邮件网关收到注册验证码", Boolean(code));
  check("未验证邮箱不能登录", (await anon("POST", "/api/auth/login", { username: "buyer@example.test", password })).status === 401);
  check("验证码一次性且不会给另一浏览器签发会话", ok(await anon("POST", "/api/auth/verify-email", { token: code })).verified && (await anon("POST", "/api/auth/verify-email", { token: code })).status === 400 && (await anon("GET", "/api/me")).status === 401);
  check("验证后邮箱大小写兼容登录，保存昵称保留验证状态", ok(await buyer("POST", "/api/auth/login", { username: "BUYER@example.test", password })).emailVerified && ok(await buyer("PATCH", "/api/me", { displayName: "买家", email: "buyer@example.test" })).emailVerified);

  const plan = { id: "commercial", name: "创作套餐", priceCents: 1234, days: 7, creditCents: 60, points: 21, entitlements: { agent_runs: 3 } };
  ok(await admin("POST", "/api/admin/membership/plans", plan));
  check("公开套餐由后台配置驱动", ok(await anon("GET", "/api/membership/plans")).items.some((row) => row.id === plan.id && row.points === 21 && row.days === 7));
  ok(await admin("PATCH", "/api/admin/models/demo-image", { accessTier: "member" }));
  const generation = { model: "demo-image", prompt: "会员校验", size: "1024x1024", n: 1 };
  const generate = () => buyer("POST", "/api/generate/image-generations", generation);
  check("未开会员的生成请求由服务端拒绝", (await generate()).json?.error?.code === "membership_required");
  const membershipOrder = ok(await buyer("POST", "/api/membership/orders", { planId: plan.id }));
  ok(await admin("POST", "/api/admin/membership/plans", { ...plan, priceCents: 2000, points: 50 }));
  const payPath = `/api/membership/orders/${membershipOrder.id}`;
  const checkout = new URL(ok(await buyer("POST", `${payPath}/checkout`, {})).checkoutUrl);
  const checkoutBody = JSON.parse(checkout.searchParams.get("biz_content"));
  check("支付宝收银台使用订单价格快照和正确的回调地址", checkoutBody.total_amount === "12.34" && checkoutBody.out_trade_no === membershipOrder.id && checkout.searchParams.get("notify_url") === env.payment.alipay.notifyUrl);
  check("只能查询或支付本人的订单", (await other("POST", `${payPath}/check`, {})).status === 404 && (await other("POST", `${payPath}/checkout`, {})).status === 404 && ok(await other("GET", "/api/membership/orders")).total === 0);
  check("支付宝模式关闭模拟支付入口", (await buyer("POST", `${payPath}/mock-pay`, {})).status === 404 && (await anon("POST", "/api/payments/mock/callback", {})).status === 404);

  const notify = (orderId, amount, options = {}) => {
    const fields = { out_trade_no: orderId, trade_no: `test_${orderId}`, trade_status: "TRADE_SUCCESS", app_id: env.payment.alipay.appId, seller_id: env.payment.alipay.sellerId, total_amount: amount, ...options.fields };
    const canonical = Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join("&");
    const signature = sign("RSA-SHA256", Buffer.from(canonical), options.invalidSignature ? createPrivateKey(privateKey) : provider.privateKey).toString("base64");
    return fetch(`${api}/api/payments/alipay/notify`, { method: "POST", body: new URLSearchParams({ ...fields, sign_type: "RSA2", sign: signature }) });
  };
  check("通知拒绝错误签名、商户和金额", (await notify(membershipOrder.id, "12.34", { invalidSignature: true })).status === 401 && (await notify(membershipOrder.id, "12.34", { fields: { seller_id: "wrong" } })).status === 400 && (await notify(membershipOrder.id, "12.35")).status === 400);
  const memberCallbacks = await Promise.all([notify(membershipOrder.id, "12.34"), notify(membershipOrder.id, "12.34")]);
  const active = ok(await buyer("GET", "/api/membership/me")).membership;
  check("重复 RSA2 通知只开通一次，会员有效期与积分采用订单快照", (await Promise.all(memberCallbacks.map((response) => response.text()))).every((value) => value === "success") && active.expiresAt - active.startedAt === 7 * 86400 && active.entitlements[0].key === "agent_runs" && ok(await buyer("GET", "/api/me/points")).balance === 21);
  const before = ok(await buyer("GET", "/api/me")).quotaCents;
  const imageGeneration = await generate();
  check("会员生成使用现有额度账本扣费", imageGeneration.status === 200 && ok(await buyer("GET", "/api/me")).quotaCents < before);

  const pack = ok(await admin("POST", "/api/admin/point-packages", { name: "联调积分", priceCents: 250, points: 5, bonusPoints: 1, creditCents: 25 }));
  const pointOrder = ok(await buyer("POST", "/api/point-orders", { packageId: pack.id })).order;
  const pointPath = `/api/point-orders/${pointOrder.id}`;
  check("支付宝积分订单仅由渠道确认", (await buyer("POST", `${pointPath}/cancel`, {})).status === 409 && (await admin("POST", `/api/admin/point-orders/${pointOrder.id}/confirm`, {})).status === 409);
  const pointCallbacks = await Promise.all([notify(pointOrder.id, "2.50"), notify(pointOrder.id, "2.50")]);
  check("重复充值通知只入账一次并可查订单", (await Promise.all(pointCallbacks.map((response) => response.text()))).every((value) => value === "success") && ok(await buyer("GET", "/api/me/points")).balance === 27 && ok(await buyer("GET", "/api/me/point-orders")).items[0].status === "paid");

  const picture = await sharp({ create: { width: 5, height: 5, channels: 3, background: "purple" } }).png().toBuffer();
  const clipPath = process.env.MOVRA_TEST_VIDEO || new URL("../../web/test/stage5_4_1/fixtures/valid-1280x720-5s.mp4", import.meta.url);
  const clip = await readFile(clipPath);
  const upload = async (user, mime, bytes) => {
    const ticket = ok(await user("POST", "/api/media/sign", { mime, bytes: bytes.length }));
    const url = new URL(ticket.uploadUrl);
    const headers = new Headers(ticket.headers);
    if (!headers.has("content-type")) headers.set("content-type", mime);
    const stored = await fetch(`${api}${url.pathname}${url.search}`, { method: "PUT", headers, body: bytes });
    assert.ok(stored.ok, await stored.text());
    return ok(await user("POST", "/api/media/commit", { key: ticket.key, bytes: bytes.length, mime })).key;
  };
  const [cover, privateCover, video] = await Promise.all([upload(admin, "image/png", picture), upload(other, "image/png", picture), upload(admin, "video/mp4", clip)]);
  const draft = { title: "视频商业联调", category: "测试", coverMediaKey: cover, videoMediaKey: video, prompt: "测试内容", model: "demo-video", params: { duration: 5 }, workflow: { nodes: [{ id: "one", type: "video" }] } };
  check("禁止普通用户直接发布和发布他人媒体", (await buyer("POST", "/api/admin/discovery", draft)).status === 403 && (await admin("POST", "/api/admin/discovery", { ...draft, coverMediaKey: privateCover })).status === 400);
  const scenario = ok(await admin("POST", "/api/admin/discovery", draft));
  const discovery = `/api/discovery/cases/${scenario.id}`;
  const target = await anon("GET", `${discovery}/media/video`);
  const media = new URL(target.location);
  const mediaResponse = await fetch(`${api}${media.pathname}${media.search}`, { headers: { range: "bytes=0-63" } });
  check("后台发布后游客可读案例和签名视频，任意私有媒体仍被拦截", target.status === 302 && [200, 206].includes(mediaResponse.status) && mediaResponse.headers.get("content-type") === "video/mp4" && ok(await anon("GET", discovery)).params.duration === 5 && (await other("GET", `/api/media/${encodeURIComponent(cover)}/url`)).status === 404);
  await mediaResponse.body.cancel();
  const snapshot = ok(await buyer("GET", `${discovery}/reuse`));
  check("复用保留参数并重映射工作流 ID", snapshot.params.duration === 5 && snapshot.nodes[0].id !== "one");

  if (web) {
    const { chromium } = await import("../../desktop/node_modules/playwright-core/index.mjs");
    browser = await chromium.launch({ channel: "msedge", headless: true });
    const ctx = await browser.newContext();
    await ctx.addInitScript((url) => { window.__RUNTIME_CONFIG__ = { LIHUO_SERVER_URL: url }; }, api);
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(`${web}/login`);
    await page.getByRole("button", { name: "没有账号？注册" }).click();
    await page.getByLabel("用户名").fill("browser-user");
    await page.getByLabel("密码", { exact: true }).fill(password);
    await page.getByLabel("确认密码").fill(password);
    await page.getByLabel("邮箱").fill("browser@example.test");
    const registration = page.waitForResponse((response) => response.url().endsWith("/api/auth/register") && response.request().method() === "POST");
    await page.getByRole("button", { name: "注册并登录" }).click();
    const browserUser = (await (await registration).json()).data;
    await page.waitForURL("**/verify-email?*");
    await page.getByLabel("邮件验证码").fill(emails.get("browser@example.test"));
    await page.getByRole("button", { name: "验证邮箱", exact: true }).click();
    await page.getByText("邮箱已验证", { exact: true }).waitFor();
    await page.goto(`${web}${discovery.replace("/api/discovery/cases", "/discovery")}`);
    await page.waitForFunction(() => document.querySelector("video[controls]")?.readyState >= 1);
    await page.getByRole("link", { name: "同款生成" }).click();
    await page.waitForURL("**/video");
    await page.waitForFunction(() => Array.from(document.querySelectorAll("textarea")).some((node) => node.value === "测试内容"));
    ok(await admin("POST", `/api/admin/users/${browserUser.id}/credit`, { amountCents: 100, reason: "浏览器联调额度" }));
    const videoRequest = page.waitForResponse((response) => response.url().endsWith("/api/generate/video-generations") && response.request().method() === "POST");
    await page.getByRole("button", { name: "开始生成", exact: true }).click();
    const submitted = await videoRequest;
    const sent = submitted.request().postDataJSON();
    check("独立 Edge 注册、邮箱验证、视频解码和同款生成真实请求通过", submitted.status() === 202 && sent.model === "demo-video" && sent.duration === 5 && sent.prompt === "测试内容");
    await page.goto(`${web}/membership`);
    await page.getByRole("button", { name: "立即订阅" }).click();
    check("独立 Edge 会员购买生成可用支付宝链接", new URL(await page.getByRole("link", { name: "前往支付宝" }).getAttribute("href")).origin === "https://openapi-sandbox.dl.alipaydev.com");

    const adminPage = operatorPage;
    await adminPage.addInitScript((url) => { window.__RUNTIME_CONFIG__ = { LIHUO_SERVER_URL: url }; }, api);
    adminPage.setDefaultTimeout(15000);
    await adminPage.goto(`${web}/login?next=/admin/discovery`);
    await adminPage.getByLabel("用户名或已验证邮箱").fill("admin");
    await adminPage.getByLabel("密码").fill(password);
    await adminPage.getByRole("button", { name: /^登\s*录$/ }).click();
    await adminPage.getByRole("button", { name: "发布案例", exact: true }).click();
    const drawer = adminPage.getByRole("dialog", { name: "发布案例" });
    await drawer.getByLabel("标题").fill("浏览器发布图片");
    await drawer.getByLabel("提示词").fill("测试图片同款");
    await drawer.getByLabel("模型参数（JSON）").fill('{"size":"1024x1024","quality":"high"}');
    await drawer.locator('input[type="file"][accept="image/*"]').setInputFiles({ name: "sample.png", mimeType: "image/png", buffer: picture });
    await drawer.getByRole("combobox").press("ArrowDown");
    await drawer.getByRole("combobox").press("Enter");
    await drawer.getByRole("button", { name: "发布到广场" }).click();
    await adminPage.getByText("浏览器发布图片", { exact: true }).waitFor();
    await page.goto(`${web}/discovery`);
    await page.getByRole("link", { name: "浏览器发布图片", exact: true }).last().click();
    await page.waitForFunction(() => document.querySelector('img[alt="浏览器发布图片"]')?.naturalWidth > 0);
    check("独立 Edge 运营后台上传图片并发布，其他账号可立即浏览", true);

    for (const path of ["/canvas", "/doubao", "/drama", "/account", "/membership", "/points"]) {
      const response = await page.goto(`${web}${path}`);
      await page.locator("#root").locator(":scope > *").first().waitFor({ state: "attached" });
      check(`入口烟雾回归 ${path}`, response.ok() && !await page.getByText("Unexpected Application Error!", { exact: true }).count());
    }
  }

  ok(await admin("POST", `/api/admin/discovery/${scenario.id}/review`, { action: "takedown" }));
  check("下架后公开接口停止签发媒体地址", (await anon("GET", `${discovery}/media/video`)).status === 404);
} finally {
  await factors?.close();
  await browser?.close();
  app.server.closeAllConnections();
  await app.close();
  closeDb();
  mail.closeAllConnections();
  mail.close();
}
