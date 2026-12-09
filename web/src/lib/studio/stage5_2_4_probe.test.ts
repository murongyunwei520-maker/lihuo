// Stage 5.2.4 P2：隔离 Bridge 的真实失败 Probe 注入端到端验证。
// 只使用系统临时目录内的专用测试根、隔离端口与虚构账号；不接触生产 9091 / 真实 Profile。
import "../../../scripts/stage2b-local-storage-stub";
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

import { DOUBAO_BRIDGE_URL, fetchVideoCaps, listAccounts } from "@/services/api/doubao-bridge";
import { resolveDoubaoAccountId } from "@/services/api/doubao-bridge-adapter";
import { createStage5VideoTestApi } from "./stage5-video-test-support";
import { fixtureAccount, fixtureEpisodeId, fixtureProject, fixtureProjectId, fixtureShotIds, resetFixtureStore } from "./stage5-test-fixtures";
import { useStudioTasks } from "@/stores/use-studio-tasks";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "../../../..");
const serverPath = path.join(repoRoot, "doubao-bridge", "server.mjs");
const oldReadAt = "2026-11-28T10:00:00.000Z";

function sha256(file: string) {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").toUpperCase();
}

async function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = typeof address === "object" && address ? address.port : 0;
            server.close((error) => (error ? reject(error) : resolve(port)));
        });
    });
}

async function waitForHealth(base: string, child: ChildProcess, logs: () => string) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`隔离 Bridge 提前退出（exit ${child.exitCode}）\n${logs()}`);
        try {
            const response = await fetch(`${base}/api/health`);
            if (response.ok) return;
        } catch {
            /* 继续等待 */
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error(`隔离 Bridge 15s 内未就绪\n${logs()}`);
}

function writeFakeAccountState(root: string, id: string) {
    const state = path.join(root, id, "state");
    fs.mkdirSync(state, { recursive: true });
    // 仅是本测试的虚构会话标记，不含任何真实 Cookie / Token；Bridge 只按 cookie 名判断登录态。
    fs.writeFileSync(path.join(state, "storage-state.json"), JSON.stringify({
        cookies: [{ name: "sessionid", value: "stage524-test-only-not-a-real-cookie", domain: ".example.test", path: "/" }],
        origins: [],
    }));
    fs.mkdirSync(path.join(state, "deps", "node_modules", "playwright-core"), { recursive: true });
    // 断网失败 probe 不需要 playwright；预创建入口，避免 ensureDeps 复制模板。
    fs.writeFileSync(path.join(state, "deps", "node_modules", "playwright-core", "index.js"), "");
    return state;
}

test("P. 隔离 Bridge 失败 Probe：保留旧快照为 stale-cache，前端入口阻断且 0 任务创建", async () => {
    assert.equal(DOUBAO_BRIDGE_URL, "http://127.0.0.1:9091", "测试必须从生产默认 URL 出发并在测试内重定向");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lihuo-stage524-probe-"));
    let child: ChildProcess | undefined;
    let realFetch: typeof fetch | undefined;
    let bridgeBase = "";
    let childOut = "";
    let childErr = "";
    const accountId = "account-doubao-01";
    const dolaId = "account-dola-01";
    try {
        assert.equal(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep), true, "测试根必须是系统临时目录的专用子目录");
        const port = await freePort();
        assert.notEqual(port, 9091, "不得使用生产 9091");
        bridgeBase = `http://127.0.0.1:${port}`;

        const failProbe = path.join(root, "fail-probe.mjs");
        // 第一次真实刷新成功并写入旧快照；第二次真实刷新失败，验证 Bridge 保留旧快照并标记 stale。
        // probe 收到的是 Bridge 自己计算的 state 目录，避免测试侧伪造路径绕过真实链路。
        fs.writeFileSync(failProbe, [
            "import fs from \"node:fs\";",
            "import path from \"node:path\";",
            "const state = process.argv[2];",
            "const marker = path.join(state, \"stage524-fail-marker\");",
            "const caps = { ok: true, capability: \"视频生成\", model: { current: \"Seedance 2.0 Mini\", options: [\"Seedance 2.5\", \"Seedance 2.0 Mini\"] }, ratio: { current: \"自动\", options: [\"自动\", \"16:9\", \"9:16\"] }, duration: { current: 10, min: 4, max: 15 }, resolution: { current: null, options: [], supported: false }, readAt: \"2026-11-28T10:00:00.000Z\" };",
            "fs.mkdirSync(state, { recursive: true });",
            "if (!fs.existsSync(marker)) {",
            "  fs.writeFileSync(path.join(state, \"video-caps.json\"), JSON.stringify(caps, null, 2));",
            "  fs.writeFileSync(path.join(state, \"storage-state.json\"), JSON.stringify({ cookies: [{ name: \"sessionid\", value: \"stage524-test-only-not-a-real-cookie\", domain: \".example.test\", path: \"/\" }], origins: [] }));",
            "  fs.writeFileSync(marker, \"1\");",
            "  console.log(JSON.stringify(caps));",
            "} else {",
            "  console.log(JSON.stringify({ ok: false, error: \"STAGE524_FAIL_PROBE: forced stale\" }));",
            "  process.exitCode = 1;",
            "}",
        ].join("\n"));
        fs.writeFileSync(path.join(root, "accounts.json"), JSON.stringify({
            accounts: [
                { id: accountId, name: "Stage524豆包", provider: "doubao", providerName: "豆包", createdAt: oldReadAt, lastLoginAt: null },
                { id: dolaId, name: "Stage524Dola", provider: "dola", providerName: "Dola", createdAt: oldReadAt, lastLoginAt: null },
            ],
        }, null, 2));

        const doubaoState = writeFakeAccountState(root, accountId);
        const dolaState = writeFakeAccountState(root, dolaId);
        const capsFile = path.join(doubaoState, "video-caps.json");
        // dola 目录只需存在，不参与视频 caps 刷新。
        void dolaState;

        child = spawn(process.execPath, [serverPath], {
            cwd: path.dirname(serverPath),
            env: {
                ...process.env,
                DOUBAO_ACCOUNTS_DIR: root,
                DOUBAO_BRIDGE_PORT: String(port),
                DOUBAO_BRIDGE_TEST_MODE: "1",
                DOUBAO_BRIDGE_TEST_ROOT: root,
                DOUBAO_VIDEO_CAPS_PROBE: failProbe,
                DOUBAO_KEEP_OPEN: "0",
                DOUBAO_BRIDGE_ALLOWED_ORIGINS: "http://127.0.0.1",
            },
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
        });
        child.stdout?.on("data", (chunk) => { childOut += chunk.toString("utf8"); });
        child.stderr?.on("data", (chunk) => { childErr += chunk.toString("utf8"); });
        const logs = () => `stdout:\n${childOut}\nstderr:\n${childErr}`;
        await waitForHealth(bridgeBase, child, logs);

        realFetch = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (!raw.startsWith(DOUBAO_BRIDGE_URL)) return realFetch!(input, init);
            const redirected = `${bridgeBase}${raw.slice(DOUBAO_BRIDGE_URL.length)}`;
            return realFetch!(redirected, init);
        }) as typeof fetch;

        // 1) 第一次真实刷新成功，probe 自己写入旧快照；第二次失败时 Bridge 必须保留它。
        const live = await fetchVideoCaps(accountId, true);
        assert.equal(live.source, "live");
        assert.equal(live.caps.readAt, oldReadAt);
        assert.equal(fs.existsSync(capsFile), true, "probe 必须在 Bridge 指定的 state 目录写入旧快照");
        const capsHashBefore = sha256(capsFile);
        const stale = await fetchVideoCaps(accountId, true);
        assert.equal(stale.source, "stale-cache");
        assert.equal(stale.stale, true);
        assert.equal(stale.cached, true);
        assert.equal(stale.caps.readAt, oldReadAt, "旧 readAt 必须原样保留");
        assert.match(stale.error ?? "", /STAGE524_FAIL_PROBE/);
        assert.equal(sha256(capsFile), capsHashBefore, "刷新失败不得重写旧快照");

        // 2) 实际 Bridge Adapter 的账号站点隔离。
        const doubaoAccounts = await listAccounts("doubao");
        const dolaAccounts = await listAccounts("dola");
        assert.deepEqual(doubaoAccounts.map((item) => item.id), [accountId]);
        assert.deepEqual(dolaAccounts.map((item) => item.id), [dolaId]);
        assert.equal(await resolveDoubaoAccountId(accountId, "doubao"), accountId);
        assert.equal(await resolveDoubaoAccountId(dolaId, "dola"), dolaId);
        await assert.rejects(() => resolveDoubaoAccountId(dolaId, "doubao"), /不能用于豆包模型.*不会自动换号/);

        // 3) 前端正式入口路径（开关只在测试工厂中为 true）必须被 stale-cache 阻断。
        const project = fixtureProject();
        resetFixtureStore(project);
        let createCalls = 0;
        let referenceCalls = 0;
        const api = createStage5VideoTestApi({
            formalGenerationEnabled: true,
            fetchVideoCaps,
            listAccounts: async () => [fixtureAccount({ id: accountId })],
            resolveReferences: async () => {
                referenceCalls += 1;
                return [];
            },
            createTask: async () => {
                createCalls += 1;
                return { id: "must-not-create", provider: "doubao" as const, model: "builtin-doubao::Seedance 2.0 Mini" };
            },
        });
        const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true });
        assert.equal(result.ok, false);
        assert.equal(result.blocked, true);
        assert.match(result.error ?? "", /能力刷新未通过|快照已过期/);
        assert.equal(createCalls, 0, "远端任务创建次数必须为 0");
        assert.equal(referenceCalls, 0, "不得准备首帧或继续提交");
        assert.equal(useStudioTasks.getState().tasks.length, 0, "本地任务创建次数必须为 0");
        assert.equal(sha256(capsFile), capsHashBefore, "正式入口阻断后仍不得改写旧快照");

        const summary = {
            bridgePort: port,
            testRoot: root,
            probeSource: stale.source,
            stale: stale.stale,
            oldReadAt: stale.caps.readAt,
            doubaoAccounts: doubaoAccounts.map((item) => `${item.id}/${item.provider}`),
            dolaAccounts: dolaAccounts.map((item) => `${item.id}/${item.provider}`),
            frontendBlocked: result.blocked,
            createCalls,
            referenceCalls,
            localTasks: useStudioTasks.getState().tasks.length,
            capsHash: sha256(capsFile),
            probeExecuted: /STAGE524_FAIL_PROBE/.test(stale.error ?? ""),
        };
        console.log(`STAGE524_PROBE_SUMMARY ${JSON.stringify(summary)}`);
    } finally {
        if (realFetch) globalThis.fetch = realFetch;
        if (child && child.exitCode === null) {
            child.kill();
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 3000);
                child?.once("exit", () => {
                    clearTimeout(timer);
                    resolve(undefined);
                });
            });
        }
        // 只删除本测试自己 mkdtemp 创建的目录；不触碰用户已有临时目录 / Profile。
        if (root.startsWith(path.join(os.tmpdir(), "lihuo-stage524-probe-"))) {
            fs.rmSync(root, { recursive: true, force: true });
        }
    }
});
