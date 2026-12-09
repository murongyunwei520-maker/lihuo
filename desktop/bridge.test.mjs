import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { identityPath, identityProof } from "../doubao-bridge/lib/desktop-identity.mjs";

async function freePort() {
    const socket = createServer().listen(0, "127.0.0.1");
    await once(socket, "listening");
    const { port } = socket.address();
    socket.close();
    await once(socket, "close");
    return port;
}

async function waitForHealth(url) {
    for (let attempt = 0; attempt < 100; attempt++) {
        try { if ((await fetch(url)).ok) return; }
        catch { /* starting */ }
        await delay(100);
    }
    assert.fail(`Service not ready: ${url}`);
}

function pipeResponse(socketPath, path) {
    return new Promise((resolve, reject) => {
        const req = request({ socketPath, path, headers: { host: "127.0.0.1" } }, res => {
            let content = "";
            res.setEncoding("utf8");
            res.on("data", chunk => { content += chunk; });
            res.once("error", reject);
            res.once("end", () => resolve({ status: res.statusCode, body: JSON.parse(content) }));
        });
        req.on("error", reject);
        req.end();
    });
}

test("managed Bridge authenticates its listener and proxies the existing API over the private socket", async t => {
    const dir = mkdtempSync(join(tmpdir(), "lihuo-desktop-bridge-test-"));
    const key = randomBytes(32).toString("hex");
    const socket = process.platform === "win32" ? `\\\\.\\pipe\\lihuo-test-${randomBytes(16).toString("hex")}` : join(dir, "bridge.sock");
    const bridgePort = await freePort();
    const shellPort = await freePort();
    const version = "desktop-test";
    const base = `http://127.0.0.1:${bridgePort}`;
    const origin = `http://127.0.0.1:${shellPort}`;
    const shellKey = randomBytes(32).toString("hex");
    const env = {
        ...process.env, DOUBAO_BRIDGE_HOST: "127.0.0.1", DOUBAO_BRIDGE_PORT: String(bridgePort),
        DOUBAO_ACCOUNTS_DIR: join(dir, "accounts"), LIHUO_BRIDGE_KEY: key, LIHUO_BRIDGE_PIPE: socket,
        LIHUO_BRIDGE_VERSION: version,
    };
    let bridge;
    let shell;
    let legacy;
    async function shutdown() {
        if (bridge?.connected) {
            const exited = once(bridge, "exit");
            bridge.disconnect();
            await exited;
        }
    }
    t.after(async () => {
        await shutdown();
        if (legacy?.listening) await new Promise(resolve => legacy.close(resolve));
        if (shell && shell.exitCode === null && shell.signalCode === null) {
            const exited = once(shell, "exit");
            shell.kill();
            await exited;
        }
        rmSync(dir, { recursive: true, force: true });
    });
    function startBridge() {
        return spawn(process.execPath, [resolve(import.meta.dirname, "../doubao-bridge/server.mjs")], { env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    }
    bridge = startBridge();
    shell = spawn(process.execPath, [resolve(import.meta.dirname, "../scripts/serve.mjs"), dir, String(shellPort)], {
        env: { ...env, LIHUO_DESKTOP_TOKEN: shellKey }, stdio: "ignore",
    });
    await Promise.all([waitForHealth(`${base}/api/health`), waitForHealth(`${origin}/config.js`)]);

    const challenge = randomBytes(32).toString("hex");
    const identity = await (await fetch(`${base}${identityPath}?challenge=${challenge}`)).json();
    assert.equal(identity.proof, identityProof(key, challenge, version));
    assert.equal((await fetch(`${base}/api/accounts`)).status, 403);
    assert.equal((await pipeResponse(socket, "/api/accounts")).status, 403);
    const pipeIdentity = await pipeResponse(socket, `${identityPath}?challenge=${challenge}`);
    assert.deepEqual(pipeIdentity.body, identity);

    const api = `${origin}/__lihuo_bridge/api/accounts`;
    assert.equal((await fetch(api)).status, 403);
    const headers = { "x-lihuo-token": shellKey, "content-type": "application/json" };
    const list = () => fetch(api, { headers }).then(res => res.json());
    assert.deepEqual((await list()).accounts, []);
    const created = await fetch(api, { method: "POST", headers, body: JSON.stringify({ name: "隔离测试账号" }) });
    assert.equal(created.status, 200);
    assert.equal((await list()).accounts.length, 1);

    await shutdown();
    assert.equal((await fetch(api, { headers })).status, 503);
    legacy = createServer((req, res) => res.end("standalone bridge")).listen(bridgePort, "127.0.0.1");
    await once(legacy, "listening");
    bridge = startBridge();
    const [ready] = await once(bridge, "message");
    assert.equal(ready.type, "bridge-ready");
    assert.equal(await (await fetch(`${base}/api/health`)).text(), "standalone bridge");
    assert.deepEqual((await pipeResponse(socket, `${identityPath}?challenge=${challenge}`)).body, identity);
    assert.equal((await list()).accounts.length, 1);
});
