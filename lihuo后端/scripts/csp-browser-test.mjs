#!/usr/bin/env node
/**
 * 浏览器回归：CSP 是否阻断主题脚本、页面能否正常加载、写请求是否带 CSRF。
 *
 * 用法：node scripts/csp-browser-test.mjs [baseUrl]
 * 依赖：本机 Edge（--headless=new + CDP），不打开可见窗口、不碰用户已有浏览器。
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EDGE = process.env.EDGE_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const APP = (process.argv[2] || "http://localhost:8080").replace(/\/+$/, "");
const USER = process.env.ADMIN_USER || "admin";
const PASS = process.env.ADMIN_PASS;
const PORT = 9450;
const PROFILE = mkdtempSync(join(tmpdir(), "lihuo-csp-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!PASS) {
  console.error("缺少 ADMIN_PASS");
  process.exit(2);
}

const child = spawn(
  EDGE,
  ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "about:blank"],
  { stdio: "ignore" },
);
child.unref();

for (let i = 0; i < 40; i += 1) {
  try {
    if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) break;
  } catch {
    /* 等待 */
  }
  await sleep(250);
}

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = targets.find((t) => t.type === "page") ?? targets[0];
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
const consoleErrors = [];
const cspViolations = [];

ws.addEventListener("message", (event) => {
  const msg = JSON.parse(event.data);
  if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
    const text = msg.params.entry.text || "";
    if (/Content Security Policy/i.test(text)) cspViolations.push(text.slice(0, 200));
    // 未登录时 /api/me 返回 401 是预期行为，不算脚本异常
    else if (!/Failed to load resource/i.test(text)) consoleErrors.push(text.slice(0, 200));
  }
  if (msg.method === "Runtime.exceptionThrown") {
    consoleErrors.push(String(msg.params.exceptionDetails?.exception?.description ?? "exception").slice(0, 200));
  }
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
  }
});
await new Promise((res, rej) => {
  ws.addEventListener("open", res, { once: true });
  ws.addEventListener("error", rej, { once: true });
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const i = ++id;
    pending.set(i, { resolve, reject });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
const ev = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  return r.result.value;
};

await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send("Page.enable");
await send("Runtime.enable");
await send("Log.enable");
await send("Network.setCacheDisabled", { cacheDisabled: true });

const results = [];
const check = (name, ok, extra = "") => {
  results.push(ok);
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || !extra ? "" : ` — ${extra}`}`);
};

// 先设置浅色偏好，验证主题脚本真的读了 localStorage
await send("Page.navigate", { url: `${APP}/login` });
await sleep(2500);
await ev(`localStorage.setItem("lihuo:theme_store", JSON.stringify({ state: { theme: "light" }, version: 0 }))`);

await send("Page.navigate", { url: `${APP}/login?t=${Date.now()}` });
await sleep(3000);

check("页面有内容渲染", (await ev(`document.getElementById("root")?.children.length > 0`)));
check("主题脚本已执行（light）", !(await ev(`document.documentElement.classList.contains("dark")`)));
check("theme-init.js 被加载", await ev(`performance.getEntriesByType("resource").some((e) => e.name.includes("/theme-init.js"))`));
check("无 CSP 拦截", cspViolations.length === 0, cspViolations.slice(0, 2).join(" | "));

await send("Page.navigate", { url: `${APP}/login?t=${Date.now()}` });
await sleep(2000);
const loginStatus = await ev(`fetch("/api/auth/login", {
  method: "POST", credentials: "include",
  headers: { "content-type": "application/json", "x-csrf-token": (document.cookie.match(/(?:^|; )lihuo_csrf=([^;]+)/)||[])[1] || "" },
  body: JSON.stringify({ username: ${JSON.stringify(USER)}, password: ${JSON.stringify(PASS)} })
}).then(async (r) => r.status)`);
check("同源登录接口可用", loginStatus === 200, `status=${loginStatus}`);

await send("Page.navigate", { url: `${APP}/canvas?t=${Date.now()}` });
await sleep(3500);
check("登录后进入画布页", await ev(`location.pathname === "/canvas"`));
check("页面无脚本异常", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));

const screenshot = join(mkdtempSync(join(tmpdir(), "lihuo-csp-evidence-")), "csp-browser.png");
writeFileSync(screenshot, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));

console.log("CSP screenshot:", screenshot);
ws.close();
child.kill();
await sleep(400);
try {
  rmSync(PROFILE, { recursive: true, force: true });
} catch {
  /* 忽略 */
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n结果：${results.length - failed} 通过 / ${failed} 失败`);
if (failed) process.exit(1);
