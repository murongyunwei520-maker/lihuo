import { afterAll, describe, expect, test } from "bun:test";

import type { AiConfig } from "../src/stores/use-config-store";
import type { StudioProject, StudioTask } from "../src/types/studio";
import type { StudioStoryboardHandoff } from "../src/types/studio-production";

// 与 Stage 5 测试一致：配置模块导入时会访问 localStorage。
const values = new Map<string, string>();
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
    },
});
afterAll(() => {
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});

const { defaultConfig } = await import("../src/stores/use-config-store");
const { createAsset, createStudioProject, defaultShot } = await import("../src/lib/studio/factory");
const { buildStage5VideoProductionPlan, stage5ProductionHandoffBlockers } = await import("../src/lib/studio/stage5-production");
const { runStage5VideoBatch, rerunStudioTask, stage5VideoDuplicateTask, stage5VideoResultStillCurrent } = await import("../src/lib/studio/actions");
const { recoverInterruptedTask } = await import("../src/lib/studio/task-recovery");

const VIDEO_CHANNEL = "stage52-video";
const VIDEO_MODEL = "video-test";

function config(): AiConfig {
    return {
        ...defaultConfig,
        channelMode: "local",
        videoModel: `${VIDEO_CHANNEL}::${VIDEO_MODEL}`,
        channels: [
            {
                id: VIDEO_CHANNEL,
                name: "Stage 5.2 Video",
                baseUrl: "https://video.example.com",
                apiKey: "test-key",
                apiFormat: "openai",
                models: [{ name: VIDEO_MODEL, capability: "video" }],
            },
        ],
    };
}

function fixture() {
    const project = createStudioProject({
        title: "Stage 5.2 生产计划夹具",
        episodeCount: 1,
        settings: { videoModel: `${VIDEO_CHANNEL}::${VIDEO_MODEL}`, videoAccountId: "" },
    });
    project.modelProfiles.version = 1;
    project.modelProfiles.selected.video = { channelId: VIDEO_CHANNEL, modelId: VIDEO_MODEL };
    project.modelProfiles.paramsByKey[`video::${VIDEO_CHANNEL}::${VIDEO_MODEL}`] = { generate_audio: false, watermark: false };
    const episode = project.episodes[0];
    const shot = {
        ...defaultShot(episode.id, "scene-1", "01"),
        imageRef: "media/first-frame.png",
        videoPrompt: "可编辑镜头的旧提示词",
        seconds: 6,
    };
    episode.shots = [shot];
    episode.production = {
        version: 1,
        storyboard: { storyboardVersion: 1 },
        scriptVersions: [],
        storyboardVersions: [],
    } as unknown as NonNullable<typeof episode.production>;
    const character = createAsset("character", "沈夫人");
    character.id = "character-1";
    project.assets = [character];
    const handoff = handoffFixture(project, episode, shot);
    return { project, episode, shot, handoff };
}

function handoffFixture(project: StudioProject, episode: StudioProject["episodes"][number], shot: StudioProject["episodes"][number]["shots"][number]): StudioStoryboardHandoff {
    return {
        version: 1,
        handoffId: "handoff-stage52",
        projectId: project.id,
        episodeId: episode.id,
        episodeNumber: episode.no,
        storyboardVersion: 1,
        contentHash: "content-hash",
        storyboardSnapshotId: "snapshot-stage52",
        reviewUpdatedAt: "2026-01-01T00:00:00.000Z",
        finalStatus: {
            status: "ready",
            storyboardVersion: 1,
            reviewVersion: 1,
            contentHash: "content-hash",
            storyboardSnapshotId: "snapshot-stage52",
            counts: { total: 1, approved: 1, pending: 0, needs_revision: 0, rejected: 0, skipped: 0 },
            checks: [],
            blockingReasons: [],
            checkedAt: "2026-01-01T00:00:00.000Z",
        },
        shots: [{
            ...shot,
            shotId: shot.id,
            shotNumber: Number(shot.no),
            shotGroupId: "group-1",
            sceneId: "scene-1",
            sceneBindings: { locationId: "location-1", locationVariantId: "variant-1" },
            characterBindings: [{ characterId: "character-1", name: "沈夫人", outfitId: "outfit-1" }],
            outfitBindings: [{ characterId: "character-1", outfitId: "outfit-1", description: "雨夜风衣" }],
            propBindings: [{ propId: "prop-1", name: "旧钥匙", state: "握在手里" }],
            dialogue: [],
            videoPrompt: "交接冻结正式提示词",
            sceneTitle: "老宅门口",
            reviewStatus: "approved",
            review: { shotId: shot.id, status: "approved", note: "", storyboardVersion: 1, reviewedAt: "2026-01-01T00:00:00.000Z", reviewedBy: "user" },
            openIssues: [],
        }],
        groups: [{
            shotGroupId: "group-1",
            episodeId: episode.id,
            sceneId: "scene-1",
            groupNumber: 1,
            sceneTitle: "老宅门口",
            sharedLayout: "",
            characterStartPositions: [],
            cameraAxis: "",
            propStates: "",
            timeOfDay: "夜",
            lighting: "",
            weather: "雨",
            continuityRules: [],
            shotIds: [shot.id],
            reviewedByUser: true,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            projectId: project.id,
        }],
        scenes: [{
            projectId: project.id,
            episodeId: episode.id,
            sceneId: "scene-1",
            sceneNumber: 1,
            sceneTitle: "老宅门口",
            locationId: "location-1",
            locationVariantId: "variant-1",
            timeOfDay: "夜",
            environment: "雨",
            characterIds: ["character-1"],
            propIds: ["prop-1"],
        }],
        assets: [],
        generation: {
            settings: Object.fromEntries(Object.entries(project.settings).map(([key, value]) => [key, String(value ?? "")])),
            visualStyle: {},
            shots: {
                [shot.id]: {
                    promptVersion: "pv-stage52",
                    prompt: "交接冻结正式提示词",
                    imagePrompt: "画面提示词",
                    duration: 9,
                    modelParams: { videoRatio: "9:16", videoSeconds: "9", videoQuality: "1080P" },
                    referenceRefs: ["media/first-frame.png"],
                    firstFrameRef: "media/first-frame.png",
                    lastFrameRef: "",
                },
            },
        },
        continuity: { runs: [], openIssues: [], blocking: false },
        audits: [],
        proposals: [],
        actor: "test",
        createdAt: "2026-01-01T00:00:00.000Z",
    } as unknown as StudioStoryboardHandoff;
}

function twoEpisodeFixture() {
    const project = createStudioProject({ title: "Stage 5.2 多集夹具", episodeCount: 2, settings: { videoModel: `${VIDEO_CHANNEL}::${VIDEO_MODEL}`, videoAccountId: "" } });
    project.modelProfiles.version = 1;
    project.modelProfiles.selected.video = { channelId: VIDEO_CHANNEL, modelId: VIDEO_MODEL };
    const handoffs: Record<string, StudioStoryboardHandoff> = {};
    for (const episode of project.episodes) {
        const shot = {
            ...defaultShot(episode.id, `scene-${episode.no}`, "01"),
            imageRef: `media/first-frame-${episode.no}.png`,
            videoPrompt: `第 ${episode.no} 集正式提示词`,
        };
        episode.shots = [shot];
        episode.production = {
            version: 1,
            storyboard: { storyboardVersion: 1 },
            scriptVersions: [],
            storyboardVersions: [],
        } as unknown as NonNullable<typeof episode.production>;
        handoffs[episode.id] = handoffFixture(project, episode, shot);
    }
    return { project, handoffs };
}

function preflight(ready = true, expectedCount = 1) {    return {
        ready,
        checks: [],
        blockers: ready ? [] : ["测试阻断"],
        warnings: [],
        expectedCount,
        scopeLabel: "单镜头",
        checkedAt: "2026-01-01T00:00:00.000Z",
    };
}

function plan(overrides: { handoff?: StudioStoryboardHandoff | null; ready?: boolean } = {}) {
    const { project, episode, handoff } = fixture();
    return buildStage5VideoProductionPlan({
        project,
        currentEpisode: episode,
        config: config(),
        scope: "shot",
        currentShotId: episode.shots[0].id,
        preflight: preflight(overrides.ready ?? true, 1),
        accounts: [],
        handoffs: overrides.handoff === null ? {} : { [episode.id]: overrides.handoff ?? handoff },
    });
}

describe("Stage 5.2 正式生产计划", () => {
    test("正式 handoff 通过时生成逐镜计划并绑定版本 / 签名", () => {
        const result = plan();
        expect(result.ready).toBe(true);
        expect(result.targets).toHaveLength(1);
        expect(result.targets[0].handoffId).toBe("handoff-stage52");
        expect(result.targets[0].storyboardVersion).toBe(1);
        expect(result.targets[0].prompt).toBe("交接冻结正式提示词");
        expect(result.targets[0].firstFrameRef).toBe("media/first-frame.png");
        expect(result.targets[0].signature.startsWith("stage5-video-")).toBe(true);
        expect(result.signature.startsWith("stage5-plan-")).toBe(true);
        expect(result.estimate).toContain("不伪造预计消耗");
    });

    test("缺少 handoff 时阻断，不从旧 StudioShot 拼任务", () => {
        const result = plan({ handoff: null });
        expect(result.ready).toBe(false);
        expect(result.blockers.join(" ")).toContain("正式交接缺失");
        expect(result.targets).toHaveLength(0);
    });

    test("projectId / episodeId 不一致时阻断", () => {
        const { project, episode, handoff } = fixture();
        handoff.projectId = "other-project";
        const reasons = stage5ProductionHandoffBlockers(project, handoff, episode, episode.shots[0].id);
        expect(reasons.join(" ")).toContain("projectId");
        handoff.projectId = project.id;
        handoff.episodeId = "other-episode";
        const episodeReasons = stage5ProductionHandoffBlockers(project, handoff, episode, episode.shots[0].id);
        expect(episodeReasons.join(" ")).toContain("episodeId");
    });

    test("storyboardVersion 与当前正式分镜不一致时阻断", () => {
        const { project, episode, handoff } = fixture();
        episode.production!.storyboard = { storyboardVersion: 2 } as unknown as NonNullable<typeof episode.production>["storyboard"];
        const reasons = stage5ProductionHandoffBlockers(project, handoff, episode, episode.shots[0].id);
        expect(reasons.join(" ")).toContain("storyboardVersion");
    });

    test("镜头组未登记镜头时阻断", () => {
        const { project, episode, handoff } = fixture();
        handoff.groups[0].shotIds = [];
        const reasons = stage5ProductionHandoffBlockers(project, handoff, episode, episode.shots[0].id);
        expect(reasons.join(" ")).toContain("镜头组");
    });

    test("场景变体缺失时阻断", () => {
        const { project, episode, handoff } = fixture();
        handoff.shots[0].sceneBindings.locationVariantId = "";
        const reasons = stage5ProductionHandoffBlockers(project, handoff, episode, episode.shots[0].id);
        expect(reasons.join(" ")).toContain("sceneVariantId");
    });

    test("服装 / 道具绑定缺失时阻断", () => {
        const { project, episode, handoff } = fixture();
        handoff.shots[0].propBindings[0].propId = "";
        const reasons = stage5ProductionHandoffBlockers(project, handoff, episode, episode.shots[0].id);
        expect(reasons.join(" ")).toContain("propId");
    });

    test("交接最终状态不是 ready 时阻断", () => {
        const { project, episode, handoff } = fixture();
        handoff.finalStatus.status = "blocked";
        const reasons = stage5ProductionHandoffBlockers(project, handoff, episode, episode.shots[0].id);
        expect(reasons.join(" ")).toContain("ready");
    });

    test("镜头审核状态不是 approved 时阻断", () => {
        const { project, episode, handoff } = fixture();
        handoff.shots[0].reviewStatus = "pending";
        const reasons = stage5ProductionHandoffBlockers(project, handoff, episode, episode.shots[0].id);
        expect(reasons.join(" ")).toContain("审核状态");
    });

    test("连续性检查版本不一致时阻断", () => {
        const { project, episode, handoff } = fixture();
        handoff.continuity.latestRun = {
            id: "run-1",
            scope: { type: "episode", id: episode.id },
            storyboardVersion: 2,
            checkedAt: "2026-01-01T00:00:00.000Z",
            checkedShots: 1,
            checkedPairs: 0,
            affectedShotIds: [],
            issueIds: [],
            counts: { error: 0, warning: 0, info: 0 },
        };
        const reasons = stage5ProductionHandoffBlockers(project, handoff, episode, episode.shots[0].id);
        expect(reasons.join(" ")).toContain("连续性检查版本");
    });

    test("服装绑定缺少 outfitId 时阻断", () => {
        const { project, episode, handoff } = fixture();
        handoff.shots[0].outfitBindings[0].outfitId = "";
        const reasons = stage5ProductionHandoffBlockers(project, handoff, episode, episode.shots[0].id);
        expect(reasons.join(" ")).toContain("outfitId");
    });

    test("参考首帧缺失时阻断", () => {
        const { project, episode, handoff } = fixture();
        handoff.generation.shots[episode.shots[0].id].firstFrameRef = "";
        const result = buildStage5VideoProductionPlan({
            project,
            currentEpisode: episode,
            config: config(),
            scope: "shot",
            currentShotId: episode.shots[0].id,
            preflight: preflight(true, 1),
            accounts: [],
            handoffs: { [episode.id]: handoff },
        });
        expect(result.ready).toBe(false);
        expect(result.blockers.join(" ")).toContain("正式首帧");
    });
});

describe("Stage 5.2 五范围与多集逐集 handoff", () => {
    test("单镜头范围只生成一个目标", () => {
        const { project, handoffs } = twoEpisodeFixture();
        const episode = project.episodes[0];
        const result = buildStage5VideoProductionPlan({
            project,
            currentEpisode: episode,
            config: config(),
            scope: "shot",
            currentShotId: episode.shots[0].id,
            preflight: preflight(true, 1),
            accounts: [],
            handoffs,
        });
        expect(result.ready).toBe(true);
        expect(result.targets).toHaveLength(1);
        expect(result.targets[0].episodeId).toBe(episode.id);
    });

    test("选中镜头范围按当前集选中集合生成", () => {
        const { project, handoffs } = twoEpisodeFixture();
        const episode = project.episodes[0];
        const result = buildStage5VideoProductionPlan({
            project,
            currentEpisode: episode,
            config: config(),
            scope: "selected",
            selectedShotIds: [episode.shots[0].id],
            preflight: preflight(true, 1),
            accounts: [],
            handoffs,
        });
        expect(result.ready).toBe(true);
        expect(result.targets).toHaveLength(1);
        expect(result.targets[0].shotId).toBe(episode.shots[0].id);
    });

    test("整集范围生成当前集全部镜头", () => {
        const { project, handoffs } = twoEpisodeFixture();
        const episode = project.episodes[0];
        const result = buildStage5VideoProductionPlan({
            project,
            currentEpisode: episode,
            config: config(),
            scope: "episode",
            preflight: preflight(true, 1),
            accounts: [],
            handoffs,
        });
        expect(result.ready).toBe(true);
        expect(result.targets).toHaveLength(1);
        expect(result.targets[0].episodeId).toBe(episode.id);
    });

    test("选中集范围逐集生成并绑定各自 handoff", () => {
        const { project, handoffs } = twoEpisodeFixture();
        const result = buildStage5VideoProductionPlan({
            project,
            currentEpisode: project.episodes[0],
            config: config(),
            scope: "episodes",
            selectedEpisodeIds: project.episodes.map((episode) => episode.id),
            preflight: preflight(true, 2),
            accounts: [],
            handoffs,
        });
        expect(result.ready).toBe(true);
        expect(result.targets.map((target) => target.episodeId)).toEqual(project.episodes.map((episode) => episode.id));
        expect(result.targets.every((target) => target.handoffId.startsWith("handoff-stage52"))).toBe(true);
    });

    test("全剧范围逐集生成", () => {
        const { project, handoffs } = twoEpisodeFixture();
        const result = buildStage5VideoProductionPlan({
            project,
            currentEpisode: project.episodes[0],
            config: config(),
            scope: "series",
            preflight: preflight(true, 2),
            accounts: [],
            handoffs,
        });
        expect(result.ready).toBe(true);
        expect(result.targets).toHaveLength(2);
        expect(result.targets.map((target) => target.episodeId)).toEqual(project.episodes.map((episode) => episode.id));
    });

    test("多集任务中任一集 handoff 版本不一致时整批阻断", () => {
        const { project, handoffs } = twoEpisodeFixture();
        handoffs[project.episodes[1].id] = { ...handoffs[project.episodes[1].id], storyboardVersion: 2 };
        const result = buildStage5VideoProductionPlan({
            project,
            currentEpisode: project.episodes[0],
            config: config(),
            scope: "series",
            preflight: preflight(true, 2),
            accounts: [],
            handoffs,
        });
        expect(result.ready).toBe(false);
        expect(result.blockers.join(" ")).toContain("storyboardVersion");
    });

    test("多集任务中缺失一集 handoff 时整批阻断", () => {
        const { project, handoffs } = twoEpisodeFixture();
        delete handoffs[project.episodes[1].id];
        const result = buildStage5VideoProductionPlan({
            project,
            currentEpisode: project.episodes[0],
            config: config(),
            scope: "series",
            preflight: preflight(true, 2),
            accounts: [],
            handoffs,
        });
        expect(result.ready).toBe(false);
        expect(result.blockers.join(" ")).toContain("正式交接缺失");
    });
});

describe("Stage 5.2 任务状态、幂等与版本绑定", () => {
    const task = (status: StudioTask["status"], id = "task-1"): StudioTask => ({
        id,
        projectId: "project-test",
        kind: "video",
        shotId: "shot-test",
        status,
        params: { idempotencyKey: "key-1" },
    } as StudioTask);

    test("pending / running / unknown / cancelling 同幂等键均被视为重复提交", () => {
        for (const status of ["pending", "submitting", "queued", "running", "unknown", "interrupted", "cancelling"] as const) {
            const duplicate = stage5VideoDuplicateTask([task(status)], { projectId: "project-test", shotId: "shot-test", idempotencyKey: "key-1" });
            expect(duplicate?.id).toBe("task-1");
        }
        expect(stage5VideoDuplicateTask([task("succeeded")], { projectId: "project-test", shotId: "shot-test", idempotencyKey: "key-1" })).toBeUndefined();
    });

    test("不同镜头或不同幂等键不会被误判重复", () => {
        expect(stage5VideoDuplicateTask([task("running")], { projectId: "project-test", shotId: "shot-other", idempotencyKey: "key-1" })).toBeUndefined();
        expect(stage5VideoDuplicateTask([task("running")], { projectId: "project-test", shotId: "shot-test", idempotencyKey: "key-2" })).toBeUndefined();
    });

    test("结果只在 handoff / 分镜版本仍一致时写正式版", () => {
        expect(stage5VideoResultStillCurrent({ liveHandoffId: "handoff-1", liveStoryboardVersion: 3, sourceHandoffId: "handoff-1", sourceStoryboardVersion: 3 })).toBe(true);
        expect(stage5VideoResultStillCurrent({ liveHandoffId: "handoff-2", liveStoryboardVersion: 3, sourceHandoffId: "handoff-1", sourceStoryboardVersion: 3 })).toBe(false);
        expect(stage5VideoResultStillCurrent({ liveStoryboardVersion: 4, sourceHandoffId: "handoff-1", sourceStoryboardVersion: 3 })).toBe(false);
    });

    test("刷新后 running / submitting 标 unknown，排队未提交标 interrupted", () => {
        expect(recoverInterruptedTask(task("running")).status).toBe("unknown");
        expect(recoverInterruptedTask(task("submitting")).status).toBe("unknown");
        expect(recoverInterruptedTask(task("queued")).status).toBe("interrupted");
    });

    test("刷新后 cancelling 不被冒充为已取消；succeeded 保持成功", () => {
        expect(recoverInterruptedTask(task("cancelling")).status).toBe("cancelling");
        expect(recoverInterruptedTask(task("succeeded")).status).toBe("succeeded");
    });

    test("Mock Adapter：逐镜提交绑定 handoff，重复点击不新增远端任务", () => {
        const { project, handoffs } = twoEpisodeFixture();
        const plan = buildStage5VideoProductionPlan({
            project,
            currentEpisode: project.episodes[0],
            config: config(),
            scope: "series",
            preflight: preflight(true, 2),
            accounts: [],
            handoffs,
        });
        expect(plan.ready).toBe(true);
        const tasks: StudioTask[] = [];
        const remoteCalls: string[] = [];
        for (const target of plan.targets) {
            const key = target.signature;
            const existing = stage5VideoDuplicateTask(tasks, { projectId: project.id, shotId: target.shotId, idempotencyKey: key });
            expect(existing).toBeUndefined();
            remoteCalls.push(`${target.episodeId}:${target.shotId}`);
            tasks.push({
                id: `local-${target.shotId}`,
                projectId: project.id,
                episodeId: target.episodeId,
                kind: "video",
                shotId: target.shotId,
                status: "running",
                params: { idempotencyKey: key, handoffId: target.handoffId, storyboardVersion: String(target.storyboardVersion) },
            } as StudioTask);
        }
        expect(remoteCalls).toHaveLength(2);
        const duplicate = stage5VideoDuplicateTask(tasks, { projectId: project.id, shotId: plan.targets[0].shotId, idempotencyKey: plan.targets[0].signature });
        expect(duplicate?.id).toBe(`local-${plan.targets[0].shotId}`);
        expect(stage5VideoResultStillCurrent({
            liveHandoffId: plan.targets[0].handoffId,
            liveStoryboardVersion: plan.targets[0].storyboardVersion,
            sourceHandoffId: plan.targets[0].handoffId,
            sourceStoryboardVersion: plan.targets[0].storyboardVersion,
        })).toBe(true);
    });

    test("unknown 不自动重试", async () => {
        const result = await rerunStudioTask(task("unknown"));
        expect(result.ok).toBe(false);
        expect(result.blocked).toBe(true);
        expect(result.error).toContain("不会自动重试");
        expect(result.taskId).toBeUndefined();
    });
});

describe("Stage 5.2 用户确认与开关边界", () => {
    test("用户取消确认时不创建任何任务", async () => {
        const result = await runStage5VideoBatch({
            projectId: "project-test",
            currentEpisodeId: "episode-test",
            config: config(),
            scope: "shot",
            currentShotId: "shot-test",
            confirmed: false,
            confirmationSignature: "signature",
            plan: plan(),
        });
        expect(result.ok).toBe(false);
        expect(result.blocked).toBe(true);
        expect(result.error).toContain("用户取消确认");
        expect(result.taskIds ?? []).toHaveLength(0);
    });

    test("正式生成开关关闭时无法绕过确认提交", async () => {
        const result = await runStage5VideoBatch({
            projectId: "project-test",
            currentEpisodeId: "episode-test",
            config: config(),
            scope: "shot",
            currentShotId: "shot-test",
            confirmed: true,
            confirmationSignature: "signature",
            plan: plan(),
        });
        expect(result.ok).toBe(false);
        expect(result.error).toContain("正式视频生产开关保持关闭");
        expect(result.taskIds ?? []).toHaveLength(0);
    });
});
