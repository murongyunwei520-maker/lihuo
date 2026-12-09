// 离火生产包静态服务器。
// 零依赖：只用 Node 内置模块，直接服务 web/dist，并为前端路由做 index.html 回退。
import { createServer, request } from "node:http";
import { createHmac } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { extname, join, resolve, sep } from "node:path";

const root = resolve(process.argv[2] ?? "web/dist");
const port = Number(process.argv[3] ?? 3000);
const host = process.argv[4] ?? "127.0.0.1";

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".wasm": "application/wasm",
    ".avif": "image/avif",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".txt": "text/plain; charset=utf-8",
};

function contentType(file) {
    return MIME[extname(file).toLowerCase()] || "application/octet-stream";
}

// 带内容哈希的 assets 可以长期缓存，入口文件必须每次校验。
function cacheControl(file) {
    return file.startsWith(join(root, "assets") + sep) ? "public, max-age=31536000, immutable" : "no-cache";
}

function insideRoot(file, directory) {
    return file === directory || file.startsWith(directory + sep);
}

async function fileStat(file) {
    try { return await stat(file); }
    catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
        throw error;
    }
}

async function serveStatic(req, res, pathname) {
    const relative = pathname.replace(/^[/\\]+/, "");
    let file = resolve(root, relative);
    if (relative.includes(":") || !insideRoot(file, root)) return res.writeHead(403).end();
    if (extname(file).toLowerCase() === ".map") return res.writeHead(404).end();
    let info = await fileStat(file);
    if (info?.isDirectory()) {
        file = join(file, "index.html");
        info = await fileStat(file);
    }
    if (!info?.isFile()) {
        if (extname(relative)) return res.writeHead(404).end("not found");
        file = join(root, "index.html");
    }
    const actual = await realpath(file);
    if (!insideRoot(actual, await realpath(root))) return res.writeHead(403).end();
    if (extname(actual).toLowerCase() === ".map") return res.writeHead(404).end();
    const handle = await open(actual, "r");
    try {
        const metadata = await handle.stat();
        if (!metadata.isFile()) return res.writeHead(404).end();
        res.writeHead(200, { "content-type": contentType(file), "content-length": metadata.size, "cache-control": cacheControl(file) });
        if (req.method === "HEAD") return res.end();
        await pipeline(handle.createReadStream(), res);
    } finally {
        await handle.close();
    }
}

const DESKTOP_TOKEN = process.env.LIHUO_DESKTOP_TOKEN || "";
const CLOUD_API_URL = process.env.LIHUO_CLOUD_API_URL || "";
const BRIDGE_PIPE = process.env.LIHUO_BRIDGE_PIPE || "";
const BRIDGE_KEY = process.env.LIHUO_BRIDGE_KEY || "";
const BRIDGE_PREFIX = "/__lihuo_bridge";

function proxyBridge(req, res, url) {
    if (!DESKTOP_TOKEN || req.headers["x-lihuo-token"] !== DESKTOP_TOKEN || req.headers.host !== `127.0.0.1:${port}`) {
        res.writeHead(403).end();
        return;
    }
    if (!["GET", "HEAD", "POST", "DELETE"].includes(req.method) || !url.pathname.startsWith(`${BRIDGE_PREFIX}/api/`)) {
        res.writeHead(404).end();
        return;
    }
    const headers = { host: "127.0.0.1", "x-lihuo-bridge-key": BRIDGE_KEY };
    for (const name of ["content-type", "content-length", "range", "x-movra-bridge-task", "x-movra-bridge-grant"]) {
        if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    }
    const upstream = request({
        socketPath: BRIDGE_PIPE,
        path: url.pathname.slice(BRIDGE_PREFIX.length) + url.search,
        method: req.method,
        headers,
    }, (response) => {
        const responseHeaders = { "cache-control": "no-store" };
        for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "content-disposition"]) {
            if (response.headers[name] !== undefined) responseHeaders[name] = response.headers[name];
        }
        res.writeHead(response.statusCode, responseHeaders);
        response.once("error", () => res.destroy());
        response.pipe(res);
    });
    upstream.once("error", () => {
        if (res.headersSent) return res.destroy();
        res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "内置桥接未连接，请在豆包账号中心重试" }));
    });
    res.once("close", () => upstream.destroy());
    req.pipe(upstream);
}

const server = createServer((req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "object-src 'none'; base-uri 'self'; frame-ancestors 'self'");
    let requestUrl, pathname;
    try {
        requestUrl = new URL(req.url ?? "/", "http://localhost");
        pathname = decodeURIComponent(requestUrl.pathname);
        if (pathname.includes("\0")) throw new URIError();
    } catch {
        res.writeHead(400).end("bad request");
        return;
    }
    if (BRIDGE_PIPE && requestUrl.pathname.startsWith(`${BRIDGE_PREFIX}/`)) {
        return proxyBridge(req, res, requestUrl);
    }

    // 桌面端身份握手：只有持有本次启动生成的随机 token 才能确认「这个端口是离火自己的本地服务」。
    // 端口可达不等于可信；复用其他程序占用的 3000 端口时这里不会通过。
    if (requestUrl.pathname === "/__lihuo_identity") {
        const challenge = requestUrl.searchParams.get("challenge") ?? "";
        if (!DESKTOP_TOKEN || !/^[a-f0-9]{64}$/.test(challenge)) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false }));
            return;
        }
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        const proof = createHmac("sha256", DESKTOP_TOKEN).update(`lihuo-local-shell:${challenge}`).digest("hex");
        res.end(JSON.stringify({ ok: true, service: "lihuo-local-shell", proof }));
        return;
    }

    // 运行时注入业务后端地址：桌面端不必在构建时写死云端地址。
    if (requestUrl.pathname === "/config.js" && (CLOUD_API_URL || BRIDGE_PIPE)) {
        const config = { ...(CLOUD_API_URL ? { LIHUO_SERVER_URL: CLOUD_API_URL } : {}),
            ...(BRIDGE_PIPE ? { LIHUO_DESKTOP_BRIDGE_URL: BRIDGE_PREFIX } : {}) };
        const body = `window.__RUNTIME_CONFIG__ = Object.assign(window.__RUNTIME_CONFIG__ || {}, ${JSON.stringify(config)});\n`;
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        res.end(body);
        return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { allow: "GET, HEAD" });
        res.end();
        return;
    }

    void serveStatic(req, res, pathname).catch(() => {
        if (res.destroyed) return;
        if (res.headersSent) res.destroy();
        else res.writeHead(500).end("file unavailable");
    });
});

server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
        console.error(`[lihuo] port ${port} is already in use`);
        process.exit(2);
    }
    console.error("[lihuo] server error:", error.message);
    process.exit(1);
});

server.listen(port, host, () => {
    console.log(`[lihuo] serving ${root}`);
    console.log(`[lihuo] open ${`http://${host}:${server.address().port}/`}`);
});
