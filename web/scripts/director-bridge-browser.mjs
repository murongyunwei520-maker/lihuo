#!/usr/bin/env node
/**
 * 真实浏览器（独立 Chrome + CDP）验证 3D 子应用 v2 回传桥接。
 * 不打开用户已有浏览器窗口；只用独立临时 profile。
 * 用法：node scripts/director-bridge-browser.mjs
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 3412;
const CDP_PORT = 3403;
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const profile = mkdtempSync(join(tmpdir(), "lihuo-director-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
const cleanup = () => { for (const child of children) { try { child.kill(); } catch { /* 已退出 */ } } try { rmSync(profile, { recursive: true, force: true }); } catch { /* 已清理 */ } };
process.on("exit", cleanup);

async function waitFor(url, timeout = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        try { const res = await fetch(url); if (res.ok) return res; } catch { /* 未就绪 */ }
        await sleep(250);
    }
    throw new Error(`等待超时：${url}`);
}

const server = spawn(process.execPath, [resolve(WEB, "..", "scripts", "serve.mjs"), join(WEB, "dist"), String(PORT)], { cwd: WEB, stdio: "ignore" });
children.push(server);
await waitFor(`http://127.0.0.1:${PORT}/`);

const chrome = spawn(CHROME, [
    "--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "about:blank",
], { stdio: "ignore" });
children.push(chrome);

let pages = null;
for (let i = 0; i < 60; i++) {
    try { pages = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json(); if (pages?.length) break; } catch { /* 未就绪 */ }
    await sleep(250);
}
if (!pages?.length) throw new Error("Chrome CDP 未就绪");
const ws = new WebSocket(pages.find((p) => p.type === "page").webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.addEventListener("open", resolve, { once: true }); ws.addEventListener("error", reject, { once: true }); });
let nextId = 0;
const pending = new Map();
ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (!msg.id) return;
    const item = pending.get(msg.id);
    if (!item) return;
    pending.delete(msg.id);
    msg.error ? item.reject(new Error(msg.error.message)) : item.resolve(msg.result);
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "页面执行失败");
    return result.result?.value;
};

let pass = 0, fail = 0;
const check = (name, ok, extra = "") => { if (ok) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`); } };

try {
    await send("Page.enable");
    await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/director-3d/` });
    await sleep(2500);
    const hasBridge = await evaluate("typeof window.__lihuoDirectorV2 === 'function'");
    check("3D 子应用真实页面加载了 v2 桥接", hasBridge);

    const captured = await evaluate(`(() => {
        window.__captured = [];
        window.addEventListener('message', (e) => window.__captured.push(e.data));
        const state = { project: { cameras: [{ id: 'c1', fov: 48.5, position: [1,2,3], target: [0,0,1], shotSize: '中景', composition: '三分构图' }], activeCameraId: 'c1' }, cameraMotion: { duration: 4, keyframes: [{ label: '推镜' }] } };
        window.__lihuoDirectorV2([{ dataUrl: 'data:image/png;base64,AA', fileName: 'shot.png' }], state);
        return new Promise((resolve) => setTimeout(() => resolve(window.__captured), 150));
    })()`);
    const msg = captured?.find((item) => item?.type === "storyai:director-desk-captures-sent");
    check("发出宿主可识别的 captures-sent 消息", !!msg, JSON.stringify(captured));
    check("payload.version = 2", msg?.payload?.version === 2, JSON.stringify(msg?.payload));
    const shot = msg?.payload?.captures?.[0]?.shot;
    check("机位位置 / 视场角为真实相机状态值", shot?.camera?.position?.[0] === 1 && shot?.camera?.fov === 48.5, JSON.stringify(shot));
    check("中文景别被映射为协议枚举", shot?.shotSize === "medium", JSON.stringify(shot));
    check("运镜与时长来自子应用状态", shot?.movement === "推镜" && shot?.durationMs === 4000, JSON.stringify(shot));
    check("截图 dataUrl 保留", msg?.payload?.captures?.[0]?.dataUrl?.startsWith("data:image/"));
} catch (e) {
    fail++;
    console.error("浏览器验证异常：", e);
} finally {
    ws.close();
}
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
