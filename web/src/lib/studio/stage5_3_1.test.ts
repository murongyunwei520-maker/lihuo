// Stage 5.3.1 视频生产安全收口验收。
// 全部使用本地 fixture / Mock runtime：不开启正式开关、不调用真实视频 API、不创建真实远端任务、不消耗额度。
// 真正的跨标签页 IndexedDB 并发由 scripts/stage5_3_1-reservation-browser.mjs 在独立浏览器里执行。
import "../../../scripts/stage2b-local-storage-stub";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createStage5VideoTestApi } from "./stage5-video-test-support";
import {
    createMemoryStage5ReservationPort,
    planStage5ReservationAcquire,
    stage5ReservationKey,
    type Stage5TaskReservation,
} from "./stage5-task-reservation";
import { classifyStage5SubmitError, isDefiniteSubmitNotCreated } from "./stage5-submit-error";
import { assertStage5VideoBasics, sniffStage5VideoContainer, validateStage5VideoFile } from "./stage5-video-file";
import { BridgeRequestError } from "@/services/api/doubao-bridge";
import { VideoSubmitError } from "@/services/api/video-submit-error";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { useStudioTasks } from "@/stores/use-studio-tasks";
import { useStudioStore } from "@/stores/use-studio-store";
import {
    fixtureAccount,
    fixtureCaps,
    fixtureEpisodeId,
    fixturePlan,
    fixtureProject,
    fixtureProjectId,
    fixtureShotIds,
    readyPreflight,
    resetFixtureStore,
} from "./stage5-test-fixtures";
import { STAGE5_FORMAL_GENERATION_ENABLED } from "./stage5-workbench";
import type { Stage5VideoBatchRuntime } from "./stage5-actions-core";
import type { Stage5VideoBatchInput } from "./stage5-actions-core";
import type { Stage5VideoProductionPlan } from "./stage5-production";
import type { StudioShot } from "@/types/studio";

const referenceImage = { id: "ref-0", name: "ref-0.png", type: "image/png", dataUrl: "data:image/png;base64,AA==" };
const fixtureModel = "builtin-doubao::Seedance 2.0 Mini";

function mp4Blob(size = 64) {
    const bytes = new Uint8Array(size);
    bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0);
    return new Blob([bytes], { type: "video/mp4" });
}

function apiWith(handlers: {
    createTask?: () => Promise<{ id: string; provider: "doubao"; model: string }>;
    storeVideo?: () => Promise<{ storageKey: string; url: string; bytes: number; mimeType: string }>;
    readVideoBlob?: (storageKey: string) => Promise<Blob | null | undefined>;
    probeVideoMetadata?: (blob: Blob) => Promise<{ ok: boolean; reason?: string; width?: number; height?: number; durationMs?: number }>;
    runPreflight?: () => Promise<ReturnType<typeof readyPreflight>>;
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
        storeVideo: async () => handlers.storeVideo
            ? handlers.storeVideo()
            : { storageKey: `video:mock-${counts.create}`, url: "blob:mock", bytes: 4, mimeType: "video/mp4" },
        ...(handlers.readVideoBlob ? { readVideoBlob: handlers.readVideoBlob } : {}),
        ...(handlers.probeVideoMetadata ? { probeVideoMetadata: handlers.probeVideoMetadata } : {}),
        ...(handlers.runPreflight ? { runPreflight: handlers.runPreflight } : {}),
    };
    const api = createStage5VideoTestApi(runtime);
    return { api, counts };
}

function batchInput(plan: Stage5VideoProductionPlan, config: AiConfig, overrides: Partial<Stage5VideoBatchInput> = {}): Stage5VideoBatchInput {
    return {
        projectId: fixtureProjectId,
        currentEpisodeId: fixtureEpisodeId,
        config,
        scope: "episode",
        selectedShotIds: [...fixtureShotIds],
        currentShotId: fixtureShotIds[0],
        confirmed: true,
        confirmationSignature: plan.signature,
        plan,
        ...overrides,
    };
}

function shotOf(shotId = fixtureShotIds[0]) {
    return useStudioStore.getState().projects.find((item) => item.id === fixtureProjectId)?.episodes[0].shots.find((item) => item.id === shotId) as StudioShot;
}

test("1.【单元测试】R1 占位决策：插入 / 续租 / 过期接管 / 活跃阻断", () => {
    const input = { projectId: "p", shotId: "s", signature: "sig", taskId: "t1", ownerId: "tab-a" };
    assert.equal(planStage5ReservationAcquire(undefined, input, 1000).action, "insert");
    const existing: Stage5TaskReservation = {
        key: stage5ReservationKey("p", "s", "sig"),
        projectId: "p", shotId: "s", signature: "sig", taskId: "t1", ownerId: "tab-a",
        status: "held", createdAt: 900, updatedAt: 900, expiresAt: 2000,
    };
    assert.equal(planStage5ReservationAcquire(existing, input, 1500).action, "renew");
    assert.equal(planStage5ReservationAcquire(existing, { ...input, taskId: "t2" }, 1500).action, "blocked");
    assert.equal(planStage5ReservationAcquire(existing, { ...input, taskId: "t2" }, 2000).action, "takeover");
});

test("2.【单元测试·内存端口】R1 同一签名并发只有一个成功；不同镜头 / 签名互不阻塞", async () => {
    const port = createMemoryStage5ReservationPort();
    const base = { projectId: "p", shotId: "s", signature: "sig", ttlMs: 60_000, now: 1000 };
    const [a, b] = await Promise.all([
        port.acquire({ ...base, taskId: "tab-a" }),
        port.acquire({ ...base, taskId: "tab-b" }),
    ]);
    assert.equal([a.ok, b.ok].filter(Boolean).length, 1, "同一 key 只能有一个占位成功");
    const otherShot = await port.acquire({ ...base, shotId: "s2", taskId: "tab-c" });
    const otherSignature = await port.acquire({ ...base, signature: "sig-2", taskId: "tab-d" });
    assert.equal(otherShot.ok, true);
    assert.equal(otherSignature.ok, true);
});

test("3.【集成测试·Mock】R1 单镜头并发提交只创建一次远端任务，失败方提示核对已有任务", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api, counts } = apiWith();
    const [first, second] = await Promise.all([
        api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-race" }),
        api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-race" }),
    ]);
    assert.equal([first.ok, second.ok].filter(Boolean).length, 1);
    assert.equal(counts.create, 1, "只能有一个请求进入远端提交");
    const blocked = [first, second].find((item) => !item.ok);
    assert.equal(blocked?.blocked, true);
    assert.match(blocked?.error ?? "", /已有.*任务|不会重复提交/);
});

test("4.【集成测试·Mock】R1 已有占位后同 shot 被阻断，但不同 shot 仍可提交", async () => {
    const project = fixtureProject(3);
    resetFixtureStore(project);
    const { api, counts } = apiWith();
    const first = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-shot-1" });
    assert.equal(first.ok, true, first.error);
    const blocked = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-shot-1" });
    assert.equal(blocked.ok, false);
    const other = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[1], { confirmed: true, idempotencyKey: "stage531-shot-1" });
    assert.equal(other.ok, true, other.error);
    assert.equal(counts.create, 2, "不同镜头不共享占位");
});

test("5.【单元测试·内存端口】R1 过期占位可接管，release 只接受同一 taskId", async () => {
    const port = createMemoryStage5ReservationPort();
    const base = { projectId: "p", shotId: "s", signature: "sig", ttlMs: 1000, now: 10_000 };
    const first = await port.acquire({ ...base, taskId: "old" });
    assert.equal(first.ok, true);
    const key = stage5ReservationKey("p", "s", "sig");
    assert.equal(await port.release(key, "not-owner"), false);
    const takeover = await port.acquire({ ...base, taskId: "new", now: 11_001 });
    assert.equal(takeover.ok, true);
    if (takeover.ok) assert.equal(takeover.takeover, true);
    assert.equal(await port.release(key, "old"), false, "旧任务不能释放接管者的占位");
    assert.equal(await port.release(key, "new"), true);
});

test("6.【单元测试·内存端口】R1 刷新后用同一 taskId 恢复；另一个 taskId 仍被阻断", async () => {
    const port = createMemoryStage5ReservationPort();
    const input = { projectId: "p", shotId: "s", signature: "sig", taskId: "task-a", ownerId: "tab-a", now: 1000 };
    assert.equal((await port.acquire(input)).ok, true);
    const resumed = await port.acquire({ ...input, ownerId: "tab-a-reloaded", now: 2000 });
    assert.equal(resumed.ok, true, "刷新后同一任务可以续租恢复");
    const other = await port.acquire({ ...input, taskId: "task-b", ownerId: "tab-b", now: 2000 });
    assert.equal(other.ok, false, "另一个任务不能抢已存在的活跃占位");
});

test("7.【集成测试·Mock】R1 明确本地失败会释放占位，可安全重试", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api } = apiWith({
        createTask: async () => { throw new VideoSubmitError("本地参数校验失败", { phase: "before_request" }); },
    });
    const first = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-release" });
    assert.equal(first.ok, false);
    assert.equal(useStudioTasks.getState().tasks[0].status, "failed_before_remote");
    const second = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-release" });
    assert.notEqual(second.error, "当前镜头已有相同 handoff / 参数的任务占位（可能来自另一个标签页）：不会重复提交；请先到任务中心核对已有任务。");
});

test("8.【集成测试·Mock】R1 已成功任务保留占位，跨标签页不能再次提交同签名", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api } = apiWith();
    const first = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-settled" });
    assert.equal(first.ok, true, first.error);
    const again = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-settled" });
    assert.equal(again.ok, false);
    assert.match(again.error ?? "", /已经提交成功|不会重复提交/);
});

test("9.【单元测试】R2 错误分类矩阵：本地未发 / 明确拒绝 / 结果不确定", () => {
    const cases: Array<[unknown, string]> = [
        [new VideoSubmitError("本地校验失败", { phase: "before_request" }), "not_sent"],
        [new VideoSubmitError("HTTP 400", { phase: "after_request", status: 400 }), "rejected"],
        [new VideoSubmitError("HTTP 401", { phase: "after_request", status: 401 }), "rejected"],
        [new VideoSubmitError("HTTP 403", { phase: "after_request", status: 403 }), "rejected"],
        [new VideoSubmitError("HTTP 422", { phase: "after_request", status: 422 }), "rejected"],
        [new VideoSubmitError("HTTP 429", { phase: "after_request", status: 429 }), "rejected"],
        [new VideoSubmitError("HTTP 408", { phase: "after_request", status: 408 }), "unknown"],
        [new VideoSubmitError("HTTP 409", { phase: "after_request", status: 409 }), "unknown"],
        [new VideoSubmitError("HTTP 500", { phase: "after_request", status: 500 }), "unknown"],
        [new VideoSubmitError("HTTP 502", { phase: "after_request", status: 502 }), "unknown"],
        [new VideoSubmitError("HTTP 503", { phase: "after_request", status: 503 }), "unknown"],
        [new VideoSubmitError("2xx 无 taskId", { phase: "after_request", status: 200 }), "unknown"],
        [new BridgeRequestError("网络中断", 0, true), "unknown"],
        [new BridgeRequestError("桥接 400", 400, false), "rejected"],
        [new BridgeRequestError("桥接 502", 502, true), "unknown"],
    ];
    for (const [error, expected] of cases) {
        assert.equal(classifyStage5SubmitError(error).verdict, expected, String((error as Error).message));
        assert.equal(isDefiniteSubmitNotCreated(error), expected === "not_sent" || expected === "rejected");
    }
});

test("10.【单元测试】R2 不靠错误文案判定；Abort / Timeout / 未识别错误 fail-safe", () => {
    assert.equal(classifyStage5SubmitError(new Error("400 参数错误：模型不支持")).verdict, "unknown");
    assert.equal(classifyStage5SubmitError(new Error("fetch failed")).verdict, "unknown");
    assert.equal(classifyStage5SubmitError(new Error("socket hang up")).verdict, "unknown");
    assert.equal(classifyStage5SubmitError(new DOMException("Aborted", "AbortError")).verdict, "aborted");
    assert.equal(classifyStage5SubmitError(new DOMException("Timeout", "TimeoutError")).verdict, "unknown");
    assert.equal(classifyStage5SubmitError({ response: { status: 400 } }).verdict, "rejected");
    assert.equal(classifyStage5SubmitError({ response: { status: 502 } }).verdict, "unknown");
    assert.equal(classifyStage5SubmitError({ code: "ERR_NETWORK", request: {} }).verdict, "unknown");
    assert.equal(isDefiniteSubmitNotCreated(new Error("400 参数错误：模型不支持")), false);
});

test("11.【集成测试·Mock】R2 400 进入 failed_before_remote，502 保持 unknown", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const rejected = apiWith({ createTask: async () => { throw new BridgeRequestError("请求参数错误", 400, false); } });
    const r1 = await rejected.api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-400" });
    assert.equal(r1.ok, false);
    assert.equal(useStudioTasks.getState().tasks[0].status, "failed_before_remote");

    resetFixtureStore(fixtureProject());
    useStudioTasks.setState({ tasks: [] });
    const ambiguous = apiWith({ createTask: async () => { throw new BridgeRequestError("代理 502", 502, true); } });
    const r2 = await ambiguous.api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-502" });
    assert.equal(r2.ok, false);
    const task = useStudioTasks.getState().tasks[0];
    assert.equal(task.status, "unknown");
    assert.equal(task.submitState, "unknown");
    assert.match(task.error ?? "", /无法确认|不确定/);
});

test("12.【单元测试】R3 storageKey / bytes 基础校验必须 fail-closed", () => {
    assert.equal(assertStage5VideoBasics({ storageKey: "", bytes: 10, mimeType: "video/mp4" }).ok, false);
    assert.equal(assertStage5VideoBasics({ storageKey: "video:a", bytes: undefined, mimeType: "video/mp4" }).ok, false);
    assert.equal(assertStage5VideoBasics({ storageKey: "video:a", bytes: Number.NaN, mimeType: "video/mp4" }).ok, false);
    assert.equal(assertStage5VideoBasics({ storageKey: "video:a", bytes: Number.POSITIVE_INFINITY, mimeType: "video/mp4" }).ok, false);
    assert.equal(assertStage5VideoBasics({ storageKey: "video:a", bytes: 0, mimeType: "video/mp4" }).ok, false);
    assert.equal(assertStage5VideoBasics({ storageKey: "video:a", bytes: -1, mimeType: "video/mp4" }).ok, false);
    assert.equal(assertStage5VideoBasics({ storageKey: "video:a", bytes: "10" as unknown as number, mimeType: "video/mp4" }).ok, false);
    assert.equal(assertStage5VideoBasics({ storageKey: "video:a", bytes: 10, mimeType: "image/png" }).ok, false);
    assert.equal(assertStage5VideoBasics({ storageKey: "video:a", bytes: 10, mimeType: "video/mp4" }).ok, true);
});

test("13.【单元测试】R3 容器特征 / MIME / 解码探测", async () => {
    const validMp4 = mp4Blob();
    const validHead = new Uint8Array(await validMp4.slice(0, 32).arrayBuffer());
    assert.equal(sniffStage5VideoContainer(validHead), "mp4");
    assert.equal(sniffStage5VideoContainer(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])), "webm");
    assert.equal(sniffStage5VideoContainer(new Uint8Array([0x4f, 0x67, 0x67, 0x53])), "ogg");
    assert.equal(sniffStage5VideoContainer(new Uint8Array([0x00, 0x01, 0x02, 0x03])), "unknown");

    const deps = { readBlob: async () => validMp4, probe: async () => ({ ok: true, width: 1280, height: 720, durationMs: 5000 }) };
    const ok = await validateStage5VideoFile({ storageKey: "video:a", bytes: validMp4.size, mimeType: "video/mp4" }, deps);
    assert.equal(ok.ok, true, ok.ok ? "" : ok.reason);

    const missing = await validateStage5VideoFile({ storageKey: "video:a", bytes: validMp4.size, mimeType: "video/mp4" }, { ...deps, readBlob: async () => null });
    assert.equal(missing.ok, false);
    const wrongMime = await validateStage5VideoFile({ storageKey: "video:a", bytes: validMp4.size, mimeType: "video/mp4" }, { ...deps, readBlob: async () => new Blob([validMp4], { type: "image/png" }) });
    assert.equal(wrongMime.ok, false);
    const notVideo = await validateStage5VideoFile({ storageKey: "video:a", bytes: 12, mimeType: "video/mp4" }, { ...deps, readBlob: async () => new Blob(["not a video"], { type: "video/mp4" }) });
    assert.equal(notVideo.ok, false);
    const probeFailed = await validateStage5VideoFile({ storageKey: "video:a", bytes: validMp4.size, mimeType: "video/mp4" }, { ...deps, probe: async () => ({ ok: false, reason: "无法解码" }) });
    assert.equal(probeFailed.ok, false);
    const wrongContainer = await validateStage5VideoFile({ storageKey: "video:a", bytes: validMp4.size, mimeType: "video/webm" }, deps);
    assert.equal(wrongContainer.ok, false);
});

test("14.【集成测试·Mock】R3 bytes 未知时任务失败，不写正式 / 候选版本并保留远端任务", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api } = apiWith({
        storeVideo: async () => ({ storageKey: "video:bad-bytes", url: "blob:bad", bytes: Number.NaN, mimeType: "video/mp4" }),
    });
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-nan-bytes" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /字节数无效/);
    const shot = shotOf();
    assert.equal(shot.videoRef, undefined);
    assert.equal((shot.videoVersions ?? []).length, 0);
    assert.equal(shot.videoRemote?.taskId, "mock-remote-1");
    assert.equal(useStudioTasks.getState().tasks[0].status, "failed");
});

test("15.【集成测试·Mock】R3 非视频文件 fail-closed，不产生候选版本", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api } = apiWith({
        storeVideo: async () => ({ storageKey: "video:fake", url: "blob:fake", bytes: 12, mimeType: "video/mp4" }),
        readVideoBlob: async () => new Blob(["plain text"], { type: "text/plain" }),
    });
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage531-fake-video" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /MIME|容器|视频/);
    const shot = shotOf();
    assert.equal(shot.videoRef, undefined);
    assert.equal((shot.videoVersions ?? []).length, 0);
    assert.equal(shot.videoRemote?.taskId, "mock-remote-1");
});

test("16.【集成测试·Mock】R4 批量计数把已成功跳过与新建分开", async () => {
    const project = fixtureProject(3);
    const config = useConfigStore.getState().config;
    const plan = fixturePlan(project, config, { scope: "episode", shotIds: [...fixtureShotIds], preflight: readyPreflight(3) });
    assert.equal(plan.ready, true, plan.blockers.join("；"));
    resetFixtureStore(project);
    const { api } = apiWith({ runPreflight: async () => readyPreflight(3) });
    const single = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, plan.targets[0].shotId, { confirmed: true, idempotencyKey: plan.targets[0].signature });
    assert.equal(single.ok, true, single.error);
    const batch = await api.runStage5VideoBatch(batchInput(plan, config));
    assert.equal(batch.ok, true, batch.error);
    assert.deepEqual(batch.counts, { created: 2, skippedSucceeded: 1, existing: 0, failed: 0 });
    assert.equal(batch.createdTaskIds?.length, 2);
    assert.equal(batch.taskIds?.length, 3);
    assert.equal(new Set(batch.createdTaskIds).size, 2);
    assert.equal(batch.createdTaskIds?.includes(single.taskId!), false, "已有任务 ID 不能计入新创建");
});

test("17.【集成测试·Mock】R4 已有占位计入 existing，不计入 created；其余镜头继续提交", async () => {
    const project = fixtureProject(3);
    const config = useConfigStore.getState().config;
    const plan = fixturePlan(project, config, { scope: "episode", shotIds: [...fixtureShotIds], preflight: readyPreflight(3) });
    resetFixtureStore(project);
    const { api } = apiWith({ runPreflight: async () => readyPreflight(3) });
    await api.reservation.acquire({
        projectId: fixtureProjectId,
        shotId: plan.targets[0].shotId,
        signature: plan.targets[0].signature,
        taskId: "other-tab-task",
        ownerId: "other-tab",
    });
    const batch = await api.runStage5VideoBatch(batchInput(plan, config));
    assert.equal(batch.ok, true, batch.error);
    assert.deepEqual(batch.counts, { created: 2, skippedSucceeded: 0, existing: 1, failed: 0 });
    assert.equal(batch.createdTaskIds?.length, 2);
    assert.equal(batch.existing?.[0]?.shotId, plan.targets[0].shotId);
    assert.equal(batch.reusedTaskIds?.includes("other-tab-task"), true);
});

test("18.【单元测试·静态】R5 旧版视频组件没有路由 / 生产入口引用，版本切换被禁用", async () => {
    const srcRoot = path.resolve(process.cwd(), "src");
    const target = path.join(srcRoot, "pages/drama/steps/video-step.tsx");
    assert.equal(fs.existsSync(target), true, "旧文件必须保留，不能删除");
    const content = fs.readFileSync(target, "utf8");
    assert.match(content, /disabled/, "旧组件的设为正式版本按钮必须禁用");
    assert.doesNotMatch(content, /patchShot\(shot\.id, \{ videoRef: version\.storageKey \}\)/, "不得保留绕过 handoff 的直接写入");
    const offenders: string[] = [];
    const entries = await fs.promises.readdir(srcRoot, { recursive: true, withFileTypes: true });
    const sources = entries.filter(entry => !entry.isDirectory() && /\.tsx?$/.test(entry.name))
        .map(entry => path.join(entry.parentPath, entry.name)).filter(file => file !== target);
    // 限制同时打开的文件数，避免 Windows 冷缓存时逐文件读取耗尽用例时间。
    const batchSize = 32;
    for (let i = 0; i < sources.length; i += batchSize) {
        await Promise.all(sources.slice(i, i + batchSize).map(async file => {
            const source = await fs.promises.readFile(file, "utf8");
            if (/from\s+["'][^"']*video-step["']|import\(["'][^"']*video-step["']\)/.test(source)) offenders.push(path.relative(srcRoot, file));
        }));
    }
    assert.deepEqual(offenders, [], `旧视频组件被重新引用：${offenders.join("、")}`);
});

test("19.【单元测试】R5 正式开关仍为 false，生产入口仍拒绝测试注入", async () => {
    assert.equal(STAGE5_FORMAL_GENERATION_ENABLED, false);
    const { runShotVideo, runStage5VideoBatch } = await import("./actions");
    await assert.rejects(
        () => runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, runtime: { formalGenerationEnabled: true } } as never),
        /不接受测试注入参数/,
    );
    await assert.rejects(
        () => runStage5VideoBatch({ runtime: {} } as never),
        /不接受测试注入参数/,
    );
});

test("20.【集成测试·Mock】R2 远端提交阶段取消保持 unknown，释放占位前必须核对", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const idempotencyKey = "stage531-abort-after-submit";
    const { api } = apiWith({
        createTask: async () => {
            throw new DOMException("Aborted", "AbortError");
        },
    });
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey });
    assert.equal(result.ok, false);
    const task = useStudioTasks.getState().tasks[0];
    assert.equal(task.status, "unknown", "提交阶段取消不能当作本地取消");
    assert.equal(task.submitState, "unknown");
    const reservation = await api.reservation.get(stage5ReservationKey(fixtureProjectId, fixtureShotIds[0], idempotencyKey));
    assert.equal(reservation?.status, "unknown", "unknown 必须保留占位，不能释放给下一次自动提交");
    assert.equal(reservation?.taskId, task.id);
});
