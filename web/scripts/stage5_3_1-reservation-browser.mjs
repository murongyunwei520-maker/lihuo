// Stage 5.3.1 R1 真实跨标签页 IndexedDB 并发测试。
// 不依赖 fake-indexeddb / playwright / puppeteer：启动本机 Chromium（独立临时 profile）+ CDP，
// 两个标签页在同一 origin 下同时调用 acquireStage5Reservation，验证事务级原子性。
// 用法：node scripts/stage5_3_1-reservation-browser.mjs
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const webRoot = path.resolve(import.meta.dirname, "..");
const port = 5178;
const debugPort = 9333;
const chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage531-chrome-"));
const scenarios = [];
let vite;
let chrome;

function log(message) {
    process.stdout.write(`${message}\n`);
}

function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`超时（${ms}ms）：${label}`)), ms);
        promise.then((value) => {
            clearTimeout(timer);
            resolve(value);
        }, (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

function record(name, pass, detail) {
    scenarios.push({ name, pass, detail });
    log(`${pass ? "PASS" : "FAIL"} ${name} :: ${JSON.stringify(detail)}`);
}

async function waitFor(url, timeoutMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const response = await fetch(url);
            if (response.ok) return response;
        } catch {
            // 服务还没起来。
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`等待超时：${url}`);
}

class Cdp {
    constructor(ws) {
        this.ws = ws;
        this.nextId = 0;
        this.pending = new Map();
        this.listeners = new Map();
        ws.addEventListener("message", (event) => {
            const message = JSON.parse(String(event.data));
            if (!message.id) {
                for (const listener of this.listeners.get(message.method) ?? []) listener(message.params);
                return;
            }
            const pending = this.pending.get(message.id);
            if (!pending) return;
            this.pending.delete(message.id);
            if (message.error) pending.reject(new Error(message.error.message));
            else pending.resolve(message.result);
        });
    }

    waitEvent(method, timeoutMs = 15000) {
        return withTimeout(new Promise((resolve) => {
            const listener = (params) => {
                this.listeners.set(method, (this.listeners.get(method) ?? []).filter((item) => item !== listener));
                resolve(params);
            };
            this.listeners.set(method, [...(this.listeners.get(method) ?? []), listener]);
        }), timeoutMs, `CDP event ${method}`);
    }

    static async open(wsUrl) {
        const ws = new WebSocket(wsUrl);
        await withTimeout(new Promise((resolve, reject) => {
            ws.addEventListener("open", resolve, { once: true });
            ws.addEventListener("error", () => reject(new Error(`CDP 连接失败：${wsUrl}`)), { once: true });
        }), 15000, `CDP open ${wsUrl}`);
        return new Cdp(ws);
    }

    send(method, params = {}) {
        const id = ++this.nextId;
        this.ws.send(JSON.stringify({ id, method, params }));
        const pending = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
        return withTimeout(pending, 20000, `CDP ${method}`);
    }

    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
        });
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "页面执行失败");
        }
        return result.result?.value;
    }

    close() {
        try {
            this.ws.close();
        } catch {
            // 已关闭。
        }
    }
}

async function newTab(url) {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
    if (!response.ok) throw new Error(`新建标签页失败：${response.status}`);
    return response.json();
}

async function waitReady(cdp) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
            const ready = await cdp.evaluate("document.readyState");
            if (ready === "complete") return;
        } catch {
            // 页面正在导航，稍后重试。
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error("页面加载超时");
}

async function prepareTab(cdp, url) {
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    if (url) {
        const loaded = cdp.waitEvent("Page.loadEventFired", 20000);
        await cdp.send("Page.navigate", { url });
        await loaded;
    }
    await waitReady(cdp);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Vite 会把这个 TS 模块按浏览器 ESM 转译；页面与模块同源，IndexedDB 共享。
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            await cdp.evaluate(`import('http://127.0.0.1:${port}/src/lib/studio/stage5-task-reservation.ts').then((m) => { window.__stage531 = m; return true; })`);
            return;
        } catch (error) {
            if (attempt === 2) throw error;
            await new Promise((resolve) => setTimeout(resolve, 400));
        }
    }
}

const acquireExpression = (input) => `(async () => {
    const m = window.__stage531;
    if (!m) throw new Error("模块未加载");
    const wait = async () => { while (Date.now() < window.__stage531Barrier) await new Promise((r) => setTimeout(r, 2)); };
    await wait();
    return await m.acquireStage5Reservation(${JSON.stringify(input)});
})()`;

async function main() {
    if (!fs.existsSync(chromePath)) throw new Error(`找不到 Chrome：${chromePath}`);
    // 独立端口启 Vite（不占用用户 3000 端口）。
    vite = spawn(process.execPath, [path.join(webRoot, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
        cwd: webRoot,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
    });
    vite.stdout.on("data", () => undefined);
    vite.stderr.on("data", (data) => process.stderr.write(`[vite] ${data}`));
    await waitFor(`http://127.0.0.1:${port}/`);
    log("vite ready");

    chrome = spawn(chromePath, [
        "--headless=new",
        `--remote-debugging-port=${debugPort}`,
        "--remote-allow-origins=*",
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--window-size=1280,900",
        "about:blank",
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    chrome.stdout.on("data", () => undefined);
    chrome.stderr.on("data", () => undefined);
    await waitFor(`http://127.0.0.1:${debugPort}/json/version`);
    log("chrome ready");

    // 用 public 下的静态空白页，避免应用路由重定向销毁执行上下文。
    const pageUrl = `http://127.0.0.1:${port}/stage5-reservation-test.html`;
    const tabA = await newTab("about:blank");
    const tabB = await newTab("about:blank");
    log("tabs created");
    const cdpA = await Cdp.open(tabA.webSocketDebuggerUrl);
    const cdpB = await Cdp.open(tabB.webSocketDebuggerUrl);
    log("cdp connected");
    await prepareTab(cdpA, pageUrl);
    await prepareTab(cdpB, pageUrl);
    log("tabs prepared");

    // 清空测试库，避免上次运行残留。
    await cdpA.evaluate(`new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase("lihuo_stage5_reservations");
        request.onsuccess = () => resolve(true);
        request.onerror = () => reject(request.error);
        request.onblocked = () => resolve("blocked");
    })`);

    // 1. 同一 projectId / shotId / 签名：两个标签页同一时刻抢。
    const barrier = Date.now() + 900;
    await Promise.all([
        cdpA.evaluate(`window.__stage531Barrier = ${barrier}; window.__tabId = "tab-A"; window.__taskId = "task-A"; true`),
        cdpB.evaluate(`window.__stage531Barrier = ${barrier}; window.__tabId = "tab-B"; window.__taskId = "task-B"; true`),
    ]);
    const raceInput = { projectId: "proj-race", shotId: "shot-1", signature: "sig-1", ownerId: "tab-x" };
    const [raceA, raceB] = await Promise.all([
        cdpA.evaluate(acquireExpression({ ...raceInput, taskId: "task-A", ownerId: "tab-A" })),
        cdpB.evaluate(acquireExpression({ ...raceInput, taskId: "task-B", ownerId: "tab-B" })),
    ]);
    const raceWins = [raceA, raceB].filter((item) => item?.ok).length;
    record("双标签页同时提交同一镜头：只有一个获得占位", raceWins === 1, { raceA, raceB, wins: raceWins });

    // 2. 不同镜头 / 不同签名：并发都应成功。
    const barrier2 = Date.now() + 900;
    await Promise.all([
        cdpA.evaluate(`window.__stage531Barrier = ${barrier2}; true`),
        cdpB.evaluate(`window.__stage531Barrier = ${barrier2}; true`),
    ]);
    const [otherShot, otherSignature] = await Promise.all([
        cdpA.evaluate(acquireExpression({ projectId: "proj-race", shotId: "shot-2", signature: "sig-1", taskId: "task-C", ownerId: "tab-A" })),
        cdpB.evaluate(acquireExpression({ projectId: "proj-race", shotId: "shot-1", signature: "sig-2", taskId: "task-D", ownerId: "tab-B" })),
    ]);
    record("不同镜头 / 不同签名不互相阻塞", otherShot?.ok === true && otherSignature?.ok === true, { otherShot, otherSignature });

    // 3. 刷新恢复：同一 taskId 续租成功，另一个 taskId 被阻断（新标签页重新加载模块与连接）。
    await cdpA.evaluate(`window.__stage531Barrier = 0; true`);
    const establish = await cdpA.evaluate(acquireExpression({ projectId: "proj-refresh", shotId: "shot-1", signature: "sig-r", taskId: "task-refresh", ownerId: "tab-A" }));
    await cdpA.send("Page.reload", { ignoreCache: true });
    await waitReady(cdpA);
    await cdpA.evaluate(`import('http://127.0.0.1:${port}/src/lib/studio/stage5-task-reservation.ts').then((m) => { window.__stage531 = m; return true; })`);
    await cdpA.evaluate("window.__stage531Barrier = 0; true");
    const resumed = await cdpA.evaluate(acquireExpression({ projectId: "proj-refresh", shotId: "shot-1", signature: "sig-r", taskId: "task-refresh", ownerId: "tab-A" }));
    const blockedAfterReload = await cdpA.evaluate(acquireExpression({ projectId: "proj-refresh", shotId: "shot-1", signature: "sig-r", taskId: "task-new-after-reload", ownerId: "tab-A" }));
    record("已占位任务刷新后恢复；新任务仍被阻断", establish?.ok === true && resumed?.ok === true && blockedAfterReload?.ok === false, { establish, resumed, blockedAfterReload });

    // 4. 过期占位安全接管（短 TTL + 真实等待）。
    await cdpA.evaluate("window.__stage531Barrier = 0; true");
    const shortLived = await cdpA.evaluate(acquireExpression({ projectId: "proj-expire", shotId: "shot-1", signature: "sig-e", taskId: "task-old", ownerId: "tab-A", ttlMs: 700 }));
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const takeover = await cdpB.evaluate(acquireExpression({ projectId: "proj-expire", shotId: "shot-1", signature: "sig-e", taskId: "task-new", ownerId: "tab-B" }));
    record("过期占位能够安全恢复（刷新 / 崩溃不永久锁）", shortLived?.ok === true && takeover?.ok === true && takeover?.takeover === true, { shortLived, takeover });

    // 5. 标签页崩溃：关闭 A 后占位仍在（阻断新任务），TTL 到期后可接管。
    await cdpA.evaluate("window.__stage531Barrier = 0; true");
    await cdpA.evaluate(acquireExpression({ projectId: "proj-crash", shotId: "shot-1", signature: "sig-c", taskId: "task-crash", ownerId: "tab-A", ttlMs: 900 }));
    cdpA.close();
    await fetch(`http://127.0.0.1:${debugPort}/json/close/${tabA.id}`);
    const immediatelyBlocked = await cdpB.evaluate(acquireExpression({ projectId: "proj-crash", shotId: "shot-1", signature: "sig-c", taskId: "task-other", ownerId: "tab-B" }));
    const afterExpiry = await cdpB.evaluate(acquireExpression({ projectId: "proj-crash", shotId: "shot-1", signature: "sig-c", taskId: "task-after-crash", ownerId: "tab-B", now: Date.now() + 120000 }));
    record("标签页关闭后占位不立即消失，但到期可接管", immediatelyBlocked?.ok === false && afterExpiry?.ok === true, { immediatelyBlocked, afterExpiry });

    cdpB.close();
    const failed = scenarios.filter((item) => !item.pass);
    const summary = {
        ok: failed.length === 0,
        mode: "真实浏览器 / 两个标签页 / 同一 IndexedDB origin / CDP 并发",
        url: `http://127.0.0.1:${port}/`,
        chrome: chromePath,
        scenarios,
    };
    log(`\n__STAGE531_RESULT__${JSON.stringify(summary)}`);
    if (failed.length) process.exitCode = 1;
}

async function cleanup() {
    try {
        if (chrome?.pid) spawnSync(`${process.env.SystemRoot}\\System32\\taskkill.exe`, ["/pid", String(chrome.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
        // 已退出。
    }
    try {
        if (vite?.pid) spawnSync(`${process.env.SystemRoot}\\System32\\taskkill.exe`, ["/pid", String(vite.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
        // 已退出。
    }
    try {
        fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
        // 临时目录可能被 Chrome 占用；不影响测试结论。
    }
}

main().catch((error) => {
    log(`__STAGE531_ERROR__${error instanceof Error ? error.stack || error.message : String(error)}`);
    process.exitCode = 1;
}).finally(cleanup);
