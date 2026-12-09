#!/usr/bin/env node
import { createServer } from "node:http";
import { lookup } from "node:dns";
import { isIP } from "node:net";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import ipaddr from "ipaddr.js";
import { Agent, fetch } from "undici";

const pkg = createRequire(import.meta.url)("./package.json");
const loopback = new Set(["127.0.0.1", "[::1]"]);
const globalV6 = ipaddr.parseCIDR("2000::/3");
const providers = ["https://api.openai.com", "https://generativelanguage.googleapis.com"];
const sites = [3000, 3001, 5173, 4173].flatMap(port => ["127.0.0.1", "localhost"].map(host => `http://${host}:${port}`));
function origins(config, defaults) {
    const entries = config === undefined ? defaults : config.split(",").map(value => value.trim()).filter(Boolean);
    return new Set(entries.map(value => {
        const url = new URL(value);
        if (!["https:", "http:"].includes(url.protocol) || value.replace(/\/$/, "") !== url.origin) throw new Error("配置须为完整、规范的 HTTP(S) origin");
        return url.origin;
    }));
}
const targets = origins(process.env.CANVAS_PROXY_TARGETS, providers);
const callers = origins(process.env.CANVAS_PROXY_ORIGINS, sites);
function publicIp(address) {
    const ip = ipaddr.process(address);
    return ip.range() === "unicast" && (ip.kind() === "ipv4" || ip.match(globalV6));
}
// 检查本次解析的全部地址，并直接把批准的结果交给建立连接的 socket。
const dispatcher = new Agent({ connect: { lookup(hostname, opts, callback) {
    lookup(hostname, { ...opts, all: true }, (error, records) => {
        if (error) return callback(error);
        if (!records.length || records.some(record => !publicIp(record.address))) return callback(new Error("非公网地址"));
        if (opts.all) return callback(null, records);
        callback(null, records[0].address, records[0].family);
    });
} } });
function permitted(url, port) {
    if (url.username || url.password || !targets.has(url.origin)) return false;
    // 本地自托管模型只接受配置中明确列出的回环 IP 和端口，排除代理自身。
    if (loopback.has(url.hostname)) return Number(url.port || (url.protocol === "https:" ? 443 : 80)) !== port;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    return url.protocol === "https:" && (!isIP(host) || publicIp(host));
}
function readTarget(path) {
    let raw = path.slice(1);
    try { raw = decodeURI(raw); } catch { return null; }
    if (!/^https?:\//i.test(raw)) return null;
    try { return new URL(raw.replace(/^(https?:)\/*/i, "$1//")); } catch { return null; }
}
const hop = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];
function headersFor(req) {
    const skip = new Set([...hop, ...(req.headers.connection || "").toLowerCase().split(",").map(v => v.trim()), "host", "cookie", "content-length", "accept-encoding", "origin", "referer", "forwarded"]);
    return Object.fromEntries(Object.entries(req.headers).filter(([key]) => !skip.has(key) && !key.startsWith("sec-") && !key.startsWith("x-forwarded-")));
}
const byteLimit = 200 * 1024 * 1024;
const maxConcurrent = 4;
const idleMs = 120_000;

async function* metered(source, touch, reject) {
    let total = 0;
    for await (const chunk of source) {
        total += chunk.byteLength;
        if (total > byteLimit) throw reject();
        if (chunk.byteLength) touch();
        yield chunk;
    }
}

async function forward(req, res, url, controller, touch, fail) {
    const { signal } = controller;
    const method = req.method;
    const body = ["GET", "HEAD"].includes(method) ? undefined :
        metered(req.iterator({ destroyOnReturn: false }), touch, () => fail(413));
    const result = await fetch(url, { method, headers: headersFor(req), body, duplex: "half", dispatcher, redirect: "manual", signal });
    touch();
    const location = result.headers.get("location");
    if (location && [301, 302, 303, 307, 308].includes(result.status)) {
        await result.body?.cancel();
        const next = new URL(location, url);
        if (next.origin !== url.origin || !permitted(next, req.socket.localPort)) return res.writeHead(403).end();
        // 仍走同一个本地代理入口，交由客户端按 HTTP 状态码处理方法与上传体。
        return res.writeHead(result.status, { location: "/" + next.href }).end();
    }
    const skip = new Set([...hop, "set-cookie", "set-cookie2", "clear-site-data", "alt-svc", "service-worker-allowed", "content-length", "content-encoding", "vary", "refresh", "content-security-policy", "x-content-type-options"]);
    for (const [key, value] of result.headers) {
        if (!skip.has(key) && !key.startsWith("access-control-")) res.setHeader(key, value);
    }
    const vary = result.headers.get("vary");
    if (vary) res.setHeader("vary", vary === "*" ? "*" : "Origin, " + vary);
    res.writeHead(result.status);
    if (result.body) await pipeline(metered(Readable.fromWeb(result.body), touch, () => fail(502)), res, { signal });
    else res.end();
}
export function createProxyServer() {
    let active = 0;
    return createServer(async (req, res) => {
        res.setHeader("vary", "Origin");
        res.setHeader("content-security-policy", "sandbox; default-src 'none'");
        res.setHeader("x-content-type-options", "nosniff");
        const port = req.socket.localPort;
        const origin = req.headers.origin;
        const knownHost = ["localhost", ...loopback].some(host =>
            req.headers.host === host + ":" + port || port === 80 && req.headers.host === host
        );
        const site = req.headers["sec-fetch-site"];
        const allowedOrigin = origin !== undefined
            ? callers.has(origin)
            : !site || site === "none" || site === "same-origin";
        if (!knownHost || !allowedOrigin) return res.writeHead(403).end();
        if (origin) {
            res.setHeader("access-control-allow-origin", origin);
            res.setHeader("access-control-expose-headers", "*");
        }
        if (req.method === "OPTIONS") {
            res.setHeader("access-control-allow-methods", "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS");
            res.setHeader("access-control-allow-headers", req.headers["access-control-request-headers"] || "content-type, authorization");
            res.setHeader("vary", "Origin, Access-Control-Request-Headers");
            return res.writeHead(204).end();
        }
        if (req.url === "/") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ app: "infinite-canvas", proxy: pkg.name, version: pkg.version, usage: "/<full-target-url>" }));
        const target = readTarget(req.url);
        if (!target) return res.writeHead(400).end();
        if (!permitted(target, port)) return res.writeHead(403).end();
        if (Number(req.headers["content-length"]) > byteLimit) return res.writeHead(413, { connection: "close" }).end();
        if (active >= maxConcurrent) return res.writeHead(429, { connection: "close" }).end();
        active++;
        const controller = new AbortController();
        function fail(status) {
            const error = new Error("proxy transfer stopped");
            if (!res.destroyed && !res.writableEnded) {
                if (res.headersSent) res.destroy();
                else res.writeHead(status, { connection: "close" }).end();
            }
            controller.abort(error);
            return error;
        }
        const timer = setTimeout(() => fail(504), idleMs);
        res.once("close", () => controller.abort());
        try { await forward(req, res, target, controller, () => timer.refresh(), fail); }
        catch {
            if (!controller.signal.aborted) fail(502);
        } finally {
            clearTimeout(timer);
            controller.abort();
            active--;
        }
    });
}
const args = process.argv.slice(2);
function option(name, fallback) { const i = args.indexOf(name); return i < 0 ? fallback : args[i+1]; }
if (args.includes("--help") || args.includes("-h")) {
    console.log(`${pkg.name} [--port 23210] [--host 127.0.0.1]\nCANVAS_PROXY_TARGETS 与 CANVAS_PROXY_ORIGINS 使用逗号分隔的完整 origin。`);
} else {
    const host = option("--host", process.env.HOST || "127.0.0.1");
    if (host !== "127.0.0.1" && host !== "::1") throw new Error("本地代理只允许监听回环地址");
    const server = createProxyServer();
    server.listen(Number(option("--port", process.env.PORT || 23210)), host, () => console.log(`${pkg.name} listening on http://${host === "::1" ? "[::1]" : host}:${server.address().port}`));
}

