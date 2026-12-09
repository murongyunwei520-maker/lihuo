// Stage 5.2.4 P1/P2：正式入口隔离、批量逐镜刷新、账号解析测试。
// 全部使用本地 fixture / Mock；不创建真实任务、不访问真实 Bridge 或云端。
import "../../../scripts/stage2b-local-storage-stub";
import { test } from "node:test";
import assert from "node:assert/strict";

import {
    runShotVideo,
    runStage5VideoBatch,
    regenerateStudioTask,
    type Stage5VideoBatchInput,
} from "./actions";
import { createStage5VideoTestApi } from "./stage5-video-test-support";
import { STAGE5_FORMAL_GENERATION_ENABLED, type Stage5Preflight } from "./stage5-workbench";
import { buildStoryboardHandoff, buildStoryboardHandoffGate } from "./stage4f-handoff";
import {
    fixtureAccount,
    fixtureAccountId,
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
import { useStudioTasks } from "@/stores/use-studio-tasks";
import type { StudioTask } from "@/types/studio";
import type { DoubaoAccount, DoubaoVideoCapsSnapshot } from "@/services/api/doubao-bridge";
import { resolveDoubaoAccountSelection } from "@/services/api/doubao-bridge-adapter";
import { createVideoGenerationTask } from "@/services/api/video";
import { createVideoGenerationTaskTestApi } from "@/services/api/video-test-support";

const referenceImage = { id: "ref-0", name: "ref-0.png", type: "image/png", dataUrl: "data:image/png;base64,AA==" };
const batchShotIds = fixtureShotIds;

function scriptedRuntime(sequence: Array<DoubaoVideoCapsSnapshot | Error>, counters = { fetch: 0, create: 0, references: 0, wait: 0, store: 0 }) {
    return {
        counters,
        runtime: {
            formalGenerationEnabled: true,
            fetchVideoCaps: async () => {
                counters.fetch += 1;
                const item = sequence[counters.fetch - 1];
                if (!item) throw new Error(`Stage 5.2.4 测试能力刷新次数超出预期：${counters.fetch}`);
                if (item instanceof Error) throw item;
                return item;
            },
            listAccounts: async () => [fixtureAccount()],
            resolveReferences: async () => {
                counters.references += 1;
                return [referenceImage];
            },
            createTask: async () => {
                counters.create += 1;
                return { id: `mock-remote-${counters.create}`, provider: "doubao" as const, model: "builtin-doubao::Seedance 2.0 Mini" };
            },
            waitTask: async () => {
                counters.wait += 1;
                return { blob: new Blob(["mock"], { type: "video/mp4" }) };
            },
            storeVideo: async () => {
                counters.store += 1;
                return { storageKey: `video:mock-stage524-${counters.store}`, url: "blob:mock", bytes: 4, mimeType: "video/mp4" };
            },
        },
    };
}

function batchInput(plan: Stage5VideoProductionPlan, config: AiConfig, overrides: Partial<Stage5VideoBatchInput> = {}): Stage5VideoBatchInput {
    return {
        projectId: fixtureProjectId,
        currentEpisodeId: fixtureEpisodeId,
        config,
        scope: "selected",
        selectedShotIds: batchShotIds,
        currentShotId: batchShotIds[0],
        confirmed: true,
        confirmationSignature: plan.signature,
        plan,
        ...overrides,
    };
}

function multiShotPlan(project: ReturnType<typeof fixtureProject>, config: AiConfig) {
    const preflight = readyPreflight(3);
    const plan = fixturePlan(project, config, { scope: "selected", shotIds: batchShotIds, preflight });
    assert.equal(plan.ready, true, plan.blockers.join("；"));
    assert.equal(plan.targets.length, 3);
    return { plan, preflight };
}

function failedVideoTask(): StudioTask {
    return {
        id: "task-stage524-old",
        kind: "video",
        status: "failed",
        projectId: fixtureProjectId,
        episodeId: fixtureEpisodeId,
        shotId: fixtureShotIds[0],
        label: "旧视频任务",
        createdAt: "2026-11-28T11:00:00.000Z",
    } as StudioTask;
}

test("A. 正式 runShotVideo 运行时拒绝 runtime / capsSnapshot / 正式开关覆盖", async () => {
    if (false) {
        // @ts-expect-error 正式入口不接受 runtime
        void runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, runtime: {} });
        // @ts-expect-error 正式入口不接受 capsSnapshot
        void runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, capsSnapshot: {} });
        // @ts-expect-error 正式入口不接受 formalGenerationEnabled
        void runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, formalGenerationEnabled: true });
    }
    for (const injected of [
        { runtime: { formalGenerationEnabled: true } },
        { capsSnapshot: fixtureCaps() },
        { formalGenerationEnabled: true },
    ]) {
        await assert.rejects(
            () => runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, ...injected } as never),
            /不接受测试注入参数/,
        );
    }
});

test("B. 正式 runStage5VideoBatch 运行时拒绝 runtime / runShotVideo / capsSnapshot", async () => {
    const project = fixtureProject();
    const config = useConfigStore.getState().config;
    const plan = fixturePlan(project, config, { scope: "shot", shotIds: [fixtureShotIds[0]] });
    if (false) {
        // @ts-expect-error 正式批量入口不接受 runtime
        void runStage5VideoBatch({ ...batchInput(plan, config), runtime: {} });
        // @ts-expect-error 正式批量入口不接受 runShotVideo
        void runStage5VideoBatch({ ...batchInput(plan, config), runShotVideo: async () => ({ ok: true }) });
    }
    for (const injected of [{ runtime: {} }, { runShotVideo: async () => ({ ok: true }) }, { capsSnapshot: fixtureCaps() }]) {
        await assert.rejects(
            () => runStage5VideoBatch({ ...batchInput(plan, config), ...injected } as never),
            /不接受测试注入参数/,
        );
    }
});

test("C. 正式 regenerateStudioTask 运行时拒绝 runtime / 任务创建器替换", async () => {
    if (false) {
        // @ts-expect-error 正式重新生成入口不接受 runtime
        void regenerateStudioTask(failedVideoTask(), { runtime: {} });
    }
    for (const injected of [{ runtime: {} }, { createTask: async () => ({ id: "must-not-create" }) }, { formalGenerationEnabled: true }]) {
        await assert.rejects(
            () => regenerateStudioTask(failedVideoTask(), injected as never),
            /不接受测试注入参数/,
        );
    }
});

test("D. 正式 createVideoGenerationTask 运行时拒绝 routeHooks", async () => {
    const base = useConfigStore.getState().config;
    if (false) {
        // @ts-expect-error 正式视频入口不接受 routeHooks
        void createVideoGenerationTask(base, "p", [], { routeHooks: {} });
    }
    await assert.rejects(
        () => createVideoGenerationTask(base, "p", [], { routeHooks: { bridge: async () => ({ id: "mock" }) } } as never),
        /不接受 routeHooks/,
    );
});

test("E. 内部测试入口仍能使用 Mock 完成正常单镜生成", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { runtime, counters } = scriptedRuntime([fixtureCaps()]);
    const api = createStage5VideoTestApi(runtime);
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage524-live" });
    assert.equal(result.ok, true, result.error);
    assert.equal(counters.fetch, 1);
    assert.equal(counters.references, 1);
    assert.equal(counters.create, 1);
    assert.equal(counters.wait, 1);
    assert.equal(useStudioTasks.getState().tasks.length, 1);
    assert.equal(useStudioTasks.getState().tasks[0].remote?.taskId, "mock-remote-1");
});

test("F. 正式开关为 false 时 runShotVideo / batch / regenerate 全部阻断", async () => {
    assert.equal(STAGE5_FORMAL_GENERATION_ENABLED, false);
    const project = fixtureProject();
    const config = useConfigStore.getState().config;
    const plan = fixturePlan(project, config, { scope: "shot", shotIds: [fixtureShotIds[0]] });
    resetFixtureStore(project);
    const shot = await runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true });
    assert.equal(shot.ok, false);
    assert.equal(shot.blocked, true);
    assert.match(shot.error ?? "", /正式生成开关/);
    const batch = await runStage5VideoBatch(batchInput(plan, config));
    assert.equal(batch.ok, false);
    assert.equal(batch.blocked, true);
    assert.match(batch.error ?? "", /正式视频生产开关/);
    const regenerate = await regenerateStudioTask(failedVideoTask());
    assert.equal(regenerate.ok, false);
    assert.equal(regenerate.blocked, true);
    assert.match(regenerate.error ?? "", /正式生成开关/);
    assert.equal(useStudioTasks.getState().tasks.length, 0);
});

test("G. 三镜批量：第一镜 live 成功，第二镜 stale 阻断，第三镜不执行", async () => {
    const project = fixtureProject(3);
    const config = useConfigStore.getState().config;
    const { plan } = multiShotPlan(project, config);
    resetFixtureStore(project);
    const { runtime, counters } = scriptedRuntime([fixtureCaps(), fixtureCaps(), fixtureStaleCaps()]);
    const api = createStage5VideoTestApi({ ...runtime, runPreflight: async () => readyPreflight(3) });
    const result = await api.runStage5VideoBatch(batchInput(plan, config));
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /镜 02：.*能力刷新未通过|镜 02：.*快照已过期/);
    assert.equal(counters.fetch, 3, "批量开始一次、第一镜一次、第二镜一次，第三镜不再刷新");
    assert.equal(counters.create, 1, "只有第一镜创建本地/远端任务");
    assert.equal(result.taskIds?.length, 1);
    assert.equal(useStudioTasks.getState().tasks.length, 1);
});

test("H. 三镜批量：第二镜刷新异常，立即阻断并停止第三镜", async () => {
    const project = fixtureProject(3);
    const config = useConfigStore.getState().config;
    const { plan } = multiShotPlan(project, config);
    resetFixtureStore(project);
    const { runtime, counters } = scriptedRuntime([fixtureCaps(), fixtureCaps(), new Error("能力刷新超时")]);
    const api = createStage5VideoTestApi({ ...runtime, runPreflight: async () => readyPreflight(3) });
    const result = await api.runStage5VideoBatch(batchInput(plan, config));
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /镜 02：.*能力刷新未通过/);
    assert.equal(counters.fetch, 3);
    assert.equal(counters.create, 1);
    assert.equal(result.taskIds?.length, 1);
    assert.equal(useStudioTasks.getState().tasks.length, 1);
});

test("I. 三镜批量：第二镜模型不匹配，立即阻断并停止第三镜", async () => {
    const project = fixtureProject(3);
    const config = useConfigStore.getState().config;
    const { plan } = multiShotPlan(project, config);
    resetFixtureStore(project);
    const mismatch = fixtureCaps({ model: { current: "Seedance 3.0 Pro", options: ["Seedance 3.0 Pro"] } });
    const { runtime, counters } = scriptedRuntime([fixtureCaps(), fixtureCaps(), mismatch]);
    const api = createStage5VideoTestApi({ ...runtime, runPreflight: async () => readyPreflight(3) });
    const result = await api.runStage5VideoBatch(batchInput(plan, config));
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /镜 02：.*模型|镜 02：.*不支持/);
    assert.equal(counters.fetch, 3);
    assert.equal(counters.create, 1);
    assert.equal(result.taskIds?.length, 1);
    assert.equal(useStudioTasks.getState().tasks.length, 1);
});

test("J. 三镜批量每镜提交前独立刷新，全部 live 时三次创建成功", async () => {
    const project = fixtureProject(3);
    const config = useConfigStore.getState().config;
    const { plan } = multiShotPlan(project, config);
    resetFixtureStore(project);
    const { runtime, counters } = scriptedRuntime([fixtureCaps(), fixtureCaps(), fixtureCaps(), fixtureCaps()]);
    const api = createStage5VideoTestApi({ ...runtime, runPreflight: async () => readyPreflight(3) });
    const result = await api.runStage5VideoBatch(batchInput(plan, config));
    assert.equal(result.ok, true, result.error);
    assert.equal(counters.fetch, 4, "批量开始一次 + 每镜各一次");
    assert.equal(counters.create, 3);
    assert.equal(result.taskIds?.length, 3);
    assert.equal(useStudioTasks.getState().tasks.length, 3);
});

test("K. 单镜头入口每次调用都重新刷新；第二次 stale 不得复用第一次 live", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { runtime, counters } = scriptedRuntime([fixtureCaps(), fixtureStaleCaps()]);
    const api = createStage5VideoTestApi(runtime);
    const first = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage524-single-1" });
    assert.equal(first.ok, true, first.error);
    const second = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, idempotencyKey: "stage524-single-2" });
    assert.equal(second.ok, false);
    assert.equal(second.blocked, true);
    assert.match(second.error ?? "", /能力刷新未通过|快照已过期/);
    assert.equal(counters.fetch, 2);
    assert.equal(counters.create, 1);
    assert.equal(useStudioTasks.getState().tasks.length, 1);
});

test("L. 任务中心重新生成每次实时刷新；第二次 stale 在创建前阻断", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { runtime, counters } = scriptedRuntime([fixtureCaps(), fixtureStaleCaps()]);
    const api = createStage5VideoTestApi(runtime);
    const first = await api.regenerateStudioTask(failedVideoTask());
    assert.equal(first.ok, true, first.error);
    const second = await api.regenerateStudioTask(failedVideoTask());
    assert.equal(second.ok, false);
    assert.equal(second.blocked, true);
    assert.match(second.error ?? "", /能力刷新未通过|快照已过期/);
    assert.equal(counters.fetch, 2);
    assert.equal(counters.create, 1);
    assert.equal(useStudioTasks.getState().tasks.length, 1);
});

test("M. 外部伪造 capsSnapshot 不能绕过单镜实时刷新", async () => {
    const project = fixtureProject();
    resetFixtureStore(project);
    const { runtime, counters } = scriptedRuntime([fixtureStaleCaps()]);
    const api = createStage5VideoTestApi(runtime);
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true, capsSnapshot: fixtureCaps() } as never);
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /能力刷新未通过|快照已过期/);
    assert.equal(counters.fetch, 1, "即使传入伪造 live 快照，仍必须刷新");
    assert.equal(counters.create, 0);
});

test("N. 账号解析：豆包 / Dola 指定账号、错误站点、缺失、当前账号与项目指定不一致、号池隔离、不自动换号", () => {
    const doubaoA = fixtureAccount({ id: "acc-doubao-stage524", name: "豆包A", provider: "doubao", providerName: "豆包" });
    const doubaoB = fixtureAccount({ id: "acc-doubao-stage524-b", name: "豆包B", provider: "doubao", providerName: "豆包" });
    const dolaA = fixtureAccount({ id: "acc-dola-stage524", name: "DolaA", provider: "dola", providerName: "Dola" });
    const dolaB = fixtureAccount({ id: "acc-dola-stage524-b", name: "DolaB", provider: "dola", providerName: "Dola", state: { loggedIn: false, quotaBlocks: [] } as never });
    const accounts = [doubaoA, dolaA, dolaB];

    assert.equal(resolveDoubaoAccountSelection({ preferredAccountId: doubaoA.id, provider: "doubao", accounts }), doubaoA.id);
    assert.equal(resolveDoubaoAccountSelection({ preferredAccountId: dolaA.id, provider: "dola", accounts }), dolaA.id);
    assert.throws(() => resolveDoubaoAccountSelection({ preferredAccountId: "acc-missing", provider: "doubao", accounts }), /账号不存在/);
    assert.throws(() => resolveDoubaoAccountSelection({ preferredAccountId: dolaA.id, provider: "doubao", accounts }), /不能用于豆包模型.*不会自动换号/);
    assert.equal(resolveDoubaoAccountSelection({ preferredAccountId: doubaoA.id, configuredAccountId: dolaB.id, currentAccountId: dolaA.id, provider: "doubao", accounts }), doubaoA.id);
    assert.throws(() => resolveDoubaoAccountSelection({ provider: "doubao", accounts: [doubaoA, doubaoB] }), /请先选择豆包账号/);
    assert.equal(resolveDoubaoAccountSelection({ provider: "dola", accounts }), dolaA.id);
    assert.equal(resolveDoubaoAccountSelection({ provider: "doubao", accounts }), doubaoA.id);
    assert.throws(() => resolveDoubaoAccountSelection({ preferredAccountId: "acc-missing", provider: "dola", accounts }), /账号不存在/);
    assert.equal(resolveDoubaoAccountSelection({ provider: "dola", accounts }), dolaA.id, "错误账号不得自动切到另一个可用账号");
});

test("O. 项目没有绑定账号时正式入口在读取账号池 / 能力 / 创建任务前阻断", async () => {
    const project = fixtureProject();
    project.settings.videoAccountId = "";
    const episode = project.episodes[0];
    const rebuilt = buildStoryboardHandoff({ project, episode, now: "2026-11-28T12:00:00.000Z" });
    assert.ok(rebuilt, "无账号夹具仍需保持正式交接");
    episode.production!.storyboardHandoff = rebuilt;
    const gate = buildStoryboardHandoffGate({ project, episode, now: "2026-11-28T12:00:00.000Z" });
    assert.equal(gate.status, "ready", gate.reasons.join("；"));
    resetFixtureStore(project);
    let accountCalls = 0;
    let capsCalls = 0;
    let createCalls = 0;
    const api = createStage5VideoTestApi({
        formalGenerationEnabled: true,
        listAccounts: async () => {
            accountCalls += 1;
            return [fixtureAccount({ id: "global-account", name: "全局账号" })];
        },
        fetchVideoCaps: async () => {
            capsCalls += 1;
            return fixtureCaps();
        },
        createTask: async () => {
            createCalls += 1;
            return { id: "must-not-create", provider: "doubao" as const, model: "builtin-doubao::Seedance 2.0 Mini" };
        },
    });
    const result = await api.runShotVideo(fixtureProjectId, fixtureEpisodeId, fixtureShotIds[0], { confirmed: true });
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /项目还没有绑定/);
    assert.equal(accountCalls, 0);
    assert.equal(capsCalls, 0);
    assert.equal(createCalls, 0);
});
