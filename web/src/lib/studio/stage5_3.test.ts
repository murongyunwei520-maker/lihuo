// Stage 5.3 视频生成正式链路闭环验收。
// 全部使用本地 fixture / Mock runtime：不开启正式开关、不调用真实视频 API、不创建真实远端任务、不消耗额度。
import "../../../scripts/stage2b-local-storage-stub";
import { test } from "node:test";
import assert from "node:assert/strict";

import { runShotVideo, runStage5VideoBatch, resolveVideoResumeIdentity, type Stage5VideoBatchInput } from "./actions";
import {
    stage5VideoImportedVersion,
    stage5VideoSettledTask,
    type Stage5VideoBatchRuntime,
} from "./stage5-actions-core";
import { createStage5VideoTestApi } from "./stage5-video-test-support";
import { VideoSubmitError } from "@/services/api/video-submit-error";
import {
    STAGE5_FORMAL_GENERATION_ENABLED,
    runStage5VideoPreflight,
    stage5ScopeTargets,
    stage5VideoEffectiveParamValues,
    stage5VideoParamFields,
    stage5VideoRequestOptions,
    type Stage5Preflight,
} from "./stage5-workbench";
import { dramaModelKey, dramaModelParams, effectiveProjectConfig, projectModelSelection, withProjectModelParam } from "./model-profile";
import { buildStoryboardHandoff, buildStoryboardHandoffGate } from "./stage4f-handoff";
import { checkStage5VideoCaps } from "./stage5-video-caps";
import {
    canCheckRemoteTask,
    mapRemoteJobToOutcome,
    remoteCheckBlocker,
    remoteCheckPatch,
    remoteResultImportDecision,
} from "./task-remote";
import { recoverInterruptedTask } from "./task-recovery";
import {
    fixtureAccount,
    fixtureCaps,
    fixtureEpisodeId,
    fixturePlan,
    fixtureProject,
    fixtureProjectId,
    fixtureShotIds,
    fixtureStaleCaps,
    readyPreflight,
    resetFixtureStore,
} from "./stage5-test-fixtures";
import type { Stage5VideoProductionPlan } from "./stage5-production";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { useStudioStore } from "@/stores/use-studio-store";
import { useStudioTasks } from "@/stores/use-studio-tasks";
import type { DoubaoJob, DoubaoVideoCapsSnapshot } from "@/services/api/doubao-bridge";
import type { StudioShot, StudioTask } from "@/types/studio";

const referenceImage = { id: "ref-0", name: "ref-0.png", type: "image/png", dataUrl: "data:image/png;base64,AA==" };
const fixtureModel = "builtin-doubao::Seedance 2.0 Mini";

type Counters = { fetch: number; create: number; wait: number; store: number; references: number };

function counters(): Counters {
    return { fetch: 0, create: 0, wait: 0, store: 0, references: 0 };
}

function apiWith(handlers: {
    caps?: () => Promise<DoubaoVideoCapsSnapshot>;
    createTask?: (config: AiConfig) => Promise<{ id: string; provider: "doubao"; model: string }>;
    waitTask?: () => Promise<{ blob: Blob }>;
    storeVideo?: () => Promise<{ storageKey: string; url: string; bytes: number; mimeType: string }>;
    runPreflight?: () => Promise<Stage5Preflight>;
    counters?: Counters;
} = {}) {
    const counts = handlers.counters ?? counters();
    const runtime: Partial<Stage5VideoBatchRuntime> = {
        formalGenerationEnabled: true,
        fetchVideoCaps: async () => {
            counts.fetch += 1;
            return handlers.caps ? handlers.caps() : fixtureCaps();
        },
        listAccounts: async () => [fixtureAccount()],
        resolveReferences: async () => {
            counts.references += 1;
            return [referenceImage];
        },
        createTask: async (config) => {
            counts.create += 1;
            return handlers.createTask ? handlers.createTask(config) : { id: `mock-remote-${counts.create}`, provider: "doubao", model: fixtureModel };
        },
        waitTask: async () => {
            counts.wait += 1;
            return handlers.waitTask ? handlers.waitTask() : { blob: new Blob(["mock"], { type: "video/mp4" }) };
        },
        storeVideo: async () => {
            counts.store += 1;
            return handlers.storeVideo
                ? handlers.storeVideo()
                : { storageKey: `video:mock-${counts.store}`, url: "blob:mock", bytes: 4, mimeType: "video/mp4" };
        },
    };
    if (handlers.runPreflight) runtime.runPreflight = handlers.runPreflight;
    return { api: createStage5VideoTestApi(runtime), counters: counts };
}

function shotOf(shotId = fixtureShotIds[0]): StudioShot {
    const project = useStudioStore.getState().projects.find((item) => item.id === fixtureProjectId);
    const shot = project?.episodes[0]?.shots.find((item) => item.id === shotId);
    assert.ok(shot, "夹具镜头必须存在");
    return shot;
}

function handoffOf() {
    const project = useStudioStore.getState().projects.find((item) => item.id === fixtureProjectId);
    const handoff = project?.episodes[0]?.production?.storyboardHandoff;
    assert.ok(handoff, "夹具正式交接必须存在");
    return handoff;
}

function batchInput(plan: Stage5VideoProductionPlan, config: AiConfig, overrides: Partial<Stage5VideoBatchInput> = {}): Stage5VideoBatchInput {
    return {
        projectId: fixtureProjectId,
        currentEpisodeId: fixtureEpisodeId,
        config,
        scope: "selected",
        selectedShotIds: [...fixtureShotIds],
        currentShotId: fixtureShotIds[0],
        confirmed: true,
        confirmationSignature: plan.signature,
        plan,
        ...overrides,
    };
}

test("1.【集成测试·Mock】合法 4F handoff 可以进入第五步前置校验", async () => {
    const project = fixtureProject();
    const config = useConfigStore.getState().config;
    const preflight = await runStage5VideoPreflight({
        project,
        currentEpisode: project.episodes[0],
        config,
        scope: "shot",
        currentShotId: fixtureShotIds[0],
        selectedShotIds: [fixtureShotIds[0]],
        accounts: [fixtureAccount()],
        resolveMedia: async () => "blob:stage53",
    });
    assert.equal(preflight.ready, true, preflight.blockers.join("；"));
    const byKey = new Map(preflight.checks.map((item) => [item.key, item]));
    for (const key of ["handoff", "handoff_version", "continuity", "review", "params", "references"]) {
        assert.equal(byKey.get(key)?.status, "pass", `${key} 必须通过：${byKey.get(key)?.message}`);
    }
    assert.equal(byKey.get("quota")?.status, "warn", "额度未知只能显示 warn，不能当成充足");
});

test("2.【集成测试·Mock】过期 handoff 无法提交，也不会创建本地或远端任务", async () => {
    const project = fixtureProject();
    project.episodes[0].production!.storyboard!.storyboardVersion = 6;
    resetFixtureStore(project);
    const { api, counters: counts } = apiWith();
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage53-expired" });
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /正式交接已过期|交接门禁|当前正式分镜版本不一致/);
    assert.equal(counts.create, 0);
    assert.equal(counts.fetch, 0);
    assert.equal(useStudioTasks.getState().tasks.length, 0);
});

test("3.【单元测试】切换视频模型后各自参数独立恢复，key 固定为 capability::channelId::modelId", () => {
    const project = fixtureProject();
    const mini = { channelId: "builtin-doubao", modelId: "Seedance 2.0 Mini" };
    const pro = { channelId: "builtin-doubao", modelId: "Seedance 2.5" };
    assert.equal(dramaModelKey("video", mini), "video::builtin-doubao::Seedance 2.0 Mini");
    let profiles = withProjectModelParam(project.modelProfiles, "video", "duration", 7);
    profiles = { ...profiles, selected: { ...profiles.selected, video: pro } };
    profiles = withProjectModelParam(profiles, "video", "duration", 12);
    assert.equal(dramaModelParams(profiles, "video", mini).duration, 7);
    assert.equal(dramaModelParams(profiles, "video", pro).duration, 12);
    profiles = { ...profiles, selected: { ...profiles.selected, video: mini } };
    assert.deepEqual(dramaModelParams(profiles, "video", mini), { duration: 7 });
    assert.deepEqual(dramaModelParams(profiles, "video", pro), { duration: 12 });
});

test("4.【Mock 测试】项目未绑定账号时 fail-closed：不读账号池、不刷能力、不创建任务", async () => {
    const project = fixtureProject();
    project.settings.videoAccountId = "";
    const episode = project.episodes[0];
    // 账号是交接冻结字段：解绑后必须重新交接，才能验证“交接合法但没有项目账号”这一条。
    const rebuilt = buildStoryboardHandoff({ project, episode, now: "2026-11-29T00:00:00.000Z" });
    assert.ok(rebuilt);
    episode.production!.storyboardHandoff = rebuilt;
    const gate = buildStoryboardHandoffGate({ project, episode, now: "2026-11-29T00:00:00.000Z" });
    assert.equal(gate.status, "ready", gate.reasons.join("；"));
    resetFixtureStore(project);
    let accountCalls = 0;
    const counts = counters();
    const guarded = createStage5VideoTestApi({
        formalGenerationEnabled: true,
        listAccounts: async () => {
            accountCalls += 1;
            return [fixtureAccount({ id: "global-account", name: "全局账号" })];
        },
        fetchVideoCaps: async () => {
            counts.fetch += 1;
            return fixtureCaps();
        },
        createTask: async () => {
            counts.create += 1;
            return { id: "must-not-create", provider: "doubao", model: fixtureModel };
        },
        resolveReferences: async () => [referenceImage],
        waitTask: async () => ({ blob: new Blob(["x"], { type: "video/mp4" }) }),
        storeVideo: async () => ({ storageKey: "video:never", url: "blob:x", bytes: 1, mimeType: "video/mp4" }),
    });
    const result = await guarded.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true });
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /项目还没有绑定/);
    assert.equal(accountCalls, 0);
    assert.equal(counts.fetch, 0);
    assert.equal(counts.create, 0);
});

test("5.【单元测试】项目配置不会继承全局豆包账号，全局 AiConfig 保持只读", () => {
    const project = fixtureProject();
    const globalConfig = { ...useConfigStore.getState().config, doubaoAccountId: "global-account" } as AiConfig;
    const effective = effectiveProjectConfig(project, "video", globalConfig);
    assert.equal(effective.doubaoAccountId, "", "内置模型的项目副本必须清空全局账号");
    assert.equal(globalConfig.doubaoAccountId, "global-account", "不得改写全局 AiConfig");
    assert.equal(effective.videoModel, fixtureModel);
    assert.equal(projectModelSelection(project, "video")?.modelId, "Seedance 2.0 Mini");
});

test("6.【单元测试】其他模型保存的参数不会透传给当前模型；未声明开关不进入请求参数", () => {
    const project = fixtureProject();
    const otherKey = dramaModelKey("video", { channelId: "openai", modelId: "video-x" });
    project.modelProfiles.paramsByKey[otherKey] = { generate_audio: true, watermark: true };
    const fields = stage5VideoParamFields(fixtureModel);
    assert.deepEqual(fields.map((field) => field.key), ["ratio", "duration"], "内置 Seedance 2.0 Mini 只声明比例与时长");
    const values = stage5VideoEffectiveParamValues({
        project,
        option: fixtureModel,
        fields,
        shot: project.episodes[0].shots[0],
        handoff: project.episodes[0].production!.storyboardHandoff!,
    });
    assert.equal("generate_audio" in values, false);
    assert.equal("watermark" in values, false);
    assert.deepEqual(stage5VideoRequestOptions(fields, values), {}, "未声明的开关不得进入请求");
});

test("7.【单元测试】分辨率未知时不擅自传分辨率；显式分辨率无法确认则阻断", () => {
    const fields = stage5VideoParamFields(fixtureModel);
    assert.equal(fields.some((field) => /resolution|quality|清晰|分辨率/i.test(field.key)), false);
    const snapshot = fixtureCaps();
    assert.equal(snapshot.caps.resolution?.supported, false);
    const auto = checkStage5VideoCaps({
        snapshot,
        requireLive: true,
        targets: [{ model: fixtureModel, ratio: "自动", seconds: 10, quality: "自动" }],
    });
    assert.equal(auto.ok, true, auto.message);
    const explicit = checkStage5VideoCaps({
        snapshot,
        requireLive: true,
        targets: [{ model: fixtureModel, ratio: "自动", seconds: 10, quality: "1080p" }],
    });
    assert.equal(explicit.ok, false);
    assert.match(explicit.message, /分辨率/);
});

test("8.【Mock 测试】远端提交前失败标记 failed_before_remote，不产生虚假远端任务", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api, counters: counts } = apiWith({
        createTask: async () => {
            // Stage 5.3.1 R2：只有显式标注“请求未发出”的错误才能判 failed_before_remote；
            // 不再根据错误文案里的 “400” 之类字样猜测。
            throw new VideoSubmitError("本地校验失败：模型不支持该请求", { phase: "before_request" });
        },
    });
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage53-before-remote" });
    assert.equal(result.ok, false);
    const task = useStudioTasks.getState().tasks[0];
    assert.equal(task.status, "failed_before_remote");
    assert.equal(task.submitState, "not_submitted");
    assert.equal(task.remote, undefined);
    assert.equal(shotOf().videoRemote, undefined);
    assert.equal(shotOf().videoRef, undefined);
    assert.equal(counts.create, 1);
});

test("9.【Mock 测试】网络不确定状态进入 unknown，不能伪装成本地或远端失败", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api } = apiWith({
        createTask: async () => {
            throw new TypeError("fetch failed");
        },
    });
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage53-unknown" });
    assert.equal(result.ok, false);
    const task = useStudioTasks.getState().tasks[0];
    assert.equal(task.status, "unknown");
    assert.equal(task.submitState, "unknown");
    assert.equal(task.remote, undefined, "没有拿到远端 ID 就不能伪造远端任务");
    assert.match(task.error ?? "", /无法确认|不确定/);
});

test("10.【Mock 测试】unknown 任务不会自动重试：同签名再次提交被阻断，重新生成需显式确认", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api, counters: counts } = apiWith({
        createTask: async () => {
            throw new TypeError("fetch failed");
        },
    });
    const first = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage53-retry" });
    assert.equal(first.ok, false);
    assert.equal(counts.create, 1);
    const second = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage53-retry" });
    assert.equal(second.ok, false);
    assert.equal(second.blocked, true);
    assert.match(second.error ?? "", /不会重复提交/);
    assert.equal(counts.create, 1, "同签名的 unknown 任务不得再次创建");
    const task = useStudioTasks.getState().tasks[0];
    const regenerate = await api.regenerateStudioTask(task);
    assert.equal(regenerate.ok, false);
    assert.equal(regenerate.blocked, true);
    assert.match(regenerate.error ?? "", /必须先核对远端/);
});

test("11.【单元测试】已有远端 ID 的 unknown 任务可以核对与续查，查询不创建新任务", () => {
    const remoteTask = {
        kind: "video",
        status: "unknown",
        remote: { provider: "doubao", taskId: "remote-stage53", model: fixtureModel },
    } as StudioTask;
    assert.equal(canCheckRemoteTask(remoteTask), true);
    assert.equal(remoteCheckBlocker(remoteTask), "");
    const running = mapRemoteJobToOutcome({ id: "remote-stage53", status: "running", files: [] } as unknown as DoubaoJob);
    assert.equal(running.kind, "active");
    const patch = remoteCheckPatch(remoteTask, running, "2026-11-29T00:00:00.000Z");
    assert.equal(patch.status, "running");
    assert.equal(patch.submitState, "submitted");
    const noRemote = { kind: "video", status: "unknown" } as StudioTask;
    assert.match(remoteCheckBlocker(noRemote), /没有远端任务 ID/);

    const project = fixtureProject();
    resetFixtureStore(project);
    const shot = shotOf();
    shot.videoRemote = {
        taskId: "remote-stage53",
        provider: "doubao",
        model: fixtureModel,
        prompt: "p",
        createdAt: "2026-11-29T00:00:00.000Z",
        handoffId: handoffOf().handoffId,
        storyboardVersion: handoffOf().storyboardVersion,
    };
    const identity = resolveVideoResumeIdentity(project, project.episodes[0], shot);
    assert.equal(identity.ok, true);
    if (identity.ok) assert.equal(identity.mode, "current_handoff");
});

test("12.【单元测试】刷新页面后任务状态恢复：运行中转 unknown，纯排队转 interrupted，cancelling 保持", () => {
    const remoteRunning = { id: "t1", kind: "video", status: "running", remote: { provider: "doubao", taskId: "r1", model: fixtureModel } } as StudioTask;
    assert.equal(recoverInterruptedTask(remoteRunning).status, "unknown");
    const queued = { id: "t2", kind: "video", status: "queued" } as StudioTask;
    assert.equal(recoverInterruptedTask(queued).status, "interrupted");
    const cancelling = { id: "t3", kind: "video", status: "cancelling" } as StudioTask;
    assert.equal(recoverInterruptedTask(cancelling).status, "cancelling");
    const failed = { id: "t4", kind: "video", status: "failed", submitState: "submitting", error: "网络超时" } as StudioTask;
    assert.equal(recoverInterruptedTask(failed).status, "unknown");
});

test("13.【单元测试】远端取消未确认时不能标记为已取消", () => {
    const running: StudioTask = {
        id: "task-cancel-stage53",
        kind: "video",
        label: "Stage 5.3 取消语义测试",
        status: "running",
        retryCount: 0,
        logs: [],
        createdAt: "2026-11-29T00:00:00.000Z",
        updatedAt: "2026-11-29T00:00:00.000Z",
    };
    useStudioTasks.setState({ tasks: [running], hydrated: true });
    useStudioTasks.getState().cancel(running.id);
    const cancelling = useStudioTasks.getState().tasks[0];
    assert.equal(cancelling.status, "cancelling");
    assert.equal(cancelling.cancelRequest?.remoteConfirmed, false);
    useStudioTasks.getState().confirmCancelled(running.id, { method: "manual", note: "测试：人工核验" });
    const confirmed = useStudioTasks.getState().tasks[0];
    assert.equal(confirmed.status, "cancelled");
    assert.equal(confirmed.cancelRequest?.remoteConfirmed, true);
});

test("14.【单元测试】旧 handoff / 旧分镜版本的结果不能覆盖当前正式版", () => {
    const stale = remoteResultImportDecision({
        sourceHandoffId: "sbh-old",
        sourceStoryboardVersion: 4,
        liveHandoffId: "sbh-new",
        liveStoryboardVersion: 5,
        shotHasVideo: false,
    });
    assert.equal(stale.makeOfficial, false);
    assert.match(stale.note, /只保留为候选/);
    const sameVersionDifferentHandoff = remoteResultImportDecision({
        sourceHandoffId: "sbh-old",
        sourceStoryboardVersion: 5,
        liveHandoffId: "sbh-new",
        liveStoryboardVersion: 5,
        shotHasVideo: false,
    });
    assert.equal(sameVersionDifferentHandoff.makeOfficial, false);
    const currentWithVideo = remoteResultImportDecision({
        sourceHandoffId: "sbh-new",
        sourceStoryboardVersion: 5,
        liveHandoffId: "sbh-new",
        liveStoryboardVersion: 5,
        shotHasVideo: true,
    });
    assert.equal(currentWithVideo.makeOfficial, false);
});

test("15.【Mock 测试】无法落盘 / 0 字节的视频结果不能写入镜头正式版", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { api } = apiWith({
        storeVideo: async () => ({ storageKey: "", url: "https://bridge.invalid/api/jobs/x/files/0", bytes: 0, mimeType: "video/mp4" }),
    });
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage53-invalid-video" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /未能写入本地存储|0 字节/);
    const shot = shotOf();
    assert.equal(shot.videoRef, undefined, "无效视频不能成为正式视频");
    assert.equal((shot.videoVersions ?? []).length, 0, "无效视频不能留下版本记录");
    assert.equal(shot.videoRemote?.taskId, "mock-remote-1", "远端 ID 仍需保留，便于核对原任务");
    assert.equal(useStudioTasks.getState().tasks[0].status, "failed");
});

test("16.【Mock 测试】合法视频结果能够导入、绑定 handoff 并持久化", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const handoff = handoffOf();
    const { api, counters: counts } = apiWith();
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage53-success" });
    assert.equal(result.ok, true, result.error);
    assert.equal(counts.create, 1);
    const shot = shotOf();
    assert.equal(shot.videoRef, "video:mock-1");
    assert.equal(shot.videoVersions?.[0]?.storageKey, "video:mock-1");
    assert.equal(shot.videoVersions?.[0]?.handoffId, handoff.handoffId);
    assert.equal(shot.videoVersions?.[0]?.storyboardVersion, handoff.storyboardVersion);
    assert.equal(shot.videoRemote, undefined, "成功后应清理已消费的远端凭据");
    const task = useStudioTasks.getState().tasks[0];
    assert.equal(task.status, "succeeded");
    assert.equal(task.submitState, "submitted");
    assert.equal(task.remote?.taskId, "mock-remote-1");
    assert.equal(task.params?.handoffId, handoff.handoffId);
    assert.equal(task.params?.storyboardVersion, String(handoff.storyboardVersion));
});

test("17.【单元测试 + Mock 集成】重复导入不会破坏原有视频；已成功的同签名任务不会再次提交", async () => {
    const versions = [{ id: "ver-1", storageKey: "video:a", source: "studio" as const, generationId: "task-a", createdAt: "2026-11-29T00:00:00.000Z" }];
    assert.equal(stage5VideoImportedVersion({ videoVersions: versions }, "task-a")?.storageKey, "video:a");
    assert.equal(stage5VideoImportedVersion({ videoVersions: versions }, "task-b"), undefined);
    assert.ok(stage5VideoSettledTask([
        { id: "t1", projectId: fixtureProjectId, kind: "video", shotId: fixtureShotIds[0], status: "succeeded", params: { idempotencyKey: "sig-1" } },
    ], { projectId: fixtureProjectId, shotId: fixtureShotIds[0], idempotencyKey: "sig-1" }));

    const project = fixtureProject();
    resetFixtureStore(project);
    const { api, counters: counts } = apiWith();
    const first = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage53-dup-1" });
    assert.equal(first.ok, true, first.error);
    const second = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage53-dup-2" });
    assert.equal(second.ok, true, second.error);
    assert.equal(counts.create, 2);
    const shot = shotOf();
    assert.equal(shot.videoRef, "video:mock-1", "新结果只能是候选，不能覆盖已有正式视频");
    assert.equal(shot.videoVersions?.length, 2);
    assert.equal(shot.videoVersions?.[0]?.storageKey, "video:mock-2");

    const again = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage53-dup-2" });
    assert.equal(again.ok, false);
    assert.match(again.error ?? "", /已经提交成功|不会重复提交/);
    assert.equal(counts.create, 2, "同签名已成功的镜头不得再次付费提交");
});

test("18.【Mock 测试】批量与单镜头遵循相同安全规则：stale 能力快照都在创建前阻断", async () => {
    const project = fixtureProject();
    const config = useConfigStore.getState().config;
    const plan = fixturePlan(project, config, { scope: "shot", shotIds: [fixtureShotIds[0]], preflight: readyPreflight(1) });
    assert.equal(plan.ready, true, plan.blockers.join("；"));
    resetFixtureStore(project);
    const { api, counters: counts } = apiWith({
        caps: async () => fixtureStaleCaps(),
        runPreflight: async () => readyPreflight(1),
    });
    const single = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage53-rules-single" });
    assert.equal(single.ok, false);
    assert.match(single.error ?? "", /能力刷新未通过|快照已过期/);
    const batch = await api.runStage5VideoBatch(batchInput(plan, config, { scope: "shot", selectedShotIds: [fixtureShotIds[0]] }));
    assert.equal(batch.ok, false);
    assert.equal(batch.blocked, true);
    assert.match(batch.error ?? "", /能力刷新未通过|快照已过期/);
    assert.equal(counts.create, 0);
    assert.equal(useStudioTasks.getState().tasks.length, 0);
});

test("19.【集成测试·Mock】整集 / 全剧按镜头逐个提交，不做任何视频拼接", async () => {
    const project = fixtureProject(3);
    const config = useConfigStore.getState().config;
    const episodeTargets = stage5ScopeTargets({ project, currentEpisode: project.episodes[0], scope: "episode" });
    const seriesTargets = stage5ScopeTargets({ project, currentEpisode: project.episodes[0], scope: "series" });
    assert.equal(episodeTargets.length, 3);
    assert.equal(seriesTargets.length, 3);
    assert.equal(episodeTargets.every((target) => Boolean(target.shot.id)), true);
    const plan = fixturePlan(project, config, { scope: "episode", shotIds: [...fixtureShotIds], preflight: readyPreflight(3) });
    assert.equal(plan.ready, true, plan.blockers.join("；"));
    resetFixtureStore(project);
    const { api, counters: counts } = apiWith({ runPreflight: async () => readyPreflight(3) });
    const result = await api.runStage5VideoBatch(batchInput(plan, config, { scope: "episode", selectedShotIds: [...fixtureShotIds] }));
    assert.equal(result.ok, true, result.error);
    assert.equal(counts.create, 3, "每个镜头独立提交一次，不存在整集合并请求");
    const tasks = useStudioTasks.getState().tasks;
    assert.equal(tasks.length, 3);
    assert.equal(new Set(tasks.map((task) => task.shotId)).size, 3);
    assert.equal(new Set(tasks.map((task) => task.outputKey)).size, 3, "每个镜头独立保存结果，不产生拼接产物");
});

test("20.【单元测试】测试注入能力不能绕过生产模块边界，正式开关仍为 false", async () => {
    assert.equal(STAGE5_FORMAL_GENERATION_ENABLED, false);
    useStudioTasks.setState({ tasks: [], hydrated: true });
    await assert.rejects(
        () => runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, runtime: { formalGenerationEnabled: true } } as never),
        /不接受测试注入参数/,
    );
    await assert.rejects(
        () => runStage5VideoBatch({ runtime: {} } as never),
        /不接受测试注入参数/,
    );
    const project = fixtureProject();
    const config = useConfigStore.getState().config;
    const plan = fixturePlan(project, config, { scope: "shot", shotIds: [fixtureShotIds[0]] });
    const blocked = await runStage5VideoBatch(batchInput(plan, config, { scope: "shot", selectedShotIds: [fixtureShotIds[0]] }));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, true);
    assert.match(blocked.error ?? "", /正式视频生产开关/);
    assert.equal(useStudioTasks.getState().tasks.length, 0);
});
