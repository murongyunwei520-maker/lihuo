import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";

test("回环代理只接受配置的调用来源、目标与安全跳转", async (t) => {
    const calls = [];
    const pending = [];
    let held;
    const fourRequests = new Promise(resolve => { held = resolve; });
    const upstream = http.createServer(async (req, res) => {
        if (req.url === "/hold") {
            pending.push(res);
            if (pending.length === 4) held();
            return;
        }
        let body = "";
        for await (const chunk of req) body += chunk;
        calls.push({ path: req.url, headers: req.headers, body });
        if (req.url === "/move") return res.writeHead(307, { location: "/echo" }).end();
        if (req.url === "/elsewhere") return res.writeHead(302, { location: "https://elsewhere.invalid/" }).end();
        res.writeHead(200, { "set-cookie": "example=value", "content-type": "text/plain" }).end(body || "ok");
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    t.after(() => upstream.close());
    const target = "http://127.0.0.1:" + upstream.address().port;
    const origin = "http://localhost:5173";
    const proc = spawn(process.execPath, [fileURLToPath(new URL("./index.js", import.meta.url)), "--port", "0"], {
        env: { SystemRoot: process.env.SystemRoot, CANVAS_PROXY_TARGETS: target + ",https://localhost", CANVAS_PROXY_ORIGINS: origin },
        windowsHide: true, stdio: ["ignore","pipe","pipe"]
    });
    t.after(async () => {
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        const ended = once(proc, "exit");
        proc.kill();
        await ended;
    });
    const base = await new Promise((resolve,reject) => {
        proc.stdout.on("data", chunk => { const match = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/); if (match) resolve(match[0]); });
        proc.once("exit", () => reject(new Error("代理启动失败")));
        proc.once("error", reject);
    });
    const send = (url, opts) => fetch(base + "/" + url, opts);
    const preflight = await send(target + "/echo", { method: "OPTIONS", headers: { origin, "access-control-request-headers":"authorization" } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), origin);
    assert.equal((await send(target + "/echo", { headers: { origin: "https://unpaired.invalid" } })).status, 403);
    assert.equal((await send("https://undeclared.invalid/models")).status, 403);
    assert.equal((await send("https://localhost/private")).status, 502);
    assert.equal(calls.length, 0);

    const response = await send(target + "/move", {method: "POST", body: "local test", headers: { origin, authorization:"Bearer example", cookie:"example=value" }});
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "local test");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.deepEqual(calls.map(c=>c.path), ["/move", "/echo"]);
    for (const c of calls) {
        assert.equal(c.body,"local test");
        assert.equal(c.headers.authorization,"Bearer example");
        assert.equal(c.headers.cookie,undefined);
    }
    assert.equal((await send(target + "/elsewhere")).status, 403);
    assert.equal(calls.length, 3);
    const requests = Array.from({ length: 4 }, () => send(target + "/hold"));
    try {
        await fourRequests;
        assert.equal((await send(target + "/echo")).status, 429);
        assert.equal(calls.length, 3);
    } finally {
        for (const res of pending) res.end("released");
    }
    for (const response of await Promise.all(requests)) assert.equal(await response.text(), "released");
    assert.equal((await send(target + "/echo")).status, 200);
});
