#!/usr/bin/env node
/**
 * 真实浏览器验收（独立 Chrome + CDP）：登录后打开 v1.0 新增页面，确认页面渲染且真实调用后端。
 * 不打开用户已有浏览器窗口。用法：node scripts/v1-pages-browser.mjs
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(WEB, "..");
const API_PORT = 3220, WEB_PORT = 3221, CDP_PORT = 3222;
const API = `http://127.0.0.1:${API_PORT}`;
const WEB_ORIGIN = `http://127.0.0.1:${WEB_PORT}`;
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const profile = mkdtempSync(join(tmpdir(), "lihuo-v1pages-"));
const dataDir = mkdtempSync(join(tmpdir(), "lihuo-v1db-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
const cleanup = () => { for (const c of children) { try { c.kill(); } catch { /* 已退出 */ } } try { rmSync(profile, { recursive: true, force: true }); } catch { /* 已清理 */ } };
process.on("exit", cleanup);
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); } };

async function waitFor(url, timeout = 25000) {
    const start = Date.now();
    while (Date.now() - start < timeout) { try { const r = await fetch(url); if (r.ok) return r; } catch { /* 未就绪 */ } await sleep(250); }
    throw new Error(`等待超时：${url}`);
}

const backend = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", "src/index.ts"], {
    cwd: join(ROOT, "lihuo后端"), stdio: "ignore",
    env: { ...process.env, LIHUO_PORT: String(API_PORT), LIHUO_HOST: "127.0.0.1", LIHUO_DB_DRIVER: "sqlite", LIHUO_DATA_DIR: dataDir,
        LIHUO_DB_FILE: "v1browser.db", LIHUO_LOG_LEVEL: "warn", LIHUO_PUBLIC_ORIGIN: API, LIHUO_CORS_ORIGINS: WEB_ORIGIN,
        LIHUO_MOCK_GATEWAY: "true", LIHUO_CHANNEL_ALLOW_MOCK: "true", LIHUO_SEED_DEMO: "true", LIHUO_ADMIN_USERNAME: "admin",
        LIHUO_ADMIN_PASSWORD: "Admin-Passw0rd!", LIHUO_ADMIN_QUOTA_CENTS: "100000", LIHUO_ALLOW_REGISTER: "true",
        LIHUO_PAYMENT_DRIVER: "mock", STORAGE_DRIVER: "local", LIHUO_DAILY_COST_CAP_CENTS: "0", LIHUO_RATE_LIMIT_PER_MINUTE: "100000" },
});
children.push(backend);
await waitFor(`${API}/health`);

const web = spawn(process.execPath, [join(ROOT, "scripts", "serve.mjs"), join(WEB, "dist"), String(WEB_PORT)], {
    cwd: WEB, stdio: "ignore", env: { ...process.env, LIHUO_CLOUD_API_URL: API },
});
children.push(web);
await waitFor(`${WEB_ORIGIN}/`);

// 登录：拿真实会话 Cookie，再注入浏览器
const csrfRes = await fetch(`${API}/api/auth/csrf`);
const csrfCookies = csrfRes.headers.getSetCookie?.() ?? [];
await csrfRes.text();
const csrf = csrfCookies.map((c) => c.split(";")[0]).find((c) => c.startsWith("lihuo_csrf="))?.split("=")[1] ?? "";
const loginRes = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": csrf, cookie: csrfCookies.map((c) => c.split(";")[0]).join("; ") }, body: JSON.stringify({ username: "admin", password: "Admin-Passw0rd!" }) });
const loginJson = await loginRes.json();
const sessionCookies = loginRes.headers.getSetCookie?.() ?? [];
check("后端管理员登录成功", loginRes.ok && loginJson.ok, JSON.stringify(loginJson).slice(0, 120));

const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "about:blank"], { stdio: "ignore" });
children.push(chrome);
let pages = null;
for (let i = 0; i < 60; i++) { try { pages = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json(); if (pages?.length) break; } catch { /* 未就绪 */ } await sleep(250); }
if (!pages?.length) throw new Error("Chrome CDP 未就绪");
const ws = new WebSocket(pages.find((p) => p.type === "page").webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.addEventListener("open", resolve, { once: true }); ws.addEventListener("error", reject, { once: true }); });
let nextId = 0; const pending = new Map(); const errors = [];
ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (!msg.id) { if (msg.method === "Runtime.exceptionThrown") errors.push(msg.params?.exceptionDetails?.text ?? "exception"); return; }
    const item = pending.get(msg.id); if (!item) return;
    pending.delete(msg.id); msg.error ? item.reject(new Error(msg.error.message)) : item.resolve(msg.result);
});
const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expression) => { const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "页面执行失败"); return r.result?.value; };

try {
    await send("Runtime.enable");
    await send("Network.enable");
    await send("Page.enable");
    // 注入真实会话 Cookie（domain 必须是页面所在域，后端 API 在另一端口用 CORS + credentials）
    for (const raw of sessionCookies) {
        const [pair] = raw.split(";"); const eq = pair.indexOf("="); const name = pair.slice(0, eq); const value = pair.slice(eq + 1);
        await send("Network.setCookie", { name, value, domain: "127.0.0.1", path: "/", httpOnly: name.includes("session") });
    }

    const cases = [
        { path: "/discovery", label: "灵感广场", expect: ["案例", "发布为案例"] },
        { path: "/agents", label: "智能体与技能", expect: ["技能", "智能体"] },
        { path: "/assets", label: "资产中心", expect: ["云端资产"] },
        { path: "/admin/membership", label: "后台会员管理", expect: ["套餐", "会员订单"] },
        { path: "/admin/discovery", label: "后台案例审核", expect: ["案例", "审核"] },
    ];
    for (const item of cases) {
        errors.length = 0;
        await send("Page.navigate", { url: `${WEB_ORIGIN}${item.path}` });
        await sleep(1600);
        const text = String(await evaluate("document.body.innerText || ''"));
        const hit = item.expect.every((word) => text.includes(word));
        check(`${item.label} 页面渲染（${item.path}）`, hit && !errors.length, `found=${item.expect.filter((w) => text.includes(w)).join(",")} errors=${errors.join("|")} text=${text.slice(0, 120)}`);
    }

    // 真实交互：在灵感广场点「发布为案例」应打开表单弹窗
    await send("Page.navigate", { url: `${WEB_ORIGIN}/discovery` });
    await sleep(1200);
    const clicked = await evaluate(`(() => {
        const button = [...document.querySelectorAll('button')].find((b) => b.innerText.includes('发布为案例'));
        if (!button) return false;
        button.click();
        return true;
    })()`);
    await sleep(600);
    const dialogText = String(await evaluate("document.querySelector('.ant-modal-body')?.innerText || ''"));
    check("点击「发布为案例」打开真实表单弹窗", clicked && dialogText.includes("标题"), `clicked=${clicked} text=${dialogText.slice(0, 100)}`);
} catch (e) {
    fail++; console.error("浏览器验收异常：", e);
} finally {
    ws.close();
}
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
