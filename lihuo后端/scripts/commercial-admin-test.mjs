import { fileURLToPath } from "node:url";
import { createTestFactors, enrollTestOperator } from "./test-admin-factors.mjs";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlipaySdk } from "alipay-sdk";

const dbKind = process.env.MOVRA_TEST_DB === "postgres" ? "postgres" : "sqlite";
const web = process.env.MOVRA_ADMIN_TEST_WEB;
if (dbKind === "postgres" && process.env.PGDATABASE !== "movra_admin_test") throw new Error("请使用独立的 movra_admin_test 数据库");
const appKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const providerKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKey = appKey.privateKey.export({ type: "pkcs8", format: "pem" });
const publicKey = providerKey.publicKey.export({ type: "spki", format: "pem" });
const password = "Test-Passw0rd!";
const origin = web || "http://localhost:33237";
const trades = new Map();
const refunded = new Map();
let beforeTradeReply;
let confirm = true, refundCalls = 0, tamper = false;
const signText = (text) => sign("RSA-SHA256", Buffer.from(text), providerKey.privateKey).toString("base64");
const canonical = (fields) => Object.keys(fields).sort().map((key) => `${key}=${fields[key]}`).join("&");

const gateway = createServer(async (req, res) => {
  try {
    const query = new URL(req.url, "http://localhost").searchParams;
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const body = new URLSearchParams(Buffer.concat(buffers).toString());
    const fields = Object.fromEntries([...query, ...body]);
    const signature = fields.sign;
    delete fields.sign;
    assert.ok(verify("RSA-SHA256", Buffer.from(canonical(fields)), appKey.publicKey, Buffer.from(signature, "base64")), "SDK 请求签名");
    const content = JSON.parse(fields.biz_content);
    const id = content.out_trade_no;
    let payload;
    if (fields.method === "alipay.trade.query") payload = trades.get(id) ?? { code: "40004", sub_code: "ACQ.TRADE_NOT_EXIST" };
    else if (fields.method === "alipay.trade.refund") {
      refundCalls++;
      assert.equal(content.out_request_no, `refund_${id}`);
      const record = { code: "10000", out_trade_no: id, out_request_no: content.out_request_no, refund_amount: content.refund_amount, refund_status: "REFUND_SUCCESS" };
      refunded.set(id, record);
      payload = { code: "10000", fund_change: "Y" };
    } else {
      assert.equal(fields.method, "alipay.trade.fastpay.refund.query");
      payload = confirm ? refunded.get(id) ?? { code: "40004" } : { code: "10000", refund_status: "REFUND_PROCESSING" };
    }
    if (fields.method === "alipay.trade.query" && beforeTradeReply) await beforeTradeReply();
    const data = JSON.stringify(payload);
    res.writeHead(200, { "content-type": "application/json" }).end(`{"${fields.method.replaceAll(".", "_")}_response":${data},"sign":"${signText(tamper ? "invalid" : data)}"}`);
  } catch (error) {
    console.error(error.message);
    res.writeHead(500).end();
  }
});
await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
const realFormatUrl = AlipaySdk.prototype.formatUrl;
AlipaySdk.prototype.formatUrl = function (_, params) {
  return realFormatUrl.call(this, `http://127.0.0.1:${gateway.address().port}/gateway.do`, params);
};
const dir = await mkdtemp(join(tmpdir(), "movra-admin-"));
Object.assign(process.env, {
  NODE_ENV: "test", LIHUO_DB_DRIVER: dbKind, LIHUO_DATA_DIR: dir, STORAGE_DRIVER: "local", LIHUO_LOG_LEVEL: "error", RATE_LIMIT_PER_MINUTE: "100000",
  LIHUO_MOCK_GATEWAY: "true", LIHUO_SEED_DEMO: "true", LIHUO_ADMIN_USERNAME: "admin", LIHUO_ADMIN_PASSWORD: password,
  LIHUO_PUBLIC_ORIGIN: origin, LIHUO_CORS_ORIGINS: origin, LIHUO_COOKIE_SECURE: "false", LIHUO_CSRF_ENFORCE: "true",
  PAYMENT_DRIVER: "alipay", ALIPAY_SANDBOX: "true", ALIPAY_APP_ID: "2021000000000011", ALIPAY_SELLER_ID: "2088000000000001",
  ALIPAY_PRIVATE_KEY: privateKey, ALIPAY_PUBLIC_KEY: publicKey, ALIPAY_NOTIFY_URL: "https://example.invalid/api/payments/alipay/notify",
});
const { env, prepareDirs } = await import("../src/env.ts");
const { buildApp } = await import("../src/app.ts");
const { rawDb, closeDb, now } = await import("../src/db.ts");
const { execute, closeDatabase, queryOne } = await import("../src/dal/index.ts");
const { seed } = await import("../src/seed.ts");
const { migrateUp } = await import("../src/dal/migration-runner.ts");
const { initStorage } = await import("../src/core/storage.ts");
prepareDirs();
const app = await buildApp();
let checks = 0, factors;
const check = (name, value) => { assert.ok(value, name); checks++; console.log(`✓ ${name}`); };

try {
  if (dbKind === "postgres") await migrateUp();
  else rawDb();
  await seed(app.log);
  await initStorage();
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const backendUrl = new URL(address);
  if (web && new URL(web).hostname === "localhost") backendUrl.hostname = "localhost";
  const api = backendUrl.origin;
  const client = () => {
    const cookies = new Map();
    return async (method, path, data, proof) => {
      const headers = { cookie: [...cookies.values()].join("; "), origin };
      if (proof) headers["x-movra-admin-proof"] = proof;
      if (cookies.has(env.csrf.cookieName)) headers[env.csrf.headerName] = cookies.get(env.csrf.cookieName).split("=")[1];
      if (data !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(`${api}${path}`, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
      for (const cookie of res.headers.getSetCookie()) cookies.set(cookie.split("=")[0], cookie.split(";")[0]);
      return { status: res.status, json: await res.json() };
    };
  };
  const ok = (res) => { assert.ok(res.json.ok, JSON.stringify(res)); return res.json.data; };
  const account = client(), guest = client(), buyer = client();
  factors = await createTestFactors(fileURLToPath(new URL("..", import.meta.url)), origin);
  const { admin, operatorPage } = await enrollTestOperator(factors, account, "admin", password);
  const user = ok(await admin("POST", "/api/admin/users", { username: `buyer${now()}`, password, role: "user", quotaCents: 0 }));
  ok(await buyer("POST", "/api/auth/login", { username: user.username, password }));
  const commerce = "/api/admin/commerce";
  check("匿名与普通用户无法读取或修改商业化后台", (await guest("GET", `${commerce}/alipay`)).status === 401 && (await buyer("PATCH", `${commerce}/alipay`, { enabled: false })).status === 403 && (await buyer("GET", `${commerce}/finance`)).status === 403);
  const config = ok(await admin("POST", `${commerce}/alipay/check`, {}));
  check("配置检查区分沙箱且不返回密钥", config.ready && config.environment === "sandbox" && config.appId === env.payment.alipay.appId && !JSON.stringify(config).includes("-----BEGIN") && !Object.hasOwn(config, "privateKey") && !Object.hasOwn(config, "publicKey"));
  const pack = ok(await admin("POST", "/api/admin/point-packages", { name: "验收充值", priceCents: 300, points: 11, creditCents: 9 }));
  const plan = ok(await admin("POST", "/api/admin/membership/plans", { id: "admin-test", name: "验收会员", priceCents: 600, days: 7, points: 10, creditCents: 10, entitlements: { agent_runs: 2 } }));
  const points = ok(await buyer("POST", "/api/point-orders", { packageId: pack.id })).order;
  const member = ok(await buyer("POST", "/api/membership/orders", { planId: plan.id }));
  const testCheckout = ok(await admin("POST", `${commerce}/alipay/sandbox-checkout`, { orderId: points.id }));
  check("支付测试签发既有待支付沙箱订单，保留原金额且不改订单状态", testCheckout.environment === "sandbox"
    && JSON.parse(new URL(testCheckout.checkoutUrl).searchParams.get("biz_content")).total_amount === "3.00"
    && ok(await admin("GET", `${commerce}/orders/${points.id}`)).status === "pending");
  ok(await admin("PATCH", `${commerce}/alipay`, { enabled: false }));
  check("暂停在后端生效且封住新订单和收银台", !(ok(await admin("GET", `${commerce}/alipay`))).enabled && ok(await buyer("GET", "/api/point-packages")).paymentDriver === "unavailable" && (await buyer("POST", `/api/point-orders/${points.id}/checkout`, {})).status === 503 && (await buyer("POST", "/api/membership/orders", { planId: plan.id })).status === 503);

  const notify = async (id, amount, valid = true) => {
    const fields = { out_trade_no: id, trade_no: `test_${id}`, total_amount: amount, trade_status: "TRADE_SUCCESS", app_id: env.payment.alipay.appId, seller_id: env.payment.alipay.sellerId };
    trades.set(id, { code: "10000", ...fields });
    return fetch(`${api}/api/payments/alipay/notify`, { method: "POST", body: new URLSearchParams({ ...fields, sign_type: "RSA2", sign: valid ? signText(canonical(fields)) : "invalid" }) });
  };
  check("暂停仍接收已生成订单的真实 RSA2 通知", await (await notify(points.id, "3.00")).text() === "success" && await (await notify(member.id, "6.00")).text() === "success");
  check("拒绝伪造通知并仅写脱敏审计", (await notify(points.id, "3.00", false)).status === 401 && ok(await admin("GET", `${commerce}/alipay/callbacks`)).items.some((row) => row.result === "invalid_signature"));
  check("沙箱订单在真实 SDK 查单可见，回包签名验真", ok(await admin("POST", `${commerce}/alipay/test`, { orderId: points.id })).status === "paid");
  tamper = true;
  check("SDK 拒绝签名不符的查单响应", (await admin("POST", `${commerce}/alipay/test`, { orderId: points.id })).status === 502);
  tamper = false;
  const list = ok(await admin("GET", `${commerce}/orders?kind=points&environment=sandbox&status=paid&q=${user.username}`));
  check("订单搜索、状态和环境过滤，详情分开展示积分与生成额度", list.total === 1 && list.items[0].id === points.id && ok(await admin("GET", `${commerce}/orders/${points.id}`)).creditCents === 9);
  check("沙箱收款和本地模拟收款不计入现金收入", ok(await admin("GET", `${commerce}/finance`)).items.length === 0);
  await execute(`INSERT INTO point_orders (id, user_id, package_id, package_name, price_cents, points, credit_cents, status, payment_method, paid_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, 'paid', 'manual', ?, ?, ?)`, [`po_manual_${user.id}`, user.id, pack.id, pack.name, 140, now(), now(), now()]);
  check("人工确认订单进入现金收入，积分与生成额度分别查询", ok(await admin("GET", `${commerce}/finance`)).items[0].netCents === 140 && ok(await admin("GET", `${commerce}/finance/entries?type=points`)).items[0].amount === 10 && ok(await admin("GET", `${commerce}/finance/entries?type=credit`)).items[0].amount === 10);

  confirm = false;
  const refundPath = (id) => `${commerce}/orders/${id}/refund`;
  check("未确认退款保留待确认，积分和额度仅回收一次", ok(await admin("POST", refundPath(points.id), { reason: "沙箱回归" })).status === "refund_pending" && ok(await buyer("GET", "/api/me/points")).balance === 10 && ok(await buyer("GET", "/api/me")).quotaCents === 10);
  check("查询退款不发起退款请求", ok(await admin("POST", refundPath(points.id), { queryOnly: true })).status === "refund_pending" && refundCalls === 1);
  confirm = true;
  const replays = await Promise.all([admin("POST", refundPath(points.id), { queryOnly: true }), admin("POST", refundPath(points.id), { queryOnly: true })]);
  check("并发查询使用同一退款单并幂等完成", replays.every((res) => ok(res).status === "refunded") && refundCalls === 1 && ok(await buyer("GET", "/api/me/points")).balance === 10);
  check("会员退款确认后撤销会员权益并回收赠送积分和额度", ok(await admin("POST", refundPath(member.id), { reason: "沙箱回归" })).status === "refunded" && ok(await buyer("GET", "/api/membership/me")).membership === null && ok(await buyer("GET", "/api/me/points")).balance === 0 && ok(await buyer("GET", "/api/me")).quotaCents === 0);
  ok(await admin("PATCH", `${commerce}/alipay`, { enabled: true }));
  const first = ok(await buyer("POST", "/api/membership/orders", { planId: plan.id }));
  await notify(first.id, "6.00");
  const renewal = ok(await buyer("POST", "/api/membership/orders", { planId: plan.id }));
  await notify(renewal.id, "6.00");
  const before = ok(await buyer("GET", "/api/membership/me")).membership;
  ok(await admin("POST", refundPath(first.id), { reason: "退回前一续期" }));
  const after = ok(await buyer("GET", "/api/membership/me")).membership;
  check("退回较早续期只扣其剩余时间，保留后续已付会员期", after.id === before.id && before.expiresAt - after.expiresAt >= 7 * 86400 - 5 && after.entitlements[0].periodEnd === after.expiresAt);
  ok(await admin("POST", refundPath(renewal.id), { reason: "退回最后续期" }));
  check("退款操作写审计日志且无法由普通账户执行", (await buyer("POST", refundPath(member.id), { reason: "拒绝" })).status === 403 && ok(await admin("GET", "/api/admin/audit-logs?action=payment.refund.prepare")).items.some((row) => row.target === member.id));
  const cutoff = Math.floor((now() + 28800) / 86400) * 86400 - 28800;
  const fixture = async (endpoint, status, cost, created, settled) => execute(`INSERT INTO usage_records (user_id, model, endpoint, status, reserved_cents, cost_cents, prompt_tokens, completion_tokens, gateway_request_id, gateway_quota, created_at, settled_at) VALUES (?, '账单测试模型', ?, ?, 99, ?, 2, 3, 'test-usage', 4, ?, ?)`, [user.id, endpoint, status, cost, created, settled]);
  for (let index = 0; index < 103; index++) await fixture("chat/stream", "settled", 2, cutoff, cutoff);
  await fixture("chat", "reserved", 999, cutoff, null);
  await fixture("chat", "settled", 3, cutoff - 1, cutoff);
  const stats = ok(await admin("GET", "/api/admin/stats"));
  check("总览跨百条全量统计，区分请求时间和结算时间", stats.today.calls === 104 && stats.today.costCents === 209);
  const usage = ok(await admin("GET", "/api/admin/usage?page=2&limit=20&q=test-usage"));
  check("近期流水服务端分页且保留费用、Token、时间、流式和上游额度字段契约", usage.total === 105 && usage.items.length === 20 && usage.items[0].prompt_tokens === 2 && Number(usage.items[0].created_at) === cutoff && Number(usage.items[0].gateway_quota) === 4);
  check("渠道启停、模型及套餐操作留痕", ok(await admin("GET", "/api/admin/audit-logs?action=payment.alipay.toggle")).total > 0 && ok(await admin("GET", "/api/admin/audit-logs?action=point_package.create")).total > 0 && ok(await admin("GET", "/api/admin/audit-logs?action=membership.plan.save")).total > 0);

  if (web) {
    const page = operatorPage;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript((url) => { window.__RUNTIME_CONFIG__ = { LIHUO_SERVER_URL: url }; }, api);
    page.setDefaultTimeout(15000);
    page.on("pageerror", (error) => console.error("浏览器异常：", error.message));
    await page.goto(`${web}/login?next=/admin`);
    await page.getByLabel("用户名或已验证邮箱").fill("admin");
    await page.getByLabel("密码").fill(password);
    await page.getByRole("button", { name: /^登\s*录$/ }).click();
    await page.getByText("今日请求", { exact: true }).waitFor();
    await page.getByText("2 / 3", { exact: true }).first().waitFor();
    check("浏览器总览正确渲染流水数字和空值", !/Invalid Date|undefined \/ undefined|¥NaN/.test(await page.locator("body").innerText()));
    const routes = [["channels", "渠道管理"], ["provider-governance", "供应商管理"], ["usage-reviews", "用量审核"], ["models", "模型中心"], ["users", "用户中心"], ["points", "积分管理"], ["quotas", "额度管理"], ["membership", "会员管理"], ["discovery", "灵感广场审核"], ["logs", "操作日志"], ["settings", "系统设置"], ["payment-channels", "支付渠道管理"], ["point-orders", "积分充值订单"], ["membership-orders", "会员购买订单"], ["refunds", "退款管理"], ["finance", "财务流水与收入统计"]];
    for (const [path, name] of routes) {
      await page.goto(`${web}/admin/${path}`);
      await page.getByRole("heading", { name, exact: true }).first().waitFor().catch(async (error) => {
        console.error((await page.locator("body").innerText()).slice(0, 1200));
        throw error;
      });
      await page.waitForLoadState("networkidle");
      check(`后台页面 ${name}`, !/Unexpected Application Error!|Invalid Date|¥NaN|加载失败/.test(await page.locator("body").innerText()));
    }
    await page.goto(`${web}/admin/payment-channels`);
    await page.getByRole("button", { name: /检查配置/ }).click().catch(async (error) => {
      console.error((await page.locator("body").innerText()).slice(0, 1200));
      throw error;
    });
    await page.getByText("本地配置检查通过", { exact: true }).waitFor();
    await page.getByLabel("订单号", { exact: true }).fill(points.id);
    await page.getByRole("button", { name: "测试网关查单", exact: true }).click();
    await page.getByText(/支付宝沙箱 · 状态 paid/).waitFor();
    check("浏览器配置检查与网关测试按钮完成真实 HTTP 操作", true);
    const sandboxOrder = ok(await buyer("POST", "/api/point-orders", { packageId: pack.id })).order;
    await page.getByLabel("订单号", { exact: true }).fill(sandboxOrder.id);
    await page.getByRole("button", { name: "生成沙箱收银台", exact: true }).click();
    check("浏览器生成可打开的沙箱收银台链接", (await page.getByRole("link", { name: "前往支付宝沙箱" }).getAttribute("href")).includes("gateway.do"));
    await page.goto(`${web}/admin/refunds`);
    await page.getByRole("button", { name: points.id }).click();
    await page.getByText("订单详情", { exact: true }).waitFor();
    await page.getByRole("button", { name: "查询支付状态" }).click();
    await page.getByText("渠道状态：已支付", { exact: true }).waitFor();
    await page.setViewportSize({ width: 820, height: 760 });
    await page.goto(`${web}/admin/finance`);
    await page.getByRole("heading", { name: "财务流水与收入统计" }).waitFor();
    check("订单详情和查单按钮生效，窄屏后台可访问账本", await page.getByLabel("选择账本").count() === 1);
  }
  const verifier = client();
  const operator = ok(await admin("POST", "/api/admin/users", { username: `verifier${now()}`, password, role: "admin", quotaCents: 0 }));
  const { admin: checkAsVerifier } = await enrollTestOperator(factors, verifier, operator.username, password);
  const pending = ok(await buyer("POST", "/api/point-orders", { packageId: pack.id })).order;
  trades.set(pending.id, { code: "10000", out_trade_no: pending.id, trade_no: `test_${pending.id}`,
    total_amount: "3.00", trade_status: "TRADE_SUCCESS", seller_id: env.payment.alipay.sellerId });
  const checkPath = `${commerce}/orders/${pending.id}/check`;
  const priorPoints = ok(await buyer("GET", "/api/me/points")).balance;
  const priorQuota = ok(await buyer("GET", "/api/me")).quotaCents;
  beforeTradeReply = async () => { ok(await verifier("POST", "/api/auth/logout", {})); };
  const revokedCheck = await checkAsVerifier("POST", checkPath, {});
  beforeTradeReply = undefined;
  check("查单期间撤销管理员会话不会确认付款或改账", revokedCheck.status === 403
    && (await queryOne("SELECT status FROM point_orders WHERE id=?", [pending.id])).status === "pending"
    && ok(await buyer("GET", "/api/me/points")).balance === priorPoints
    && ok(await buyer("GET", "/api/me")).quotaCents === priorQuota);
  const confirmed = ok(await admin("POST", checkPath, {}));
  const repeated = ok(await admin("POST", checkPath, {}));
  check("有效查单确认付款且重复请求只记账一次", confirmed.order.status === "paid" && repeated.order.status === "paid"
    && ok(await buyer("GET", "/api/me/points")).balance === priorPoints + 11
    && ok(await buyer("GET", "/api/me")).quotaCents === priorQuota + 9);

  const race = ok(await buyer("POST", "/api/point-orders", { packageId: pack.id })).order;
  assert.equal(await (await notify(race.id, "3.00")).text(), "success");
  const callsBefore = refundCalls;
  beforeTradeReply = async () => { ok(await account("POST", "/api/auth/logout", {})); };
  const denied = await admin("POST", refundPath(race.id), { reason: "模拟查单期间注销" });
  check("查单期间撤销会话不会回收权益或发出退款", denied.status === 403 && refundCalls === callsBefore
    && (await queryOne("SELECT status FROM point_orders WHERE id=?", [race.id])).status === "paid");
  console.log(`${dbKind}: ${checks} 项通过`);
} finally {
  await factors?.close();
  app.server.closeAllConnections();
  await app.close();
  await closeDatabase();
  if (dbKind === "sqlite") closeDb();
  AlipaySdk.prototype.formatUrl = realFormatUrl;
  gateway.closeAllConnections();
  gateway.close();
}
