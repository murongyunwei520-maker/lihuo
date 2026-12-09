// Stage 5.3.3：取消安全（P0）与远端错误协议来源可信度（P1）。
// 不开启正式生成、不调用真实模型 / 真实 Bridge；OpenAI / Gemini 使用本机 HTTP 服务验证真实 Adapter 路径。
import "../../../scripts/stage2b-local-storage-stub";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import axios from "axios";

import { createStage5VideoTestApi } from "./stage5-video-test-support";
import {
    createMemoryStage5ReservationPort,
    stage5ReservationKey,
    type Stage5TaskReservation,
} from "./stage5-task-reservation";
import { classifyStage5SubmitError } from "./stage5-submit-error";
import { BridgeRequestError } from "@/services/api/doubao-bridge";
import { createVideoGenerationTask } from "@/services/api/video";
import {
    classifyVideoAdapterResponseSource,
    isVideoSubmitErrorLike,
    VideoSubmitError,
    type VideoSubmitAdapter,
} from "@/services/api/video-submit-error";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { useStudioTasks } from "@/stores/use-studio-tasks";
import {
    fixtureAccount,
    fixtureCaps,
    fixtureEpisodeId,
    fixtureProject,
    fixtureProjectId,
    fixtureShotIds,
    readyPreflight,
    resetFixtureStore,
} from "./stage5-test-fixtures";
import type { Stage5VideoBatchRuntime } from "./stage5-actions-core";

const referenceImage = { id: "ref-0", name: "ref-0.png", type: "image/png", dataUrl: "data:image/png;base64,AA==" };
const fixtureModel = "builtin-doubao::Seedance 2.0 Mini";

function record(overrides: Partial<Stage5TaskReservation> = {}): Stage5TaskReservation {
    return {
        key: stage5ReservationKey("p", "s", "sig"),
        projectId: "p",
        shotId: "s",
        signature: "sig",
        taskId: "task-a",
        ownerId: "tab-a",
        status: "submitted",
        createdAt: 1000,
        updatedAt: 1000,
        expiresAt: 2000,
        ...overrides,
    };
}

function apiWith(runtimeOverrides: Partial<Stage5VideoBatchRuntime> = {}) {
    const runtime: Partial<Stage5VideoBatchRuntime> = {
        formalGenerationEnabled: true,
        fetchVideoCaps: async () => fixtureCaps(),
        listAccounts: async () => [fixtureAccount()],
        resolveReferences: async () => [referenceImage],
        createTask: async () => ({ id: "mock-remote-1", provider: "doubao", model: fixtureModel }),
        waitTask: async () => ({ blob: new Blob(["mock"], { type: "video/mp4" }) }),
        storeVideo: async () => ({ storageKey: "video:mock", url: "blob:mock", bytes: 4, mimeType: "video/mp4" }),
        runPreflight: async () => readyPreflight(),
        ...runtimeOverrides,
    };
    return createStage5VideoTestApi(runtime);
}

function resetTasks() {
    useStudioTasks.setState({ tasks: [], hydrated: true, maxConcurrent: 1 });
}

async function waitFor(condition: () => boolean, timeoutMs = 2000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (condition()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("等待条件超时");
}

test("1.【P0·单元】cancel 对 unknown 任务不会洗成 cancelled", () => {
    resetTasks();
    useStudioTasks.setState({
        tasks: [{
            id: "task-unknown-cancel", kind: "video", label: "unknown", status: "unknown", submitState: "unknown",
            retryCount: 0, logs: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        }],
    });
    useStudioTasks.getState().cancel("task-unknown-cancel");
    const task = useStudioTasks.getState().tasks[0];
    assert.equal(task.status, "unknown");
    assert.equal(task.submitState, "unknown");
    assert.equal(task.cancelRequest?.remoteConfirmed, false);
});

test("2.【P0·单元】confirmCancelled 遇到已进入远端提交的 Stage 5 任务不落成 cancelled", () => {
    resetTasks();
    useStudioTasks.setState({
        tasks: [{
            id: "task-submitted-confirm", kind: "video", label: "submitted", status: "cancelling", submitState: "submitted",
            projectId: "p", shotId: "s", remote: { provider: "openai", taskId: "remote-1", model: "m" },
            params: { idempotencyKey: "sig" }, retryCount: 0, logs: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        }],
    });
    useStudioTasks.getState().confirmCancelled("task-submitted-confirm");
    const task = useStudioTasks.getState().tasks[0];
    assert.equal(task.status, "unknown", "本地确认不能证明远端终止");
    assert.equal(task.submitState, "unknown");
    assert.equal(task.cancelRequest?.remoteConfirmed, false);
});

test("3.【P0·集成·Mock】submitted 占位在用户停止轮询后仍保留 remoteTaskId", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    resetTasks();
    const port = createMemoryStage5ReservationPort();
    let remoteId = "";
    const api = apiWith({
        reservation: port,
        createTask: async () => {
            remoteId = "remote-submitted-p0";
            return { id: remoteId, provider: "doubao", model: fixtureModel };
        },
        waitTask: async (_config, _task, options) => new Promise((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        }),
    });
    const run = api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "p0-submitted" });
    await waitFor(() => port.records.get(stage5ReservationKey(fixtureProjectId, fixtureShotIds[0], "p0-submitted"))?.status === "submitted");
    const key = stage5ReservationKey(fixtureProjectId, fixtureShotIds[0], "p0-submitted");
    assert.equal(port.records.get(key)?.remoteTaskId, remoteId);
    const task = useStudioTasks.getState().tasks[0];
    useStudioTasks.getState().cancel(task.id);
    useStudioTasks.getState().confirmCancelled(task.id);
    await run;
    const preserved = port.records.get(key);
    assert.ok(preserved, "submitted 占位不能因取消被删除");
    assert.equal(preserved?.remoteTaskId, remoteId);
    assert.equal(preserved?.status, "unknown", "已提交后停止轮询应收敛为 unknown，而不是删除");
});

test("4.【P0·集成·Mock】unknown 占位在取消后仍然存在，原 taskId / remoteTaskId 不变", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    resetTasks();
    const port = createMemoryStage5ReservationPort();
    const api = apiWith({
        reservation: port,
        createTask: async () => { throw new BridgeRequestError("代理 502", 502, true); },
    });
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "p0-unknown" });
    assert.equal(result.ok, false);
    const task = useStudioTasks.getState().tasks[0];
    assert.equal(task.status, "unknown");
    const key = stage5ReservationKey(fixtureProjectId, fixtureShotIds[0], "p0-unknown");
    const before = port.records.get(key);
    assert.ok(before);
    useStudioTasks.getState().cancel(task.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = port.records.get(key);
    assert.ok(after, "unknown 占位不能因取消被删除");
    assert.equal(after?.taskId, before?.taskId);
    assert.equal(after?.status, "unknown");
});

test("5.【P0·单元】安全释放只允许 held 且没有 remoteTaskId 的占位", async () => {
    const port = createMemoryStage5ReservationPort([
        record({ key: stage5ReservationKey("p1", "s", "sig"), projectId: "p1", status: "held", taskId: "t1" }),
        record({ key: stage5ReservationKey("p2", "s", "sig"), projectId: "p2", status: "held", taskId: "t2", remoteTaskId: "r2" }),
        record({ key: stage5ReservationKey("p3", "s", "sig"), projectId: "p3", status: "submitted", taskId: "t3", remoteTaskId: "r3" }),
        record({ key: stage5ReservationKey("p4", "s", "sig"), projectId: "p4", status: "unknown", taskId: "t4" }),
    ]);
    assert.equal(await port.release(stage5ReservationKey("p1", "s", "sig"), "t1", { statuses: ["held"], remoteTaskId: null }), true);
    assert.equal(await port.release(stage5ReservationKey("p2", "s", "sig"), "t2", { statuses: ["held"], remoteTaskId: null }), false);
    assert.equal(await port.release(stage5ReservationKey("p3", "s", "sig"), "t3", { statuses: ["held"], remoteTaskId: null }), false);
    assert.equal(await port.release(stage5ReservationKey("p4", "s", "sig"), "t4", { statuses: ["held"], remoteTaskId: null }), false);
    assert.equal(port.records.size, 3);
});

// ---- P1：真实 OpenAI / Gemini Adapter 路径（本机 HTTP，不发真实模型请求） ----

type MockReply = {
    status: number;
    body: unknown;
    mode?: "json" | "text" | "destroy";
};

let upstreamReply: MockReply = { status: 400, body: {} };
let proxyReply: MockReply = { status: 400, body: {} };
let upstreamServer: http.Server | undefined;
let proxyServer: http.Server | undefined;
let upstreamPort = 0;
let proxyPort = 0;

function startReplyServer(getReply: () => MockReply): Promise<{ server: http.Server; port: number }> {
    return new Promise((resolve, reject) => {
        const server = http.createServer((request, response) => {
            request.resume();
            const reply = getReply();
            if (reply.mode === "destroy") {
                request.socket.destroy();
                return;
            }
            const body = reply.mode === "text" ? String(reply.body) : JSON.stringify(reply.body);
            response.writeHead(reply.status, { "Content-Type": reply.mode === "text" ? "text/plain" : "application/json" });
            response.end(body);
        });
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (!address || typeof address === "string") {
                reject(new Error("无法获取测试服务端口"));
                return;
            }
            resolve({ server, port: address.port });
        });
    });
}

function configFor(adapter: "openai" | "gemini", baseUrl: string, proxy = false, proxyUrl = ""): AiConfig {
    const apiFormat = adapter === "gemini" ? "gemini" : "openai";
    const model = "test-video";
    return {
        channelMode: "remote",
        baseUrl,
        apiKey: "test-key",
        apiFormat,
        channels: [{ id: "test-channel", name: "test", baseUrl, apiKey: "test-key", apiFormat, models: [{ name: model, capability: "video" }] }],
        model,
        imageModel: "",
        videoModel: model,
        textModel: "",
        audioModel: "",
        audioVoice: "alloy",
        audioFormat: "mp3",
        audioSpeed: "1",
        audioInstructions: "",
        videoSeconds: "4",
        vquality: "720",
        videoGenerateAudio: "false",
        videoWatermark: "false",
        videoMode: "frames",
        doubaoAccountId: "",
        systemPrompt: "",
        reasoningEffort: "auto",
        models: [model],
        quality: "auto",
        size: "16:9",
        background: "auto",
        count: "1",
        canvasImageCount: "1",
        proxyEnabled: proxy,
        proxyUrl,
        nodeRegenerateBehavior: "new-node",
        autoFocusOnSelect: false,
    };
}

function installConfig(adapter: "openai" | "gemini", baseUrl: string, proxy = false, proxyUrl = "") {
    const config = configFor(adapter, baseUrl, proxy, proxyUrl);
    useConfigStore.setState({ config });
    return config;
}

async function classifyAdapterCall(adapter: "openai" | "gemini", proxy: boolean) {
    const config = installConfig(adapter, `http://127.0.0.1:${upstreamPort}/v1`, proxy, `http://127.0.0.1:${proxyPort}`);
    try {
        await createVideoGenerationTask(config, "test prompt");
    } catch (error) {
        return error;
    }
    assert.fail("测试服务应返回失败");
}

/** 真实 Bridge Adapter 路径：只拦截 fetch，不连接真实 Bridge / 真实豆包账号。 */
async function classifyBridgeAdapterCall(status: number) {
    const { useBridgeProject } = await import("@/stores/use-bridge-project");
    const previous = useBridgeProject.getState().projectId;
    useBridgeProject.getState().select("project-stage533");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/health")) return Response.json({ ok: true, bridgeDeviceId: "test-device" });
        if (url.endsWith("/api/auth/csrf")) return Response.json({ ok: true });
        if (url.endsWith("/api/bridge-tasks")) return Response.json({ ok: true, data: {
            projectId: "project-stage533", deviceId: "test-device", taskId: "test-task", localJobId: "test-task",
        } });
        if (url.endsWith("/test-task/grants")) return Response.json({ ok: true, data: { grant: "test-grant" } });
        if (url.includes("/api/accounts")) {
            return new Response(JSON.stringify({
                ok: true,
                accounts: [{ id: "acct-bridge-stage533", name: "Stage533 Test", provider: "doubao", state: { loggedIn: true } }],
            }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.endsWith("/api/jobs")) {
            return new Response(JSON.stringify({ ok: false, error: "bridge proxy rewrite" }), {
                status,
                headers: { "content-type": "application/json" },
            });
        }
        void init;
        throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    const config = {
        ...configFor("openai", `http://127.0.0.1:${upstreamPort}/v1`),
        channelMode: "local" as const,
        videoModel: "builtin-doubao::Seedance 2.0 Mini",
        model: "builtin-doubao::Seedance 2.0 Mini",
        doubaoAccountId: "acct-bridge-stage533",
        proxyEnabled: false,
        proxyUrl: "",
    } as AiConfig;
    try {
        await createVideoGenerationTask(config, "test prompt");
        assert.fail("Bridge 测试应返回失败");
    } catch (error) {
        return error;
    } finally {
        useBridgeProject.getState().select(previous);
        globalThis.fetch = originalFetch;
    }
}

const previousHttpAgent = axios.defaults.httpAgent;
const testHttpAgent = new http.Agent({ keepAlive: false });

after(async () => {
    axios.defaults.httpAgent = previousHttpAgent;
    testHttpAgent.destroy();
    await new Promise<void>((resolve) => upstreamServer?.close(() => resolve()) ?? resolve());
    await new Promise<void>((resolve) => proxyServer?.close(() => resolve()) ?? resolve());
    useConfigStore.setState({ config: { ...useConfigStore.getState().config, proxyEnabled: false, proxyUrl: "" } });
});

test("6.【P1·前置】启动本机 OpenAI / Gemini 测试服务", async () => {
    // 单独连接每个回环用例，避免重用上一例的断开或 408 连接。
    axios.defaults.httpAgent = testHttpAgent;
    const upstream = await startReplyServer(() => upstreamReply);
    const proxy = await startReplyServer(() => proxyReply);
    upstreamServer = upstream.server;
    proxyServer = proxy.server;
    upstreamPort = upstream.port;
    proxyPort = proxy.port;
    assert.ok(upstreamPort > 0 && proxyPort > 0);
});

test("7.【P1·真实 Adapter】OpenAI 上游协议 400/401/403/404/422/429 明确拒绝 → rejected", async () => {
    for (const status of [400, 401, 403, 404, 422, 429]) {
        upstreamReply = { status, body: { error: { message: "invalid model", type: "invalid_request_error", code: "invalid_value" } } };
        const error = await classifyAdapterCall("openai", false);
        assert.equal(isVideoSubmitErrorLike(error), true);
        assert.equal((error as VideoSubmitError).adapter, "openai");
        assert.equal((error as VideoSubmitError).responseSource, "upstream", `HTTP ${status}`);
        assert.equal(classifyStage5SubmitError(error).verdict, "rejected", `HTTP ${status}`);
    }
});

test("8.【P1·真实 Adapter】OpenAI 代理层 400 / 403 改写 → unknown", async () => {
    for (const status of [400, 403]) {
        upstreamReply = { status, body: { error: { message: "invalid model", type: "invalid_request_error", code: "invalid_value" } } };
        proxyReply = { status, body: { error: { message: "proxy rewrite", type: "invalid_request_error", code: "proxy" } } };
        const error = await classifyAdapterCall("openai", true);
        assert.equal((error as VideoSubmitError).responseSource, "proxy");
        assert.equal((error as VideoSubmitError).protocolRejected, false);
        assert.equal(classifyStage5SubmitError(error).verdict, "unknown");
    }
});

test("9.【P1·真实 Adapter】OpenAI 408 / 409 / 502 / 503 与 2xx 缺 id / 解析失败 / 网络中断 → unknown", async () => {
    const cases: Array<[string, MockReply]> = [
        ["408", { status: 408, body: { error: { message: "timeout", type: "timeout" } } }],
        ["409", { status: 409, body: { error: { message: "conflict", type: "conflict" } } }],
        ["502", { status: 502, body: { error: { message: "gateway" } } }],
        ["503", { status: 503, body: { error: { message: "unavailable" } } }],
        ["2xx-no-id", { status: 200, body: {} }],
        ["parse-fail", { status: 200, body: "not-json", mode: "text" }],
        ["network", { status: 500, body: {}, mode: "destroy" }],
    ];
    for (const [label, reply] of cases) {
        upstreamReply = reply;
        const error = await classifyAdapterCall("openai", false);
        assert.ok(error instanceof VideoSubmitError, label);
        assert.equal(error.phase, "after_request", label);
        if (reply.status >= 400 && reply.mode !== "destroy") assert.equal(error.status, reply.status, label);
        assert.equal(classifyStage5SubmitError(error).verdict, "unknown", label);
    }
});

test("10.【P1·真实 Adapter】Gemini 上游协议 400/422 明确拒绝 → rejected", async () => {
    for (const status of [400, 422]) {
        upstreamReply = { status, body: { error: { code: status, message: "invalid argument", status: "INVALID_ARGUMENT" } } };
        const error = await classifyAdapterCall("gemini", false);
        assert.equal((error as VideoSubmitError).adapter, "gemini");
        assert.equal((error as VideoSubmitError).responseSource, "upstream");
        assert.equal(classifyStage5SubmitError(error).verdict, "rejected");
    }
});

test("11.【P1·真实 Adapter】Gemini 代理层 400 / 429 改写 → unknown", async () => {
    for (const status of [400, 429]) {
        upstreamReply = { status, body: { error: { code: status, message: "invalid", status: "INVALID_ARGUMENT" } } };
        proxyReply = { status, body: { error: { code: status, message: "proxy rewrite", status: "PROXY" } } };
        const error = await classifyAdapterCall("gemini", true);
        assert.equal((error as VideoSubmitError).responseSource, "proxy");
        assert.equal((error as VideoSubmitError).protocolRejected, false);
        assert.equal(classifyStage5SubmitError(error).verdict, "unknown");
    }
});

test("12.【P1·单元】Bridge 400 / 422 生产包装与 502 / 503 均为 unknown；旧 raw 400 兼容断言保留", () => {
    for (const status of [400, 422, 502, 503]) {
        const production = new VideoSubmitError(`Bridge ${status}`, {
            phase: "after_request", status, adapter: "doubao-bridge", protocolRejected: false, responseSource: "bridge",
        });
        assert.equal(classifyStage5SubmitError(production).verdict, "unknown", `Bridge ${status}`);
        const mislabeled = new VideoSubmitError(`Bridge ${status} mislabeled`, {
            phase: "after_request", status, adapter: "doubao-bridge", protocolRejected: true, responseSource: "bridge",
        });
        assert.equal(classifyStage5SubmitError(mislabeled).verdict, "unknown", `Bridge ${status} mislabeled`);
    }
    // Stage 5.3.1 / 5.3.2 已存在断言：raw BridgeRequestError 400 仍是旧兼容路径。
    assert.equal(classifyStage5SubmitError(new BridgeRequestError("桥接 400", 400, false)).verdict, "rejected");
});

test("12b.【P1·真实 Adapter】Bridge 生产包装 400 / 422 / 502 / 503 一律 unknown", async () => {
    for (const status of [400, 422, 502, 503]) {
        const error = await classifyBridgeAdapterCall(status);
        assert.equal(isVideoSubmitErrorLike(error), true, `Bridge ${status}`);
        assert.equal((error as VideoSubmitError).adapter, "doubao-bridge", `Bridge ${status}`);
        assert.equal((error as VideoSubmitError).status, status, `Bridge ${status}`);
        assert.equal((error as VideoSubmitError).protocolRejected, false, `Bridge ${status}`);
        assert.equal((error as VideoSubmitError).responseSource, "bridge", `Bridge ${status}`);
        assert.equal(classifyStage5SubmitError(error).verdict, "unknown", `Bridge ${status}`);
    }
});

test("13.【P1·单元】generic / cloud / plugin 未知来源 4xx 一律 unknown；上游来源标记才会 rejected", () => {
    for (const adapter of ["generic", "cloud", "plugin"] as VideoSubmitAdapter[]) {
        const error = new VideoSubmitError(`${adapter} 400`, {
            phase: "after_request", status: 400, adapter, protocolRejected: true, responseSource: "unknown",
        });
        assert.equal(classifyStage5SubmitError(error).verdict, "unknown", adapter);
    }
    const trusted = new VideoSubmitError("OpenAI upstream 400", {
        phase: "after_request", status: 400, adapter: "openai", protocolRejected: true, responseSource: "upstream",
    });
    assert.equal(classifyStage5SubmitError(trusted).verdict, "rejected");
});

test("14.【P1·单元】响应来源分类：同 origin + 协议体才 upstream；代理前缀 / 未知结构 / 网关 unknown", () => {
    const base = "https://api.openai.com/v1";
    assert.equal(classifyVideoAdapterResponseSource({
        adapter: "openai", baseUrl: base, requestUrl: `${base}/videos`, status: 400,
        responseData: { error: { message: "bad", type: "invalid_request_error", code: "bad" } },
    }), "upstream");
    assert.equal(classifyVideoAdapterResponseSource({
        adapter: "openai", baseUrl: base, requestUrl: "http://127.0.0.1:5179/https://api.openai.com/v1/videos", status: 400,
        responseData: { error: { message: "proxy", type: "invalid_request_error" } },
    }), "proxy");
    assert.equal(classifyVideoAdapterResponseSource({
        adapter: "openai", baseUrl: base, requestUrl: `${base}/videos`, status: 400, responseData: "<html>bad gateway</html>",
    }), "unknown");
    assert.equal(classifyVideoAdapterResponseSource({
        adapter: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", requestUrl: "https://generativelanguage.googleapis.com/v1beta/models/x:predictLongRunning",
        status: 429, responseData: { error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED" } },
    }), "upstream");
    assert.equal(classifyVideoAdapterResponseSource({
        adapter: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", requestUrl: "https://generativelanguage.googleapis.com/v1beta/models/x:predictLongRunning",
        status: 502, responseData: { error: { message: "bad gateway" } },
    }), "gateway");
});
