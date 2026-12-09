// Stage 5.3.2 占位生命周期与远端错误协议加固验收。
// 全部使用内存端口 / Mock runtime：不开启正式开关、不创建真实视频任务、不消耗额度。
import "../../../scripts/stage2b-local-storage-stub";
import { test } from "node:test";
import assert from "node:assert/strict";

import { createStage5VideoTestApi } from "./stage5-video-test-support";
import {
    createMemoryStage5ReservationPort,
    planStage5ReservationAcquire,
    reconcileStage5Reservation,
    releaseStage5UnknownReservation,
    stage5ReservationKey,
    STAGE5_RESERVATION_TTL_MS,
    type Stage5TaskReservation,
} from "./stage5-task-reservation";
import {
    classifyStage5SubmitError,
    isAdapterProtocolRejectStatus,
    isDefiniteSubmitNotCreated,
} from "./stage5-submit-error";
import { BridgeRequestError } from "@/services/api/doubao-bridge";
import { VideoSubmitError } from "@/services/api/video-submit-error";
import { useStudioTasks } from "@/stores/use-studio-tasks";
import { useStudioStore } from "@/stores/use-studio-store";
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

function apiWith(handlers: {
    createTask?: () => Promise<{ id: string; provider: "doubao"; model: string }>;
} = {}) {
    const counts = { create: 0 };
    const runtime: Partial<Stage5VideoBatchRuntime> = {
        formalGenerationEnabled: true,
        fetchVideoCaps: async () => fixtureCaps(),
        listAccounts: async () => [fixtureAccount()],
        resolveReferences: async () => [referenceImage],
        createTask: async () => {
            counts.create += 1;
            return handlers.createTask ? handlers.createTask() : { id: `mock-remote-${counts.create}`, provider: "doubao", model: fixtureModel };
        },
        waitTask: async () => ({ blob: new Blob(["mock"], { type: "video/mp4" }) }),
        storeVideo: async () => ({ storageKey: `video:mock-${counts.create}`, url: "blob:mock", bytes: 4, mimeType: "video/mp4" }),
        runPreflight: async () => readyPreflight(),
    };
    return { api: createStage5VideoTestApi(runtime), counts };
}

test("1.【单元测试】submitted 超过 15 分钟不能自动 takeover", async () => {
    const input = { projectId: "p", shotId: "s", signature: "sig", taskId: "task-b", ownerId: "tab-b" };
    const existing = record({ status: "submitted", expiresAt: 1000 + STAGE5_RESERVATION_TTL_MS, remoteTaskId: "remote-1" });
    const plan = planStage5ReservationAcquire(existing, input, existing.expiresAt + 1);
    assert.equal(plan.action, "blocked");
    if (plan.action === "blocked") {
        assert.equal(plan.holder.requiresVerification, true);
        assert.equal(plan.holder.remoteTaskId, "remote-1");
    }
    const port = createMemoryStage5ReservationPort([existing]);
    const acquired = await port.acquire({ ...input, now: existing.expiresAt + 1 });
    assert.equal(acquired.ok, false, "TTL 到期不是远端不存在的证明");
});

test("2.【单元测试】unknown 超过 2 小时不能自动 takeover", async () => {
    const existing = record({ status: "unknown", expiresAt: 1000, remoteTaskId: "remote-2" });
    const input = { projectId: "p", shotId: "s", signature: "sig", taskId: "task-b", ownerId: "tab-b", now: 10_000_000 };
    assert.equal(planStage5ReservationAcquire(existing, input, input.now).action, "blocked");
    const port = createMemoryStage5ReservationPort([existing]);
    assert.equal((await port.acquire(input)).ok, false);
});

test("3.【单元测试·内存端口】浏览器关闭 / 重新打开后原占位仍阻止重复提交", async () => {
    const existing = record({ status: "submitted", remoteTaskId: "remote-3" });
    // 新 port 模拟重新打开的浏览器：内存 Map 重新从持久化记录装载，不依赖原心跳。
    const reopened = createMemoryStage5ReservationPort([existing]);
    const blocked = await reopened.acquire({ projectId: "p", shotId: "s", signature: "sig", taskId: "new-tab", ownerId: "tab-new" });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.holder.requiresVerification, true);
});

test("4.【单元测试·内存端口】同一 taskId 可以恢复原占位，即使 TTL 已过", async () => {
    const port = createMemoryStage5ReservationPort([record({ status: "unknown", remoteTaskId: "remote-4", expiresAt: 1 })]);
    const resumed = await port.acquire({ projectId: "p", shotId: "s", signature: "sig", taskId: "task-a", ownerId: "tab-a-reloaded", now: 10_000_000 });
    assert.equal(resumed.ok, true);
    if (resumed.ok) {
        assert.equal(resumed.takeover, false);
        assert.equal(resumed.reservation.status, "unknown", "恢复不能把 unknown 重置为 held");
        assert.equal(resumed.reservation.remoteTaskId, "remote-4");
    }
});

test("5.【单元测试】不同 taskId 不能接管未核对的 submitted / unknown", () => {
    for (const status of ["submitted", "unknown"] as const) {
        const existing = record({ status, expiresAt: 1 });
        const plan = planStage5ReservationAcquire(existing, { projectId: "p", shotId: "s", signature: "sig", taskId: "other" }, 10_000_000);
        assert.equal(plan.action, "blocked", status);
    }
});

test("6.【单元测试】已核对远端成功后 reconcile 正确 settle", async () => {
    const port = createMemoryStage5ReservationPort([record({ status: "submitted", remoteTaskId: "remote-6" })]);
    const result = await reconcileStage5Reservation(port, {
        projectId: "p", shotId: "s", signature: "sig", taskId: "task-a", remoteTaskId: "remote-6", status: "succeeded", now: 5000,
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.reservation.status, "succeeded");
    assert.equal((await port.get(stage5ReservationKey("p", "s", "sig")))?.status, "succeeded");
});

test("7.【单元测试】已核对远端明确失败后 reconcile 正确 settle", async () => {
    const port = createMemoryStage5ReservationPort([record({ status: "submitted", remoteTaskId: "remote-7" })]);
    const result = await reconcileStage5Reservation(port, {
        projectId: "p", shotId: "s", signature: "sig", taskId: "task-a", remoteTaskId: "remote-7", status: "failed", now: 5000,
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.reservation.status, "failed");
});

test("8.【单元测试】远端无法核对时保持 unknown，不自动释放", async () => {
    const port = createMemoryStage5ReservationPort([record({ status: "unknown", remoteTaskId: "remote-8" })]);
    const result = await reconcileStage5Reservation(port, {
        projectId: "p", shotId: "s", signature: "sig", taskId: "task-a", remoteTaskId: "remote-8", status: "unknown", now: 99_999_999,
    });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.reservation.status, "unknown");
});

test("9.【单元测试·内存端口】双标签页并发恢复同一任务只有一个拿到续查租约", async () => {
    const port = createMemoryStage5ReservationPort([record({ status: "submitted", remoteTaskId: "remote-9" })]);
    const key = stage5ReservationKey("p", "s", "sig");
    const [a, b] = await Promise.all([
        port.claimResume(key, "task-a", "resume-a", 30_000, 1000),
        port.claimResume(key, "task-a", "resume-b", 30_000, 1000),
    ]);
    assert.deepEqual([a, b].sort(), ["acquired", "busy"]);
    assert.equal(await port.claimResume(key, "task-a", "resume-b", 30_000, 30_001), "busy");
    assert.equal(await port.claimResume(key, "task-a", "resume-b", 30_000, 31_001), "acquired", "租约过期后可接管轮询，但不影响占位");
});

test("10.【集成测试·Mock】acquire 成功后本地任务创建失败会释放 held 占位", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api, counts } = apiWith();
    const originalStart = useStudioTasks.getState().start;
    useStudioTasks.setState({ start: (() => { throw new Error("local start failed"); }) as typeof originalStart });
    try {
        const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage532-start-fail" });
        assert.equal(result.ok, false);
        assert.match(result.error ?? "", /已释放占位/);
        assert.equal(counts.create, 0);
        const port = api.reservation as ReturnType<typeof createMemoryStage5ReservationPort>;
        assert.equal(port.records.size, 0, "held 占位必须立即释放，不能等 TTL");
    } finally {
        useStudioTasks.setState({ start: originalStart });
    }
});

test("11.【单元测试】Bridge 代理 4xx 改写不能误判为远端未创建", () => {
    const cases = [
        new BridgeRequestError("代理 401", 401, false),
        new BridgeRequestError("代理 403", 403, false),
        new BridgeRequestError("代理 404", 404, false),
        new BridgeRequestError("代理 407", 407, false),
        new VideoSubmitError("代理 403 改写", { phase: "after_request", status: 403, adapter: "doubao-bridge", protocolRejected: false }),
    ];
    for (const error of cases) {
        assert.equal(classifyStage5SubmitError(error).verdict, "unknown", String((error as Error).message));
        assert.equal(isDefiniteSubmitNotCreated(error), false);
    }
    assert.equal(isAdapterProtocolRejectStatus("doubao-bridge", 400), true, "桥接自身 400 协议拒绝仍可判定");
});

test("12.【单元测试】Bridge 502 / 503 进入 unknown", () => {
    for (const status of [502, 503]) {
        assert.equal(classifyStage5SubmitError(new BridgeRequestError(String(status), status, true)).verdict, "unknown");
        assert.equal(classifyStage5SubmitError(new BridgeRequestError(String(status), status, false)).verdict, "unknown");
    }
});

test("13.【单元测试】OpenAI / Gemini 不确定响应进入 unknown", () => {
    const cases = [
        new VideoSubmitError("OpenAI 2xx 无 id", { phase: "after_request", status: 200, adapter: "openai", protocolRejected: false }),
        new VideoSubmitError("OpenAI 502", { phase: "after_request", status: 502, adapter: "openai", protocolRejected: false }),
        new VideoSubmitError("Gemini 2xx 无 name", { phase: "after_request", adapter: "gemini", protocolRejected: false }),
        new VideoSubmitError("Gemini 503", { phase: "after_request", status: 503, adapter: "gemini", protocolRejected: false }),
        new VideoSubmitError("Plugin 400", { phase: "after_request", status: 400, adapter: "plugin", protocolRejected: false }),
    ];
    for (const error of cases) assert.equal(classifyStage5SubmitError(error).verdict, "unknown", error.message);
});

test("14.【单元测试】只有明确协议拒绝才能进入 failed_before_remote", () => {
    const rejected = [
        new VideoSubmitError("OpenAI 400", { phase: "after_request", status: 400, adapter: "openai", protocolRejected: true }),
        new VideoSubmitError("Gemini 422", { phase: "after_request", status: 422, adapter: "gemini", protocolRejected: true }),
        new BridgeRequestError("桥接 400", 400, false),
        new VideoSubmitError("本地未发出", { phase: "before_request" }),
    ];
    for (const error of rejected) assert.equal(isDefiniteSubmitNotCreated(error), true, String((error as Error).message));
    const uncertain = [
        new VideoSubmitError("OpenAI 403 代理", { phase: "after_request", status: 403, adapter: "openai", protocolRejected: false }),
        new VideoSubmitError("Gemini 408", { phase: "after_request", status: 408, adapter: "gemini", protocolRejected: true }),
        new VideoSubmitError("Bridge 403 误标协议拒绝", { phase: "after_request", status: 403, adapter: "doubao-bridge", protocolRejected: true }),
        new VideoSubmitError("Plugin 400 误标协议拒绝", { phase: "after_request", status: 400, adapter: "plugin", protocolRejected: true }),
        new Error("400 参数错误：模型不支持"),
    ];
    for (const error of uncertain) assert.equal(isDefiniteSubmitNotCreated(error), false, String((error as Error).message));
});

test("15.【单元测试】人工释放占位必须有核对依据、原 taskId 和远端 taskId 匹配", async () => {
    const key = stage5ReservationKey("p", "s", "sig");
    const port = createMemoryStage5ReservationPort([record({ status: "unknown", taskId: "task-a", remoteTaskId: "remote-15" })]);
    const short = await releaseStage5UnknownReservation(port, {
        projectId: "p", shotId: "s", signature: "sig", taskId: "task-a", remoteTaskId: "remote-15", evidence: "已查", releasedBy: "local-user",
    });
    assert.equal(short.ok, false);
    const mismatch = await releaseStage5UnknownReservation(port, {
        projectId: "p", shotId: "s", signature: "sig", taskId: "task-a", remoteTaskId: "other", evidence: "查询接口返回 404，Bridge 日志无该 job", releasedBy: "local-user",
    });
    assert.equal(mismatch.ok, false);
    assert.ok(await port.get(key), "核对不通过时占位必须保持不变");
    const ok = await releaseStage5UnknownReservation(port, {
        projectId: "p", shotId: "s", signature: "sig", taskId: "task-a", remoteTaskId: "remote-15", evidence: "查询接口返回 404，Bridge 日志无该 job", releasedBy: "local-user", now: 12345,
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
        assert.equal(ok.audit.originalTaskId, "task-a");
        assert.equal(ok.audit.remoteTaskId, "remote-15");
        assert.equal(ok.audit.evidence, "查询接口返回 404，Bridge 日志无该 job");
        assert.equal(ok.audit.releasedAt, 12345);
    }
    assert.equal(await port.get(key), undefined);
});

test("16.【集成测试·Mock】unknown 任务超过 TTL 后再次提交仍被原占位阻断", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api, counts } = apiWith({
        createTask: async () => { throw new BridgeRequestError("代理 502", 502, true); },
    });
    const first = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage532-unknown-ttl" });
    assert.equal(first.ok, false);
    const tasks = useStudioTasks.getState().tasks;
    assert.equal(tasks[0]?.status, "unknown");
    const port = api.reservation as ReturnType<typeof createMemoryStage5ReservationPort>;
    const key = stage5ReservationKey(fixtureProjectId, fixtureShotIds[0], "stage532-unknown-ttl");
    const persisted = port.records.get(key);
    assert.ok(persisted);
    port.records.set(key, { ...persisted!, expiresAt: 1, updatedAt: 1 });
    const snapshot = useStudioTasks.getState().tasks;
    useStudioTasks.setState({ tasks: [] });
    try {
        const second = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage532-unknown-ttl" });
        assert.equal(second.ok, false);
        assert.equal(second.blockedReason, "existing_task", "清空任务列表后仍应被持久化占位阻断");
        assert.equal(counts.create, 1, "TTL 过期不能成为再次提交的理由");
    } finally {
        useStudioTasks.setState({ tasks: snapshot });
    }
});

test("17.【单元测试】generic / cloud 的非白名单 4xx 不得判为远端未创建", () => {
    const nonAllowlisted = [405, 406, 407, 410, 411, 413, 414, 415, 416, 417, 418, 421, 423, 424, 426, 428, 431, 451];
    for (const status of nonAllowlisted) {
        assert.equal(isAdapterProtocolRejectStatus("generic", status), false, `generic ${status}`);
        assert.equal(isAdapterProtocolRejectStatus("cloud", status), false, `cloud ${status}`);
        assert.equal(isDefiniteSubmitNotCreated({ response: { status } }), false, `generic axios-like ${status}`);
    }
    for (const status of [400, 401, 403, 404, 422, 429]) {
        assert.equal(isAdapterProtocolRejectStatus("generic", status), true, `generic allowlist ${status}`);
        assert.equal(isAdapterProtocolRejectStatus("cloud", status), true, `cloud allowlist ${status}`);
    }
});
