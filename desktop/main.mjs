// 离火桌面端外壳。
//
// 结构移植自上游 infinite-canvas v1.0.0 `apps/desktop/main.mjs`（MIT）：同样是「Electron 只做壳，
// 页面由本地 HTTP 服务提供」，并保留 sandbox / contextIsolation / 关闭 nodeIntegration 的组合。
// 与上游的差异是启动方式——上游加载 monorepo 打包后的静态服务，离火加载自己的 `scripts/serve.mjs` + `web/dist`，
// 端口沿用 3000，避免和豆包桥接（9091）、业务后端（3100）冲突。

import { hardenSession } from "./session-permissions.mjs";
import { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } from "electron";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createWindowsUpdater } from "./windows-update.mjs";
import { verifyResources } from "./resource-integrity.mjs";
import { createDesktopBridge } from "./bridge.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const runtimeRoot = app.isPackaged ? process.resourcesPath : resolve(here, "..");
const PORT = Number(process.env.LIHUO_DESKTOP_PORT || 3000);
const ORIGIN = `http://127.0.0.1:${PORT}`;
/** 本次启动的一次性token：服务端与外壳双方持有，防止端口被其他程序伪装 */
const DESKTOP_TOKEN = randomBytes(24).toString("hex");
const { productName, signatureTest } = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
// 产品名称变更后仍沿用既有 Electron 配置和浏览器数据目录。
if (!app.commandLine.hasSwitch("user-data-dir")) {
    const appData = app.getPath("appData");
    const previous = join(appData, "lihuo-desktop");
    const packagedLegacy = join(appData, "离火");
    const liveData = app.isPackaged && !existsSync(previous) && existsSync(packagedLegacy) ? packagedLegacy : previous;
    app.setPath("userData", signatureTest ? join(appData, "Movra Signature Test") : liveData);
}
app.setName(productName);
if (process.platform === "win32") app.setAppUserModelId(signatureTest ? "cn.lihuo.desktop.signaturetest" : "cn.lihuo.desktop");
const USER_CONFIG = join(app.getPath("userData"), "lihuo-desktop.json");
const START_PATH = process.env.LIHUO_DESKTOP_PATH || "/";
// 无人值守冒烟：加载完成后打印标记并退出，用于 CI / 命令行验证"能起来、能加载页面"。
const SMOKE = process.env.LIHUO_DESKTOP_SMOKE === "1";

let server = null;
let mainWindow = null;
let bridge;

function isPortOpen(port, timeout = 400) {
    return new Promise((done) => {
        const socket = createConnection({ host: "127.0.0.1", port });
        const finish = (value) => {
            socket.destroy();
            done(value);
        };
        socket.setTimeout(timeout);
        socket.once("connect", () => finish(true));
        socket.once("timeout", () => finish(false));
        socket.once("error", () => finish(false));
    });
}

async function waitForServer(port, deadlineMs = 30_000) {
    const start = Date.now();
    while (Date.now() - start < deadlineMs) {
        if (await isPortOpen(port)) return true;
        await new Promise((done) => setTimeout(done, 250));
    }
    return false;
}

/** 读取/保存桌面端本地配置（云端 API 地址）。只保存 URL，不保存任何密钥或令牌。 */
function readUserConfig() {
    try {
        const parsed = JSON.parse(readFileSync(USER_CONFIG, "utf8"));
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
}

function cloudApiUrl() {
    return process.env.LIHUO_CLOUD_API_URL || String(readUserConfig().cloudApiUrl || "");
}

async function localIdentityMatches() {
    const challenge = randomBytes(32).toString("hex");
    try {
        const res = await fetch(`${ORIGIN}/__lihuo_identity?challenge=${challenge}`, { redirect: "error", signal: AbortSignal.timeout(1500) });
        if (!res.ok) return false;
        const body = await res.json();
        if (body?.ok !== true || body.service !== "lihuo-local-shell" || !/^[a-f0-9]{64}$/.test(body.proof)) return false;
        const expected = createHmac("sha256", DESKTOP_TOKEN).update(`lihuo-local-shell:${challenge}`).digest();
        return timingSafeEqual(expected, Buffer.from(body.proof, "hex"));
    } catch {
        return false;
    }
}

/** 本地服务已存在且身份校验通过才复用；端口被其他程序占用时拒绝，不关闭用户进程。 */
async function ensureServer() {
    if (await isPortOpen(PORT)) {
        if (await localIdentityMatches()) return;
        throw new Error(`端口 ${PORT} 已被其他服务占用，且其身份与本地桌面服务不符。为避免端口伪装，已拒绝连接；请关闭占用程序或设置 LIHUO_DESKTOP_PORT 后重试。`);
    }
    const serveScript = join(runtimeRoot, "scripts", "serve.mjs");
    const distDir = join(runtimeRoot, "web", "dist");
    if (!existsSync(serveScript) || !existsSync(distDir)) {
        throw new Error(`找不到本地服务脚本或构建产物：\n${serveScript}\n${distDir}\n请先运行 open-canvas.bat 完成构建。`);
    }
    const childEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1", LIHUO_DESKTOP_TOKEN: DESKTOP_TOKEN };
    if (bridge) {
        childEnv.LIHUO_BRIDGE_PIPE = bridge.pipe;
        childEnv.LIHUO_BRIDGE_KEY = bridge.key;
    }
    if (cloudApiUrl()) childEnv.LIHUO_CLOUD_API_URL = cloudApiUrl();
    // 打包后的 Electron 不支持大部分 NODE_OPTIONS，透传给子进程会一直刷警告。
    for (const name of Object.keys(childEnv)) {
            if (/^NODE_(OPTIONS|PATH|EXTRA_CA_CERTS)$/i.test(name) || (app.isPackaged && /^ELECTRON_RUN_AS_NODE$/i.test(name))) delete childEnv[name];
        }
    server = spawn(app.isPackaged ? join(runtimeRoot, "node-runtime/node.exe") : process.execPath, [serveScript, distDir, String(PORT)], {
        cwd: runtimeRoot,
        env: childEnv,
        stdio: "ignore",
        windowsHide: true,
    });
    server.on("exit", () => {
        server = null;
    });
    if (!(await waitForServer(PORT))) throw new Error(`本地服务未能在 30 秒内就绪（端口 ${PORT}）。`);
    if (!(await localIdentityMatches())) throw new Error("本地服务身份校验失败，已拒绝加载页面。");
}

function openExternal(url) {
    // 只放行 http/https；file:// 与自定义协议一律不交给系统处理。
    try {
        const parsed = new URL(url);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") void shell.openExternal(parsed.toString());
    } catch {
        /* 非法 URL 直接丢弃 */
    }
}

function createWindow() {
    mainWindow = new BrowserWindow({
        title: productName,
        icon: join(app.isPackaged ? process.resourcesPath : join(runtimeRoot, "web", "public"), "brand", process.platform === "win32" ? "movra.ico" : "movra-ui.png"),
        width: 1440,
        height: 900,
        minWidth: 1024,
        minHeight: 700,
        backgroundColor: "#f7f8fa",
        autoHideMenuBar: true,
        webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            webSecurity: true,
            spellcheck: false,
            preload: join(here, "preload.cjs"),
        },
    });

    // 站内跳转留在窗口里，站外链接交给系统浏览器；不使用新窗口。
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        openExternal(url);
        return { action: "deny" };
    });
    mainWindow.webContents.on("will-navigate", (event, url) => {
        if (new URL(url).origin === ORIGIN) return;
        event.preventDefault();
        openExternal(url);
    });
    mainWindow.webContents.on("will-redirect", (event) => {
        if (event.isMainFrame && new URL(event.url).origin !== ORIGIN) event.preventDefault();
    });

    const window = mainWindow;
    let closeAfterSave = false;
    let savingBeforeClose = false;
    window.on("close", (event) => {
        if (closeAfterSave || !window.webContents.getURL().startsWith(`${ORIGIN}/`)) return;
        event.preventDefault();
        if (savingBeforeClose) return;
        savingBeforeClose = true;
        void window.webContents.executeJavaScript(`(() => {
            let pending;
            window.dispatchEvent(new CustomEvent("lihuo:flush-local-canvas", { detail: value => { pending = value; } }));
            return pending;
        })()`).catch(() => undefined).finally(() => {
            if (window.isDestroyed()) return;
            closeAfterSave = true;
            window.close();
        });
    });
    window.on("closed", () => {
        mainWindow = null;
    });

    if (SMOKE) {
        mainWindow.webContents.once("did-finish-load", async () => {
            console.log(`[smoke] loaded ${ORIGIN}${START_PATH}`);
            try {
                const result = await mainWindow.webContents.executeJavaScript(`Promise.all([
                    fetch("/__lihuo_bridge/api/health").then(response => response.status),
                    fetch("/__lihuo_bridge/api/accounts").then(response => response.status),
                    window.lihuoDesktopBridge.status().then(value => value.state),
                ])`);
                console.log(`[smoke] renderer bridge ${JSON.stringify(result)}`);
            } catch {
                console.error("[smoke] renderer bridge probe failed");
                app.exit(1);
            }
            setTimeout(() => app.quit(), 300);
        });
        mainWindow.webContents.once("did-fail-load", (_event, code, description) => {
            console.error(`[smoke] load failed ${code} ${description}`);
            app.exit(1);
        });
    }

    void mainWindow.loadURL(`${ORIGIN}${START_PATH}`);
}

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.on("second-instance", () => {
        if (!mainWindow) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
    });

    app.whenReady().then(async () => {
        Menu.setApplicationMenu(Menu.buildFromTemplate([
            { label: "文件", submenu: [{ label: "退出", role: "quit" }] },
            { label: "编辑", submenu: [
                { label: "撤销", role: "undo" }, { label: "重做", role: "redo" }, { type: "separator" },
                { label: "剪切", role: "cut" }, { label: "复制", role: "copy" },
                { label: "粘贴", role: "paste" }, { label: "全选", role: "selectAll" },
            ] },
            { label: "视图", submenu: [
                { label: "重新加载", role: "reload" },
                { label: "切换全屏", role: "togglefullscreen" },
                { label: "开发者工具", role: "toggleDevTools" },
            ] },
        ]));
        hardenSession(session.defaultSession, () => mainWindow?.webContents, ORIGIN);
        session.defaultSession.webRequest.onBeforeSendHeaders({ urls: [`${ORIGIN}/__lihuo_bridge/*`] }, (details, callback) => {
            const trusted = details.webContentsId === mainWindow?.webContents.id
                && details.frame?.url.startsWith(`${ORIGIN}/`);
            if (!trusted) return callback({ cancel: true });
            callback({ requestHeaders: { ...details.requestHeaders, "X-Lihuo-Token": DESKTOP_TOKEN } });
        });
        app.on("web-contents-created", (_event, contents) => {
            contents.setWindowOpenHandler(({ url }) => {
                openExternal(url);
                return { action: "deny" };
            });
        });
        try {
            // 显式环境变量优先，写入本地配置后供后续启动复用
            if (process.env.LIHUO_CLOUD_API_URL) {
                writeFileSync(USER_CONFIG, JSON.stringify({ ...readUserConfig(), cloudApiUrl: process.env.LIHUO_CLOUD_API_URL }, null, 2));
            }
            const policyPath = join(here, "desktop-policy.json");
            const policy = app.isPackaged ? JSON.parse(readFileSync(policyPath, "utf8")) : null;
            if (policy) await verifyResources(runtimeRoot, policy.files);
            bridge = await createDesktopBridge({ app, root: runtimeRoot, origin: ORIGIN });
            for (const [action, run] of [["status", bridge.status], ["retry", bridge.start]]) {
                ipcMain.handle(`lihuo-bridge:${action}`, (event) => {
                    if (event.sender !== mainWindow?.webContents || event.senderFrame?.parent
                        || !event.senderFrame?.url.startsWith(`${ORIGIN}/`)) throw new Error("桥接操作来源无效");
                    return run();
                });
            }
            await ensureServer();
            const bridgeStartup = bridge.start();
            if (SMOKE) console.log(`[smoke] bridge ${JSON.stringify(await bridgeStartup)}`);
            if (process.platform === "win32" && policy?.url && policy.publisherName?.length) {
                const { default: { NsisUpdater } } = await import("electron-updater");
                const updater = createWindowsUpdater(NsisUpdater, policy, policyPath);
                updater.on("error", () => console.warn("[lihuo] 更新处理失败"));
                void updater.checkForUpdates().catch(() => console.warn("[lihuo] 更新检查失败"));
            }
            createWindow();
        } catch (error) {
            dialog.showErrorBox(`${productName} 启动失败`, error instanceof Error ? error.message : String(error));
            app.quit();
        }
    });

    app.on("window-all-closed", () => app.quit());
    app.on("before-quit", () => {
        bridge?.stop();
        if (server) {
            server.kill();
            server = null;
        }
    });
}
