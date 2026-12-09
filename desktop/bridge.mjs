import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export async function createDesktopBridge({ app, root, origin }) {
    const { identityPath, identityProof, sameSecret } = await import(pathToFileURL(join(root, "doubao-bridge/lib/desktop-identity.mjs")).href);
    const data = join(app.getPath("userData"), "doubao-bridge");
    mkdirSync(data, { recursive: true });
    const keyPath = join(data, "identity.key");
    try { writeFileSync(keyPath, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const key = readFileSync(keyPath, "utf8");
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("本地桥接身份文件已损坏");
    const pipeName = createHash("sha256").update(key).digest("hex");
    const pipe = process.platform === "win32" ? `\\\\.\\pipe\\lihuo-bridge-${pipeName}` : join(data, "bridge.sock");
    const port = 9091;
    let child;
    let pending;
    let stopping = false;
    let state = { state: "starting", message: "正在启动内置桥接" };

    function setState(next, message) {
        state = { state: next, message };
        // 只保存进程管理事件，浏览器与桥接原始输出可能携带登录数据。
        try { appendFileSync(join(data, "lifecycle.log"), `${new Date().toISOString()} ${next} ${message}\n`, { mode: 0o600 }); }
        catch { /* 日志写入失败不阻断桥接 */ }
        return state;
    }

    async function authenticated() {
        const challenge = randomBytes(32).toString("hex");
        try {
            const body = await new Promise((resolve, reject) => {
                const req = request({
                    socketPath: pipe, path: `${identityPath}?challenge=${challenge}`,
                    headers: { host: "127.0.0.1" }, signal: AbortSignal.timeout(1500),
                }, response => {
                    if (response.statusCode !== 200) {
                        response.resume();
                        resolve(null);
                        return;
                    }
                    let content = "";
                    response.setEncoding("utf8");
                    response.on("data", chunk => { content += chunk; });
                    response.once("error", reject);
                    response.once("end", () => {
                        try { resolve(JSON.parse(content)); } catch (error) { reject(error); }
                    });
                });
                req.once("error", reject);
                req.end();
            });
            return body?.ok === true && body.version === app.getVersion()
                && sameSecret(identityProof(key, challenge, body.version), body.proof);
        } catch { return false; }
    }

    async function boot() {
        if (await authenticated()) return setState("ready", "内置桥接已连接");
        const entry = join(root, "doubao-bridge/server.mjs");
        const playwright = app.isPackaged
            ? join(root, "bridge-deps/playwright-core/index.js")
            : join(import.meta.dirname, "node_modules/playwright-core/index.js");
        const browserDirectory = app.isPackaged ? join(root, "bridge-browser") : join(import.meta.dirname, "build/bridge-browser");
        const browserManifest = join(browserDirectory, "manifest.json");
        let browser;
        if (existsSync(browserManifest)) {
            const config = JSON.parse(readFileSync(browserManifest, "utf8"));
            if (!config.systemBrowser) {
                browser = resolve(browserDirectory, config.executable);
                if (!browser.startsWith(browserDirectory + sep) || !existsSync(browser)) throw new Error("内置浏览器文件缺失，请重新安装桌面端。");
            }
        }
        if (!existsSync(entry) || !existsSync(playwright) || (app.isPackaged && !existsSync(browserManifest))) {
            throw new Error("内置桥接运行文件缺失，请重新安装桌面端。");
        }
        if (!browser) {
            const browserModule = join(root, "vendor/doubao-brain/dbb/src/browser.mjs");
            const { findBrowser } = await import(pathToFileURL(browserModule).href);
            browser = findBrowser().executablePath;
            if (!browser) throw new Error("未找到兼容浏览器。请启用 Microsoft Edge 或安装 Google Chrome 后重试。");
        }
        const env = {
            ...process.env, ELECTRON_RUN_AS_NODE: "1", DOUBAO_BRIDGE_HOST: "127.0.0.1",
            DOUBAO_BRIDGE_PORT: String(port), DOUBAO_BRIDGE_ALLOWED_ORIGINS: origin,
            DOUBAO_ACCOUNTS_DIR: join(data, "accounts"), LIHUO_BRIDGE_KEY: key,
            LIHUO_BRIDGE_PIPE: pipe, LIHUO_BRIDGE_VERSION: app.getVersion(),
            DBB_PLAYWRIGHT_ENTRY: playwright, DBB_CLI: join(root, "vendor/doubao-brain/dbb/cli.mjs"),
            DBB_BROWSER_PATH: browser,
        };
        for (const name of Object.keys(env)) {
            if (/^NODE_(OPTIONS|PATH|EXTRA_CA_CERTS)$/i.test(name) || (app.isPackaged && /^ELECTRON_RUN_AS_NODE$/i.test(name))) delete env[name];
        }
        if (stopping) return state;
        const spawned = spawn(app.isPackaged ? join(root, "node-runtime/node.exe") : process.execPath, [entry], {
            cwd: data, env, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
        });
        child = spawned;
        const ready = new Promise(resolve => {
            const timer = setTimeout(() => resolve(false), 30_000);
            spawned.once("message", (message) => {
                clearTimeout(timer);
                resolve(message?.type === "bridge-ready");
            });
            const onExit = () => {
                clearTimeout(timer);
                if (child === spawned) child = undefined;
                if (!stopping) setState("error", "内置桥接已退出。可重试启动。");
                resolve(false);
            };
            spawned.once("exit", onExit);
            spawned.once("error", onExit);
        });
        if (await ready && !stopping && await authenticated()) {
            return setState("ready", "内置桥接已连接");
        }
        if (spawned.connected) spawned.disconnect();
        return setState("error", "内置桥接启动失败或健康检查未通过。可重试启动。");
    }

    return {
        pipe, key,
        start() {
            if (pending) return pending;
            setState("starting", "正在启动内置桥接");
            pending = boot().catch(error => {
                // 错误消息只采用本模块定义的安装提示，避免原生异常带出路径或参数。
                const message = /^(内置浏览器文件缺失|内置桥接运行文件缺失|未找到兼容浏览器)/.test(error.message)
                    ? error.message : "无法启动内置桥接。可重试启动。";
                return setState("error", message);
            }).finally(() => { pending = undefined; });
            return pending;
        },
        async status() {
            if (state.state === "ready" && !await authenticated()) setState("error", "内置桥接连接已中断。可重试启动。");
            return state;
        },
        stop() {
            stopping = true;
            if (child?.connected) child.disconnect();
        },
    };
}
