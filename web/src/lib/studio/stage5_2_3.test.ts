// Stage 5.2.3 入口级回归：stale video-caps 阻断、单镜头绕过修复、路由矩阵与 probe 路径守卫。
// 全部使用本地 fixture / Mock，不创建真实视频任务，不访问真实 Bridge 或云端。
import "../../../scripts/stage2b-local-storage-stub";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createStudioProject } from "./factory";
import { createStoryboardSnapshot } from "./storyboard-snapshots";
import { normalizeEpisodeProduction } from "./production-workspace";
import { analyzeStoryboardReview, createEmptyStoryboardReview, planStoryboardReviewStatus } from "./review-engine";
import { createStoryboardPreviewRecord, planStoryboardPreviewGeneration } from "./storyboard-preview";
import { buildStoryboardFinalStatus, buildStoryboardHandoff, buildStoryboardHandoffGate } from "./stage4f-handoff";
import { runShotVideo } from "./actions";
import { createStage5VideoTestApi } from "./stage5-video-test-support";
import { buildStage5VideoProductionPlan, type Stage5VideoProductionPlan } from "./stage5-production";
import { STAGE5_FORMAL_GENERATION_ENABLED, type Stage5Preflight } from "./stage5-workbench";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { useStudioStore } from "@/stores/use-studio-store";
import { useStudioTasks } from "@/stores/use-studio-tasks";
import type { StudioAsset, StudioProject, StudioShot, StudioTask } from "@/types/studio";
import type { StudioEpisodeProduction } from "@/types/studio-production";
import type {
    StudioContinuityRun,
    StudioProductionShot,
    StudioScriptDocument,
    StudioStoryboardDocument,
    StudioStoryboardPreviewRecord,
    StudioStoryboardReview,
    StudioStoryboardVersion,
} from "@/types/studio-production";
import { createVideoGenerationTask, resolveVideoGenerationRoute } from "@/services/api/video";
import { createVideoGenerationTaskTestApi } from "@/services/api/video-test-support";
import type { DoubaoAccount, DoubaoVideoCapsSnapshot } from "@/services/api/doubao-bridge";
import { resolveVideoCapsProbe } from "../../../../doubao-bridge/video-caps-probe-path.mjs";

const now = "2026-11-28T12:00:00.000Z";
const projectId = "proj-stage523";
const episodeId = "ep-stage523";
const shotId = "shot-stage523-01";
const accountId = "account-doubao-01";

function caps(overrides: Record<string, unknown> = {}): DoubaoVideoCapsSnapshot {
    return {
        caps: {
            capability: "视频生成",
            model: { current: "Seedance 2.0 Mini", options: ["Seedance 2.5", "Seedance 2.0 Mini"] },
            ratio: { current: "自动", options: ["自动", "16:9", "9:16"] },
            duration: { current: 10, min: 4, max: 15 },
            resolution: { current: null, options: [], supported: false },
            readAt: now,
            ...overrides,
        } as never,
        cached: false,
        stale: false,
        source: "live",
        fetchedAt: now,
    };
}

function staleCaps(): DoubaoVideoCapsSnapshot {
    return { ...caps(), cached: true, stale: true, source: "stale-cache", error: "账号正在执行任务" };
}

function account(overrides: Partial<DoubaoAccount> = {}): DoubaoAccount {
    return {
        id: accountId,
        name: "豆包测试账号",
        provider: "doubao",
        providerName: "豆包",
        state: { loggedIn: true, quotaBlocks: [] },
        ...overrides,
    } as DoubaoAccount;
}

function productionShot(): StudioProductionShot {
    return {
        shotId,
        episodeId,
        sceneId: "scene-a",
        shotGroupId: "group-a",
        shotNumber: 1,
        duration: 10,
        shotSize: "中景",
        cameraPosition: "平视",
        cameraAngle: "正面",
        lens: "35mm",
        cameraMovement: "固定",
        composition: "人物在左三分之一",
        foreground: "栏杆",
        midground: "林舟",
        background: "码头灯",
        characterBlocking: "林舟在左",
        eyeline: "看向前方",
        action: "递出铜钥匙",
        facialExpression: "克制",
        emotion: "警觉",
        dialogue: [],
        voiceOver: "",
        soundEffects: "水声",
        backgroundMusic: "",
        lighting: "冷色侧光",
        environment: "潮湿码头",
        continuityRules: [],
        characterBindings: [{ characterId: "char-a", name: "林舟", outfitId: "outfit-a" }],
        outfitBindings: [{ characterId: "char-a", outfitId: "outfit-a", description: "" }],
        sceneBindings: { locationId: "loc-a", locationVariantId: "variant-night" },
        propBindings: [{ propId: "prop-key", name: "铜钥匙", state: "发热" }],
        sourceReferences: {} as never,
        sourceScriptSceneId: "scene-a",
        imagePrompt: "码头夜景，林舟递出铜钥匙",
        videoPrompt: "林舟递出铜钥匙，镜头固定",
        keyframeRefs: [],
        status: "draft",
        version: 1,
        locked: false,
        createdAt: now,
        updatedAt: now,
    };
}

function board(): StudioStoryboardDocument {
    return {
        id: "storyboard-stage523",
        episodeId,
        episodeNumber: 1,
        sourceScriptId: "script-stage523",
        sourceScriptVersion: 1,
        sourceEpisodePlanId: "plan-stage523",
        sourceBlueprintVersion: 1,
        sourceHandoffId: "handoff-source",
        storyboardVersion: 5,
        status: "draft",
        groups: [{
            shotGroupId: "group-a",
            episodeId,
            sceneId: "scene-a",
            groupNumber: 1,
            sceneTitle: "码头入口",
            sharedLayout: "林舟在左",
            characterStartPositions: [{ characterId: "char-a", name: "林舟", position: "左", orientation: "向右", eyeline: "看向前方" }],
            cameraAxis: "左到右",
            propStates: "钥匙在左手",
            timeOfDay: "夜",
            lighting: "冷色侧光",
            weather: "雾",
            continuityRules: [],
            shotIds: [shotId],
            reviewedByUser: false,
            createdAt: now,
            updatedAt: now,
        }],
        shots: [productionShot()],
        checks: [],
        sourceSceneVersions: { "scene-a": 1 },
        createdAt: now,
        updatedAt: now,
    };
}

function script(): StudioScriptDocument {
    return {
        id: "script-stage523",
        episodeId,
        episodeNumber: 1,
        title: "第一集",
        logline: "林舟接过钥匙",
        synopsis: "码头夜雾中交接钥匙。",
        durationTarget: 30,
        durationEstimate: { dialogueSeconds: 0, actionSeconds: 10, transitionSeconds: 0, pauseSeconds: 0, environmentSeconds: 0, totalSeconds: 10, deltaSeconds: 0, note: "" },
        sourceEpisodePlanId: "plan-stage523",
        sourceBlueprintVersion: 1,
        sourceHandoffId: "handoff-source",
        scriptVersion: 1,
        status: "draft",
        scenes: [{
            sceneId: "scene-a",
            sceneNumber: 1,
            sceneTitle: "码头入口",
            locationId: "loc-a",
            locationVariantId: "variant-night",
            timeOfDay: "夜",
            environment: "潮湿码头",
            charactersPresent: ["char-a"],
            props: ["prop-key"],
            scenePurpose: "交接",
            conflict: "试探",
            action: "递交钥匙",
            dialogueBlocks: [],
            transitionIn: "切",
            transitionOut: "切",
            continuityNotes: "",
            createdAt: now,
            updatedAt: now,
        }],
        characterBindings: [{ characterId: "char-a", name: "林舟", role: "引航员", costume: "深灰风衣", look: "", sceneIds: ["scene-a"] }],
        locationBindings: [{ locationId: "loc-a", name: "码头", variantId: "variant-night", timeOfDay: "夜", weather: "雾", description: "", sceneIds: ["scene-a"] }],
        propBindings: [{ propId: "prop-key", name: "铜钥匙", holderCharacterId: "char-a", locationId: "loc-a", state: "发热", important: true, sceneIds: ["scene-a"] }],
        sourceReferences: {} as never,
        continuityDependencies: [],
        adaptationChanges: [],
        createdAt: now,
        updatedAt: now,
    } as unknown as StudioScriptDocument;
}

function projectAsset(id: string, kind: StudioAsset["kind"], name: string): StudioAsset {
    return { id, kind, name, role: "", description: "", age: "", face: "", hair: "", body: "", costume: "", layout: "", environment: "", timeOfDay: "", weather: "", lighting: "", material: "", officialRef: `media/${id}.png`, versions: [], createdAt: now, updatedAt: now };
}

function assets(): StudioAsset[] {
    return [
        projectAsset("char-a", "character", "林舟"),
        projectAsset("outfit-a", "costume", "深灰风衣"),
        projectAsset("loc-a", "scene", "码头"),
        projectAsset("prop-key", "prop", "铜钥匙"),
    ];
}

function continuityRun(version: number): StudioContinuityRun {
    return {
        id: "continuity-stage523",
        scope: { type: "episode" },
        storyboardVersion: version,
        checkedAt: now,
        checkedShots: 1,
        checkedPairs: 0,
        affectedShotIds: [],
        issueIds: [],
        counts: { error: 0, warning: 0, suggestion: 0, insufficient: 0 },
    };
}

function reviewFor(doc: StudioStoryboardDocument): StudioStoryboardReview {
    const base = createEmptyStoryboardReview(doc.episodeId, doc.storyboardVersion, now);
    const seeded = { ...base, continuityRuns: [continuityRun(doc.storyboardVersion)] };
    const plan = planStoryboardReviewStatus({
        document: doc,
        review: seeded,
        shotIds: doc.shots.map((item) => item.shotId),
        status: "approved",
        action: "approve",
        expectedVersion: doc.storyboardVersion,
        now,
    });
    assert.equal(plan.ok, true, "测试审核夹具必须通过");
    return plan.review;
}

function previewFor(doc: StudioStoryboardDocument, snapshot: StudioStoryboardVersion): StudioStoryboardPreviewRecord {
    const plan = planStoryboardPreviewGeneration({ document: doc, snapshots: [snapshot], scope: "shot", kind: "formal", shotIds: [shotId] });
    assert.equal(plan.ok, true, "测试预览规划必须通过");
    if (!plan.ok) throw new Error("测试预览规划失败");
    return createStoryboardPreviewRecord({
        plan,
        projectId,
        episodeId,
        shotId,
        shotGroupId: "group-a",
        prompt: plan.shots[0].prompt,
        status: "succeeded",
        storageKey: "media/shot-stage523-01.png",
    });
}

function legacyShot(): StudioShot {
    return {
        id: shotId,
        episodeId,
        sceneId: "scene-a",
        no: "01",
        sceneName: "",
        description: "",
        characterNames: ["林舟"],
        assetIds: [],
        action: "递出铜钥匙",
        expression: "克制",
        position: "",
        orientation: "",
        environment: "",
        size: "",
        camera: "",
        lens: "",
        movement: "",
        composition: "",
        lighting: "",
        effects: "",
        line: "",
        speaker: "",
        narration: "",
        ambience: "",
        sfx: "",
        seconds: 10,
        imageStatus: "done",
        videoStatus: "idle",
        audioStatus: "idle",
        narrationStatus: "idle",
        sfxStatus: "idle",
        imageVersions: [],
        videoVersions: [],
        audioVersions: [],
        narrationVersions: [],
        sfxVersions: [],
        imageRef: "media/shot-stage523-01.png",
        videoPrompt: "林舟递出铜钥匙，镜头固定",
    } as unknown as StudioShot;
}

function fixtureProject(): StudioProject {
    const doc = board();
    const snapshot = createStoryboardSnapshot({ document: doc, snapshotType: "formal", basedOnVersion: 5, reason: "Stage 5.2.3 夹具", createdAt: now });
    const review = reviewFor(doc);
    const preview = previewFor(doc, snapshot);
    const project = createStudioProject({ title: "Stage 5.2.3 入口夹具", targetSeconds: 30, episodeCount: 1 });
    project.id = projectId;
    project.assets = assets();
    // 夹具模拟已存在分集与资产的旧项目：normalizeStudioProject 会给这类项目写入 legacyBypassAt，绕开资产确认门禁。
    project.flowConfirmations = { legacyBypassAt: now };
    project.settings.videoModel = "builtin-doubao::Seedance 2.0 Mini";
    project.settings.videoAccountId = accountId;
    project.modelProfiles.selected.video = { channelId: "builtin-doubao", modelId: "Seedance 2.0 Mini" };
    const episode = project.episodes[0];
    episode.id = episodeId;
    episode.no = 1;
    episode.title = "第一集";
    episode.shots = [legacyShot()];
    episode.production = normalizeEpisodeProduction({
        version: 1,
        script: script(),
        scriptVersions: [],
        storyboard: doc,
        storyboardVersions: [snapshot],
        storyboardDrafts: [],
        storyboardReview: review,
        storyboardPreviews: [preview],
        storyboardRestoreRecords: [],
        checks: [],
        updatedAt: now,
    } as StudioEpisodeProduction, { projectId, episodeNumber: 1 });
    const status = buildStoryboardFinalStatus({ project, episode, now });
    assert.equal(status.status, "ready", status.blockingReasons.join("；"));
    const handoff = buildStoryboardHandoff({ project, episode, now });
    assert.ok(handoff, "夹具必须生成正式交接");
    episode.production.storyboardHandoff = handoff;
    const gate = buildStoryboardHandoffGate({ project, episode, now });
    assert.equal(gate.status, "ready", gate.reasons.join("；"));
    project.updatedAt = now;
    return project;
}

function readyPreflight(): Stage5Preflight {
    return { ready: true, checks: [], blockers: [], warnings: [], expectedCount: 1, scopeLabel: "单镜", checkedAt: now };
}

function planFor(project: StudioProject, config: AiConfig): Stage5VideoProductionPlan {
    return buildStage5VideoProductionPlan({
        project,
        currentEpisode: project.episodes[0],
        config,
        scope: "shot",
        currentShotId: shotId,
        preflight: readyPreflight(),
        accounts: [account()],
        handoffs: { [episodeId]: project.episodes[0].production!.storyboardHandoff! },
    });
}

function resetStore(project: StudioProject) {
    useStudioStore.setState({ projects: [project], hydrated: true });
    useStudioTasks.setState({ tasks: [], hydrated: true });
}

test("1. 正式开关默认仍为 false；入口无用户确认时不创建任务", async () => {
    assert.equal(STAGE5_FORMAL_GENERATION_ENABLED, false);
    const project = fixtureProject();
    resetStore(project);
    const result = await runShotVideo(projectId, episodeId, shotId);
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /用户确认|正式生成开关/);
    assert.equal(useStudioTasks.getState().tasks.length, 0);
});

test("2. 单镜头入口 stale video-caps 在创建任何本地/远端任务前阻断", async () => {
    const project = fixtureProject();
    resetStore(project);
    let createCalls = 0;
    let referenceCalls = 0;
    const api = createStage5VideoTestApi({
        formalGenerationEnabled: true,
        fetchVideoCaps: async () => staleCaps(),
        listAccounts: async () => [account()],
        createTask: async () => {
            createCalls += 1;
            return { id: "must-not-create", provider: "doubao", model: "builtin-doubao::Seedance 2.0 Mini" };
        },
        resolveReferences: async () => {
            referenceCalls += 1;
            return [];
        },
    });
    const result = await api.runShotVideo(projectId, episodeId, shotId, { confirmed: true });
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /能力刷新未通过|快照已过期/);
    assert.equal(createCalls, 0, "不得调用视频任务创建");
    assert.equal(referenceCalls, 0, "不得继续解析首帧或准备提交");
    assert.equal(useStudioTasks.getState().tasks.length, 0, "不得新增本地任务");
});

test("3. 批量入口 stale 快照直接阻断，不进入逐镜提交", async () => {
    const project = fixtureProject();
    const config = useConfigStore.getState().config;
    const plan = planFor(project, config);
    assert.equal(plan.ready, true, plan.blockers.join("；"));
    resetStore(project);
    let fetchCalls = 0;
    const api = createStage5VideoTestApi({
        formalGenerationEnabled: true,
        fetchVideoCaps: async () => {
            fetchCalls += 1;
            return staleCaps();
        },
        listAccounts: async () => [account()],
        runPreflight: async () => readyPreflight(),
    });
    const result = await api.runStage5VideoBatch({
        projectId,
        currentEpisodeId: episodeId,
        config,
        scope: "shot",
        currentShotId: shotId,
        confirmed: true,
        confirmationSignature: plan.signature,
        plan,
    });
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /能力刷新未通过|快照已过期/);
    assert.equal(fetchCalls, 1, "批量开始前只做一次计划级刷新");
    assert.deepEqual(result.taskIds ?? [], []);
    assert.equal(useStudioTasks.getState().tasks.length, 0);
});

test("4. 先真实刷新成功、随后刷新失败：旧 live 快照不能继续放行", async () => {
    const project = fixtureProject();
    const config = useConfigStore.getState().config;
    const plan = planFor(project, config);
    resetStore(project);
    const snapshots = [caps(), caps(), staleCaps()];
    let fetchCalls = 0;
    let createCalls = 0;
    const api = createStage5VideoTestApi({
        formalGenerationEnabled: true,
        fetchVideoCaps: async () => {
            fetchCalls += 1;
            return snapshots.shift()!;
        },
        listAccounts: async () => [account()],
        runPreflight: async () => readyPreflight(),
        resolveReferences: async () => [{ id: "ref-0", name: "ref-0.png", type: "image/png", dataUrl: "data:image/png;base64,AA==" }],
        createTask: async () => {
            createCalls += 1;
            return { id: `mock-remote-${createCalls}`, provider: "doubao", model: "builtin-doubao::Seedance 2.0 Mini" };
        },
        waitTask: async () => ({ blob: new Blob(["mock"], { type: "video/mp4" }) }),
        storeVideo: async () => ({ storageKey: "video:mock-stage523-live", url: "blob:mock", bytes: 4, mimeType: "video/mp4" }),
    });
    const input = {
        projectId,
        currentEpisodeId: episodeId,
        config,
        scope: "shot" as const,
        currentShotId: shotId,
        confirmed: true,
        confirmationSignature: plan.signature,
        plan,
    };
    const first = await api.runStage5VideoBatch(input);
    assert.equal(first.ok, true, first.error);
    assert.equal(createCalls, 1);
    const second = await api.runStage5VideoBatch(input);
    assert.equal(second.ok, false);
    assert.equal(second.blocked, true);
    assert.match(second.error ?? "", /能力刷新未通过|快照已过期|确认后/);
    assert.equal(fetchCalls, 3, "第一次批量含开始刷新与逐镜刷新；第二次仅开始刷新即阻断");
    assert.equal(createCalls, 1, "刷新失败后不得继续提交");
    assert.equal(useStudioTasks.getState().tasks.length, 1, "只有第一镜 Mock 本地任务");
});

test("5. live 快照 Mock 正常路径通过批量入口（不创建真实任务）", async () => {
    const project = fixtureProject();
    const config = useConfigStore.getState().config;
    const plan = planFor(project, config);
    resetStore(project);
    let createCalls = 0;
    let fetchCalls = 0;
    const api = createStage5VideoTestApi({
        formalGenerationEnabled: true,
        fetchVideoCaps: async () => {
            fetchCalls += 1;
            return caps();
        },
        listAccounts: async () => [account()],
        runPreflight: async () => readyPreflight(),
        resolveReferences: async () => [{ id: "ref-0", name: "ref-0.png", type: "image/png", dataUrl: "data:image/png;base64,AA==" }],
        createTask: async () => {
            createCalls += 1;
            return { id: "mock-live-task", provider: "doubao", model: "builtin-doubao::Seedance 2.0 Mini" };
        },
        waitTask: async () => ({ blob: new Blob(["mock"], { type: "video/mp4" }) }),
        storeVideo: async () => ({ storageKey: "video:mock-stage523-batch", url: "blob:mock", bytes: 4, mimeType: "video/mp4" }),
    });
    const result = await api.runStage5VideoBatch({
        projectId,
        currentEpisodeId: episodeId,
        config,
        scope: "shot",
        currentShotId: shotId,
        confirmed: true,
        confirmationSignature: plan.signature,
        plan,
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(createCalls, 1);
    assert.equal(fetchCalls, 2, "批量开始刷新一次，逐镜提交前再刷新一次");
    assert.equal(useStudioTasks.getState().tasks.length, 1, "只在 Mock 中创建本地任务记录");
});

test("6. 单镜头 live 快照 Mock 正常路径只调用一次 Mock 任务创建器", async () => {
    const project = fixtureProject();
    resetStore(project);
    let createCalls = 0;
    let waitCalls = 0;
    const api = createStage5VideoTestApi({
        formalGenerationEnabled: true,
        fetchVideoCaps: async () => caps(),
        listAccounts: async () => [account()],
        resolveReferences: async () => [{ id: "ref-0", name: "ref-0.png", type: "image/png", dataUrl: "data:image/png;base64,AA==" }],
        createTask: async () => {
            createCalls += 1;
            return { id: "mock-remote-task", provider: "doubao", model: "builtin-doubao::Seedance 2.0 Mini" };
        },
        waitTask: async () => {
            waitCalls += 1;
            return { blob: new Blob(["mock"], { type: "video/mp4" }) };
        },
        storeVideo: async () => ({ storageKey: "video:mock-stage523", url: "blob:mock", bytes: 4, mimeType: "video/mp4" }),
    });
    const result = await api.runShotVideo(projectId, episodeId, shotId, {
        confirmed: true,
        idempotencyKey: "stage523-live",
    });
    assert.equal(result.ok, true, result.error);
    assert.ok(result.taskId, "必须返回本地 Mock 任务 ID");
    assert.equal(createCalls, 1);
    assert.equal(waitCalls, 1);
    assert.equal(useStudioTasks.getState().tasks.length, 1, "只在 Mock 中创建本地任务记录");
    assert.equal(useStudioTasks.getState().tasks[0].remote?.taskId, "mock-remote-task");
});

test("7. 项目账号缺失时单镜头入口在读取账号池 / 能力 / 创建任务前阻断，不继承全局 AiConfig", async () => {
    const project = fixtureProject();
    project.settings.videoAccountId = "";
    const episode = project.episodes[0];
    const rebuilt = buildStoryboardHandoff({ project, episode, now });
    assert.ok(rebuilt, "无账号夹具仍需保持正式交接");
    episode.production!.storyboardHandoff = rebuilt;
    const rebuiltGate = buildStoryboardHandoffGate({ project, episode, now });
    assert.equal(rebuiltGate.status, "ready", rebuiltGate.reasons.join("；"));
    resetStore(project);
    let accountCalls = 0;
    let capsCalls = 0;
    let createCalls = 0;
    const api = createStage5VideoTestApi({
        formalGenerationEnabled: true,
        listAccounts: async () => {
            accountCalls += 1;
            return [account({ id: "global-account", name: "全局账号" })];
        },
        fetchVideoCaps: async () => {
            capsCalls += 1;
            return caps();
        },
        createTask: async () => {
            createCalls += 1;
            return { id: "must-not-create", provider: "doubao", model: "builtin-doubao::Seedance 2.0 Mini" };
        },
    });
    const result = await api.runShotVideo(projectId, episodeId, shotId, { confirmed: true });
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /项目还没有绑定/);
    assert.equal(accountCalls, 0);
    assert.equal(capsCalls, 0);
    assert.equal(createCalls, 0);
});

test("8. 任务中心重新生成 stale 快照同样在创建任务前阻断", async () => {
    const project = fixtureProject();
    resetStore(project);
    let createCalls = 0;
    const task: StudioTask = {
        id: "task-stage523-old",
        kind: "video",
        status: "failed",
        projectId,
        episodeId,
        shotId,
        label: "旧视频任务",
        createdAt: now,
    } as StudioTask;
    const api = createStage5VideoTestApi({
        formalGenerationEnabled: true,
        fetchVideoCaps: async () => staleCaps(),
        listAccounts: async () => [account()],
        createTask: async () => {
            createCalls += 1;
            return { id: "must-not-create", provider: "doubao", model: "builtin-doubao::Seedance 2.0 Mini" };
        },
    });
    const result = await api.regenerateStudioTask(task);
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.match(result.error ?? "", /能力刷新未通过|快照已过期/);
    assert.equal(createCalls, 0);
    assert.equal(useStudioTasks.getState().tasks.length, 0);
});

test("9. 路由矩阵：cloud + 内置豆包仍走 Bridge，不回退云端", () => {
    const config = { ...useConfigStore.getState().config, channelMode: "cloud", videoModel: "builtin-doubao::Seedance 2.0 Mini", doubaoAccountId: accountId } as AiConfig;
    const route = resolveVideoGenerationRoute(config);
    assert.equal(route.kind, "bridge");
    assert.equal(route.builtinSite, "doubao");
    assert.equal(route.modelId, "Seedance 2.0 Mini");
    assert.equal(route.channelId, "builtin-doubao");
    assert.equal(route.accountId, accountId);
    assert.equal(route.usesBridge, true);
    assert.equal(route.usesCloud, false);
});

test("10. 路由矩阵：cloud + 普通云端模型走 cloud", () => {
    const config = { ...useConfigStore.getState().config, channelMode: "cloud", videoModel: "lihuo-cloud::seedance-pro" } as AiConfig;
    const route = resolveVideoGenerationRoute(config);
    assert.equal(route.kind, "cloud");
    assert.equal(route.modelId, "seedance-pro");
    assert.equal(route.channelId, "lihuo-cloud");
    assert.equal(route.provider, "cloud");
    assert.equal(route.usesBridge, false);
    assert.equal(route.usesCloud, true);
});

test("11. 路由矩阵：本地 Bridge + Dola 模型走 Dola 站点并保留显式账号", () => {
    const config = { ...useConfigStore.getState().config, channelMode: "local", videoModel: "builtin-dola::Dreamina Seedance 2.0 Fast", doubaoAccountId: "account-dola-01" } as AiConfig;
    const route = resolveVideoGenerationRoute(config);
    assert.equal(route.kind, "bridge");
    assert.equal(route.builtinSite, "dola");
    assert.equal(route.modelId, "Dreamina Seedance 2.0 Fast");
    assert.equal(route.channelId, "builtin-dola");
    assert.equal(route.accountId, "account-dola-01");
    assert.equal(route.usesBridge, true);
    assert.equal(route.usesCloud, false);
});

test("12. 路由矩阵：本地 Bridge + 内置豆包走豆包，不误判 cloud", () => {
    const config = { ...useConfigStore.getState().config, channelMode: "local", videoModel: "builtin-doubao::Seedance 2.0 Mini" } as AiConfig;
    const route = resolveVideoGenerationRoute(config);
    assert.equal(route.kind, "bridge");
    assert.equal(route.builtinSite, "doubao");
    assert.equal(route.channelId, "builtin-doubao");
    assert.equal(route.usesBridge, true);
    assert.equal(route.usesCloud, false);
});

test("13. 路由矩阵：cloud + 不支持的内置模型显式报错，绝不静默回退云端", () => {
    const config = { ...useConfigStore.getState().config, channelMode: "cloud", videoModel: "builtin-dola::Seedance 2.0 Mini" } as AiConfig;
    assert.throws(() => resolveVideoGenerationRoute(config), /不在Dola视频模型清单|不会回退到云端/);
});

function tempProbeRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "lihuo-stage523-probe-"));
    return root;
}

test("14. 测试适配层按 route.kind 实际分派，正式入口拒绝 routeHooks", async () => {
    const base = useConfigStore.getState().config;
    const seen: Array<{ kind: string; site: string | null; accountId: string; bridge: boolean; cloud: boolean }> = [];
    const hook = (expected: "bridge" | "cloud") => async (route: ReturnType<typeof resolveVideoGenerationRoute>) => {
        seen.push({ kind: route.kind, site: route.builtinSite, accountId: route.accountId, bridge: route.usesBridge, cloud: route.usesCloud });
        return { id: `mock-${expected}`, provider: route.provider, model: route.selectedModel };
    };
    const cloudBuiltin = { ...base, channelMode: "cloud", videoModel: "builtin-doubao::Seedance 2.0 Mini", doubaoAccountId: accountId } as AiConfig;
    const cloudGeneric = { ...base, channelMode: "cloud", videoModel: "lihuo-cloud::seedance-pro" } as AiConfig;
    const localDola = { ...base, channelMode: "local", videoModel: "builtin-dola::Dreamina Seedance 2.0 Fast", doubaoAccountId: "account-dola-01" } as AiConfig;
    const localDoubao = { ...base, channelMode: "local", videoModel: "builtin-doubao::Seedance 2.0 Mini" } as AiConfig;
    const testCreate = createVideoGenerationTaskTestApi({ bridge: hook("bridge"), cloud: hook("cloud") });

    await testCreate(cloudBuiltin, "p", []);
    assert.deepEqual(seen.at(-1), { kind: "bridge", site: "doubao", accountId, bridge: true, cloud: false });

    await testCreate(cloudGeneric, "p", []);
    assert.deepEqual(seen.at(-1), { kind: "cloud", site: null, accountId: "", bridge: false, cloud: true });

    await testCreate(localDola, "p", []);
    assert.deepEqual(seen.at(-1), { kind: "bridge", site: "dola", accountId: "account-dola-01", bridge: true, cloud: false });

    await testCreate(localDoubao, "p", []);
    assert.deepEqual(seen.at(-1), { kind: "bridge", site: "doubao", accountId: "", bridge: true, cloud: false });

    const unsupported = { ...base, channelMode: "cloud", videoModel: "builtin-dola::Seedance 2.0 Mini" } as AiConfig;
    const before = seen.length;
    await assert.rejects(() => testCreate(unsupported, "p", []), /不会回退到云端/);
    assert.equal(seen.length, before, "不支持的内置模型不得进入任何分派分支");

    await assert.rejects(
        () => createVideoGenerationTask(cloudBuiltin, "p", [], { routeHooks: { bridge: hook("bridge") } } as never),
        /不接受 routeHooks/,
    );
});

test("15. probe 路径：默认生产走真实 probe", () => {
    const result = resolveVideoCapsProbe({ env: {}, here: path.resolve("doubao-bridge") });
    assert.equal(result.source, "default");
    assert.equal(result.path, path.join(path.resolve("doubao-bridge"), "probe-video-caps.mjs"));
});

test("16. probe 路径：非测试模式忽略覆盖并记录安全日志", () => {
    const warnings: string[] = [];
    const result = resolveVideoCapsProbe({
        env: { DOUBAO_VIDEO_CAPS_PROBE: "C:/outside/probe.mjs" },
        here: path.resolve("doubao-bridge"),
        warn: (message) => warnings.push(message),
    });
    assert.equal(result.source, "default");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /拒绝 DOUBAO_VIDEO_CAPS_PROBE/);
});

test("17. probe 路径：路径穿越 / 外部脚本 / 非 .mjs 全部拒绝", () => {
    const root = tempProbeRoot();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "lihuo-stage523-outside-"));
    const outsideProbe = path.join(outside, "outside.mjs");
    const insideTxt = path.join(root, "probe.txt");
    fs.writeFileSync(outsideProbe, "console.log('outside')", "utf8");
    fs.writeFileSync(insideTxt, "console.log('txt')", "utf8");
    const baseEnv = { DOUBAO_BRIDGE_TEST_MODE: "1", DOUBAO_BRIDGE_TEST_ROOT: root };
    for (const override of [outsideProbe, path.join(root, "..", path.basename(outside), "outside.mjs"), insideTxt]) {
        const warnings: string[] = [];
        const result = resolveVideoCapsProbe({
            env: { ...baseEnv, DOUBAO_VIDEO_CAPS_PROBE: override },
            here: path.resolve("doubao-bridge"),
            warn: (message) => warnings.push(message),
        });
        assert.equal(result.source, "default", `非法覆盖必须回退：${override}`);
        assert.equal(warnings.length, 1, `非法覆盖必须记录安全日志：${override}`);
    }
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
});

test("18. probe 路径：测试根目录内的 .mjs 才允许覆盖", () => {
    const root = tempProbeRoot();
    const probe = path.join(root, "probe.mjs");
    fs.writeFileSync(probe, "console.log('probe')", "utf8");
    const result = resolveVideoCapsProbe({
        env: { DOUBAO_BRIDGE_TEST_MODE: "1", DOUBAO_BRIDGE_TEST_ROOT: root, DOUBAO_VIDEO_CAPS_PROBE: probe },
        here: path.resolve("doubao-bridge"),
    });
    assert.equal(result.source, "test-override");
    assert.equal(result.path, fs.realpathSync(probe));
    fs.rmSync(root, { recursive: true, force: true });
});

test("19. probe 路径：拒绝把系统临时目录根直接当测试根", () => {
    const probe = path.join(os.tmpdir(), "lihuo-stage523-root-probe.mjs");
    fs.writeFileSync(probe, "console.log('probe')", "utf8");
    const warnings: string[] = [];
    const result = resolveVideoCapsProbe({
        env: { DOUBAO_BRIDGE_TEST_MODE: "1", DOUBAO_BRIDGE_TEST_ROOT: os.tmpdir(), DOUBAO_VIDEO_CAPS_PROBE: probe },
        here: path.resolve("doubao-bridge"),
        warn: (message) => warnings.push(message),
    });
    assert.equal(result.source, "default");
    assert.equal(warnings.length, 1);
    fs.rmSync(probe, { force: true });
});
