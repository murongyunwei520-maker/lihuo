import { afterAll, describe, expect, test } from "bun:test";

import type { AiConfig } from "../src/stores/use-config-store";
import type { StudioProject, StudioShot } from "../src/types/studio";
import type { StudioStoryboardHandoff } from "../src/types/studio-production";

// Config and i18n modules touch browser storage when imported.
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
const {
    STAGE5_FORMAL_GENERATION_ENABLED,
    STAGE5_HANDOFF_FROZEN_NOTE,
    buildStage5AudioPreflight,
    buildStage5VideoPreflight,
    runStage5VideoPreflight,
    stage5AudioAdapterSupportsProjectAccount,
    stage5AudioParamFields,
    stage5FrozenConfigChanges,
    stage5HandoffForEpisode,
    stage5ModelMeta,
    stage5ScopeEpisodes,
    stage5ScopeLabel,
    stage5ScopeTargets,
    stage5TaskBoundaryNote,
    stage5VideoEffectiveParamValues,
    stage5VideoParamFields,
    stage5VideoParamValues,
    stage5VideoPreviewPlan,
    stage5VideoRequestOptions,
} = await import("../src/lib/studio/stage5-workbench");

const VIDEO_CHANNEL = "test-video";
const AUDIO_CHANNEL = "test-audio";
const VIDEO_MODEL = "video-a";
const AUDIO_MODEL = "audio-a";

function testConfig(overrides: Partial<AiConfig> = {}): AiConfig {
    return {
        ...defaultConfig,
        channelMode: "local",
        videoModel: `${VIDEO_CHANNEL}::${VIDEO_MODEL}`,
        audioModel: `${AUDIO_CHANNEL}::${AUDIO_MODEL}`,
        channels: [
            {
                id: VIDEO_CHANNEL,
                name: "Test Video",
                baseUrl: "https://video.example.com",
                apiKey: "test-key",
                apiFormat: "openai",
                models: [{ name: VIDEO_MODEL, capability: "video" }],
            },
            {
                id: AUDIO_CHANNEL,
                name: "Test Audio",
                baseUrl: "https://audio.example.com",
                apiKey: "test-key",
                apiFormat: "openai",
                models: [{ name: AUDIO_MODEL, capability: "audio" }],
            },
        ],
        ...overrides,
    };
}

function testShot(episodeId: string): StudioShot {
    return {
        ...defaultShot(episodeId, "scene-test", "01"),
        sceneName: "测试场景",
        description: "一个人推门进入雨夜的老宅",
        action: "推门，停步，抬头",
        videoPrompt: "雨夜，慢推镜头，人物停在门口",
        imageRef: "media/first-frame.png",
        seconds: 6,
        line: "你还知道回来？",
        speaker: "沈夫人",
        narration: "雨声压住了她的后半句话。",
        ambience: "雨声",
        sfx: "门轴声",
    };
}

function testProject(config: AiConfig): { project: StudioProject; shot: StudioShot } {
    const project = createStudioProject({
        title: "Stage 5 测试项目",
        episodeCount: 1,
        settings: {
            videoModel: `${VIDEO_CHANNEL}::${VIDEO_MODEL}`,
            audioModel: `${AUDIO_CHANNEL}::${AUDIO_MODEL}`,
            videoAccountId: "",
            narratorVoice: "alloy",
        },
    });
    project.modelProfiles.version = 1;
    project.modelProfiles.selected.video = { channelId: VIDEO_CHANNEL, modelId: VIDEO_MODEL };
    project.modelProfiles.selected.audio = { channelId: AUDIO_CHANNEL, modelId: AUDIO_MODEL };
    project.modelProfiles.paramsByKey[`video::${VIDEO_CHANNEL}::${VIDEO_MODEL}`] = { generate_audio: true, watermark: false };
    project.modelProfiles.paramsByKey[`audio::${AUDIO_CHANNEL}::${AUDIO_MODEL}`] = { audioFormat: "wav", audioSpeed: 1.25, audioInstructions: "压低声音" };
    const shot = testShot(project.episodes[0].id);
    project.episodes[0].shots = [shot];
    const character = createAsset("character", "沈夫人");
    character.voiceId = "alloy";
    character.role = "主角";
    project.assets = [character];
    project.settings.narratorVoice = "alloy";
    return { project, shot };
}

function builtinProject(provider: "doubao" | "dola"): StudioProject {
    const channel = provider === "doubao" ? "builtin-doubao" : "builtin-dola";
    const project = createStudioProject({
        title: "内置账号测试",
        episodeCount: 1,
        settings: { videoModel: `${channel}::Seedance 2.5`, videoAccountId: "account-1" },
    });
    project.modelProfiles.selected.video = { channelId: channel, modelId: "Seedance 2.5" };
    project.episodes[0].shots = [testShot(project.episodes[0].id)];
    return project;
}

function account(provider: "doubao" | "dola", loggedIn: boolean | null, quotaBlock?: { capability: string; message: string }) {
    return {
        id: "account-1",
        name: provider === "doubao" ? "豆包账号" : "Dola 账号",
        provider,
        providerName: provider === "doubao" ? "豆包" : "Dola",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastLoginAt: null,
        state: {
            busy: false,
            loginRunning: false,
            loggedIn,
            checkedAt: "2026-01-01T00:00:00.000Z",
            models: null,
            capabilities: null,
            error: null,
            quotaBlock: quotaBlock ?? null,
            quotaBlocks: quotaBlock ? [quotaBlock] : [],
        },
    };
}

function fakeHandoff(shot: StudioShot): StudioStoryboardHandoff {
    return {
        id: "handoff-test",
        projectId: "project-test",
        episodeId: shot.episodeId,
        episodeNumber: 1,
        storyboardVersion: 1,
        contentHash: "hash",
        storyboardSnapshotId: "snapshot",
        createdAt: "2026-01-01T00:00:00.000Z",
        reviewUpdatedAt: "2026-01-01T00:00:00.000Z",
        finalStatus: { status: "ready", contentHash: "hash", storyboardVersion: 1, storyboardSnapshotId: "snapshot", reviewUpdatedAt: "2026-01-01T00:00:00.000Z", counts: { total: 1, approved: 1, pending: 0, needs_revision: 0, rejected: 0, skipped: 0 }, checks: [], blockingReasons: [], checkedAt: "2026-01-01T00:00:00.000Z" },
        shots: [{ shotId: shot.id, shotNumber: 1, duration: 9, dialogue: [], voiceOver: "" }],
        groups: [],
        scenes: [],
        assets: [],
        continuity: { latestRun: undefined, blocking: false },
        generation: {
            settings: {},
            visualStyle: {},
            shots: {
                [shot.id]: {
                    promptVersion: "pv-test",
                    prompt: "交接冻结的提示词",
                    imagePrompt: "画面提示词",
                    duration: 9,
                    modelParams: { videoRatio: "9:16", videoSeconds: "9", videoQuality: "1080P" },
                    referenceRefs: ["media/first-frame.png"],
                    firstFrameRef: "media/first-frame.png",
                    lastFrameRef: "",
                },
            },
        },
    } as unknown as StudioStoryboardHandoff;
}

function frozenHandoff(project: StudioProject, shot: StudioShot): StudioStoryboardHandoff {
    const handoff = fakeHandoff(shot);
    handoff.generation!.settings = Object.fromEntries(Object.entries(project.settings).map(([key, value]) => [key, String(value ?? "")]));
    handoff.generation!.visualStyle = Object.fromEntries(Object.entries(project.visualStyle).map(([key, value]) => [key, String(value ?? "")]));
    return handoff;
}

function twoEpisodeProject() {
    const project = createStudioProject({
        title: "Stage 5.1 多集测试",
        episodeCount: 2,
        settings: { videoModel: `${VIDEO_CHANNEL}::${VIDEO_MODEL}`, audioModel: `${AUDIO_CHANNEL}::${AUDIO_MODEL}`, narratorVoice: "alloy" },
    });
    project.modelProfiles.version = 1;
    project.modelProfiles.selected.video = { channelId: VIDEO_CHANNEL, modelId: VIDEO_MODEL };
    project.modelProfiles.selected.audio = { channelId: AUDIO_CHANNEL, modelId: AUDIO_MODEL };
    const shots = project.episodes.map((episode, index) => {
        const shot = testShot(episode.id);
        shot.line = index === 1 ? "" : `第 ${index + 1} 集对白`;
        shot.speaker = index === 1 ? "" : "沈夫人";
        shot.narration = `第 ${index + 1} 集旁白`;
        episode.shots = [shot];
        return shot;
    });
    const character = createAsset("character", "沈夫人");
    character.voiceId = "alloy";
    project.assets = [character];
    return { project, shots };
}

function builtinAudioProject(provider: "doubao" | "dola", accountId: string) {
    const project = createStudioProject({
        title: "Stage 5.1 内置音频测试",
        episodeCount: 1,
        settings: { audioModel: `builtin-${provider}::Audio ${provider}`, videoAccountId: accountId, narratorVoice: "alloy" },
    });
    const channel = `builtin-${provider}`;
    project.modelProfiles.version = 1;
    project.modelProfiles.selected.audio = { channelId: channel, modelId: `Audio ${provider}` };
    project.episodes[0].shots = [testShot(project.episodes[0].id)];
    const character = createAsset("character", "沈夫人");
    character.voiceId = "alloy";
    project.assets = [character];
    return project;
}

describe("Stage 5 模型与参数隔离", () => {
    test("视频参数只展示模型 Schema 声明的字段", () => {
        const generic = stage5VideoParamFields(`${VIDEO_CHANNEL}::${VIDEO_MODEL}`);
        expect(generic.map((field) => field.key)).toEqual(["generate_audio", "watermark"]);
        expect(generic.some((field) => field.key === "ratio")).toBe(false);
        expect(generic.some((field) => field.key === "duration")).toBe(false);

        const builtin = stage5VideoParamFields("builtin-doubao::Seedance 2.5");
        expect(builtin.map((field) => field.key)).toEqual(["ratio", "duration"]);
        expect(builtin.find((field) => field.key === "duration")?.min).toBe(4);
        expect(builtin.find((field) => field.key === "duration")?.max).toBe(15);
    });

    test("模型切换读取各自 capability::channel::model 参数，不把旧模型参数映射给新模型", () => {
        const config = testConfig();
        const project = createStudioProject({ title: "参数隔离" });
        project.modelProfiles.selected.video = { channelId: VIDEO_CHANNEL, modelId: VIDEO_MODEL };
        project.modelProfiles.paramsByKey[`video::${VIDEO_CHANNEL}::${VIDEO_MODEL}`] = { generate_audio: true };
        project.modelProfiles.selected.video = { channelId: "other", modelId: "video-b" };
        project.modelProfiles.paramsByKey["video::other::video-b"] = { watermark: true };

        const fields = stage5VideoParamFields("other::video-b");
        const values = stage5VideoParamValues(project, "other::video-b", fields);
        expect(values.generate_audio).toBe(false);
        expect(values.watermark).toBe(true);
    });

    test("不支持的比例 / 时长不会进入通用渠道视频计划", () => {
        const config = testConfig();
        const { project, shot } = testProject(config);
        const values = stage5VideoParamValues(project, `${VIDEO_CHANNEL}::${VIDEO_MODEL}`, stage5VideoParamFields(`${VIDEO_CHANNEL}::${VIDEO_MODEL}`));
        const plan = stage5VideoPreviewPlan({
            project,
            episode: project.episodes[0],
            shot,
            model: `${VIDEO_CHANNEL}::${VIDEO_MODEL}`,
            values,
            fields: stage5VideoParamFields(`${VIDEO_CHANNEL}::${VIDEO_MODEL}`),
        });
        expect(plan.params.ratio).toBeUndefined();
        expect(plan.params.seconds).toBe("6");
        expect(plan.blocked).toBe("");
    });

    test("有效交接优先使用冻结的比例、时长、首尾帧和提示词", () => {
        const config = testConfig();
        const { project, shot } = testProject(config);
        const handoff = fakeHandoff(shot);
        const values = { generate_audio: false, watermark: false };
        const plan = stage5VideoPreviewPlan({
            project,
            episode: project.episodes[0],
            shot,
            model: `${VIDEO_CHANNEL}::${VIDEO_MODEL}`,
            values,
            fields: stage5VideoParamFields(`${VIDEO_CHANNEL}::${VIDEO_MODEL}`),
            handoff,
        });
        expect(plan.prompt).toBe("交接冻结的提示词");
        expect(plan.seconds).toBe(9);
        expect(plan.ratio).toBe("9:16");
    });
});

describe("Stage 5 模型/账号/额度预检", () => {
    test("模型和渠道从真实注册表读取", () => {
        const config = testConfig();
        const meta = stage5ModelMeta(config, "video", `${VIDEO_CHANNEL}::${VIDEO_MODEL}`);
        expect(meta.registered).toBe(true);
        expect(meta.ready).toBe(true);
        expect(meta.channelName).toBe("Test Video");
        expect(meta.accountPool).toContain("渠道凭证");
    });

    test("豆包与 Dola 账号池不混用", () => {
        const config = testConfig();
        const doubao = stage5ModelMeta(config, "video", "builtin-doubao::Seedance 2.5");
        const dola = stage5ModelMeta(config, "video", "builtin-dola::Seedance 2.5");
        expect(doubao.builtinProvider).toBe("doubao");
        expect(doubao.accountPool).toContain("豆包");
        expect(dola.builtinProvider).toBe("dola");
        expect(dola.accountPool).toContain("Dola");
        expect(doubao.accountPool).not.toBe(dola.accountPool);
    });

    test("内置模型未绑定项目账号时阻断，不继承全局账号", async () => {
        const config = testConfig();
        const project = builtinProject("doubao");
        project.settings.videoAccountId = "";
        const result = await buildStage5VideoPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            accounts: [],
        });
        const check = result.checks.find((item) => item.key === "account");
        expect(check?.status).toBe("block");
        expect(check?.message).toContain("不会继承全局账号");
    });

    test("全局 cloud 模式不误判项目内置桥接模型为渠道不可用", async () => {
        const config = testConfig({ channelMode: "cloud" });
        const project = builtinProject("doubao");
        const result = await buildStage5VideoPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            accounts: [account("doubao", true)],
        });
        expect(result.checks.find((item) => item.key === "channel")?.status).toBe("pass");
        expect(result.checks.find((item) => item.key === "account")?.status).toBe("pass");
        expect(result.checks.find((item) => item.key === "login")?.status).toBe("pass");
        expect(result.checks.find((item) => item.key === "quota")?.status).toBe("warn");
    });

    test("项目账号未登录时阻断，并显示未登录原因", async () => {
        const config = testConfig();
        const project = builtinProject("doubao");
        const result = await buildStage5VideoPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            accounts: [account("doubao", false)],
        });
        expect(result.checks.find((item) => item.key === "login")?.status).toBe("block");
        expect(result.checks.find((item) => item.key === "login")?.message).toContain("未登录");
        expect(result.checks.find((item) => item.key === "quota")?.status).toBe("warn");
        expect(result.checks.find((item) => item.key === "quota")?.message).toContain("未知");
    });

    test("额度未知只显示未知，不显示充足", async () => {
        const config = testConfig();
        const project = builtinProject("doubao");
        const result = await buildStage5VideoPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            accounts: [account("doubao", true)],
        });
        const quota = result.checks.find((item) => item.key === "quota");
        expect(quota?.status).toBe("warn");
        expect(quota?.message).toContain("未知");
        expect(quota?.message).not.toContain("额度充足");
    });

    test("账号额度明确受限时阻断视频任务", async () => {
        const config = testConfig();
        const project = builtinProject("doubao");
        const result = await buildStage5VideoPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            accounts: [account("doubao", true, { capability: "video", message: "视频额度已用尽" })],
        });
        expect(result.checks.find((item) => item.key === "quota")?.status).toBe("block");
        expect(result.checks.find((item) => item.key === "quota")?.message).toContain("视频额度已用尽");
    });
});

describe("Stage 5 handoff、审核和范围准入", () => {
    test("没有选择模型时不展示任何伪造的视频参数", () => {
        expect(stage5VideoParamFields(undefined)).toEqual([]);
        expect(stage5VideoParamFields("")).toEqual([]);
    });

    test("没有正式 handoff 时生成预检被阻断", async () => {
        const config = testConfig();
        const { project, shot } = testProject(config);
        const result = await runStage5VideoPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: shot.id,
            accounts: [],
            resolveMedia: async () => "blob:media",
        });
        expect(result.ready).toBe(false);
        expect(result.checks.find((item) => item.key === "handoff")?.status).toBe("block");
        expect(result.checks.find((item) => item.key === "handoff_version")?.status).toBe("block");
        expect(result.checks.find((item) => item.key === "continuity")?.status).toBe("block");
    });

    test("审核未通过时单独阻断", async () => {
        const config = testConfig();
        const { project, shot } = testProject(config);
        const result = await runStage5VideoPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: shot.id,
            accounts: [],
            resolveMedia: async () => "blob:media",
        });
        expect(result.checks.find((item) => item.key === "review")?.status).toBe("block");
    });

    test("stale handoff 时预检阻断，即使已有旧交接对象", async () => {
        const config = testConfig();
        const { project, shot } = testProject(config);
        const episode = project.episodes[0];
        episode.production!.storyboard = {
            id: "storyboard-test",
            episodeId: episode.id,
            episodeNumber: 1,
            sourceScriptId: "script-test",
            sourceScriptVersion: 1,
            sourceEpisodePlanId: "plan-test",
            sourceBlueprintVersion: 1,
            sourceHandoffId: "source-handoff",
            storyboardVersion: 1,
            status: "draft",
            groups: [],
            shots: [],
            checks: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        } as never;
        episode.production!.storyboardHandoff = fakeHandoff(shot);
        const gate = stage5HandoffForEpisode(project, episode);
        expect(gate.status).toBe("stale");
        const result = await buildStage5VideoPreflight({
            project,
            currentEpisode: episode,
            config,
            scope: "shot",
            currentShotId: shot.id,
            accounts: [],
        });
        expect(result.ready).toBe(false);
        expect(result.checks.find((item) => item.key === "handoff")?.message).toContain("没有有效交接");
    });

    test("旧 legacy 项目进入 legacy_readonly，不能绕过正式 handoff", () => {
        const project = createStudioProject({ title: "旧项目", episodeCount: 1 });
        project.legacySequenceId = "legacy-1";
        project.currentStep = "script";
        const episode = project.episodes[0];
        const gate = stage5HandoffForEpisode(project, episode);
        expect(gate.status).toBe("legacy_readonly");
        expect(gate.reasons.join(" ")).toContain("旧版项目");
    });

    test("参考图不可访问时阻断", async () => {
        const config = testConfig();
        const { project, shot } = testProject(config);
        const result = await runStage5VideoPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: shot.id,
            accounts: [],
            resolveMedia: async () => "",
        });
        expect(result.checks.find((item) => item.key === "references")?.status).toBe("block");
        expect(result.checks.find((item) => item.key === "references")?.message).toContain("无法读取");
    });

    test("预检准备数量按真实范围计算，选中范围为 0 时阻断", async () => {
        const config = testConfig();
        const { project, shot } = testProject(config);
        expect(stage5ScopeTargets({ project, currentEpisode: project.episodes[0], scope: "shot", currentShotId: shot.id })).toHaveLength(1);
        expect(stage5ScopeTargets({ project, currentEpisode: project.episodes[0], scope: "selected", selectedShotIds: [] })).toHaveLength(0);
        expect(stage5ScopeTargets({ project, currentEpisode: project.episodes[0], scope: "episode" })).toHaveLength(1);
        expect(stage5ScopeTargets({ project, currentEpisode: project.episodes[0], scope: "series" })).toHaveLength(1);

        const result = await buildStage5VideoPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "selected",
            selectedShotIds: [],
            accounts: [],
        });
        expect(result.expectedCount).toBe(0);
        expect(result.checks.find((item) => item.key === "params")?.status).toBe("block");
    });
});

describe("Stage 5 声音独立配置与任务状态边界", () => {
    test("音频参数按音频模型 Schema 展示，不与视频参数混用", () => {
        const config = testConfig();
        const meta = stage5ModelMeta(config, "audio", `${AUDIO_CHANNEL}::${AUDIO_MODEL}`);
        expect(meta.registered).toBe(true);
        const fields = stage5AudioParamFields(meta);
        expect(fields.map((field) => field.key)).toEqual(["audioFormat", "audioSpeed", "audioInstructions"]);
        expect(fields.some((field) => field.key === "ratio")).toBe(false);
        expect(fields.some((field) => field.key === "duration")).toBe(false);
    });

    test("Gemini 音频渠道不展示不支持的语音字段", () => {
        const config = testConfig({
            channels: [
                {
                    id: AUDIO_CHANNEL,
                    name: "Gemini Audio",
                    baseUrl: "https://audio.example.com",
                    apiKey: "test-key",
                    apiFormat: "gemini",
                    models: [{ name: AUDIO_MODEL, capability: "audio" }],
                },
            ],
        });
        const meta = stage5ModelMeta(config, "audio", `${AUDIO_CHANNEL}::${AUDIO_MODEL}`);
        expect(stage5AudioParamFields(meta)).toHaveLength(0);
    });

    test("声音预检独立检查文本与音色；音效没有生成模型时不伪造通过", () => {
        const config = testConfig();
        const { project } = testProject(config);
        const dialogue = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            kind: "dialogue",
        });
        expect(dialogue.checks.find((item) => item.key === "audio_text")?.status).toBe("pass");
        expect(dialogue.checks.find((item) => item.key === "handoff")?.status).toBe("block");
        expect(dialogue.ready).toBe(false);

        const emptyScope = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "selected",
            selectedShotIds: [],
            kind: "dialogue",
        });
        expect(emptyScope.checks.find((item) => item.key === "audio_text")?.status).toBe("block");
        expect(emptyScope.checks.find((item) => item.key === "audio_text")?.message).toContain("没有当前音频类型");

        const sfx = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            kind: "sfx",
        });
        const sfxCheck = sfx.checks.find((item) => item.key === "audio_text");
        expect(sfxCheck?.status).toBe("block");
        expect(sfxCheck?.message).toContain("音效生成模型尚未接入");
    });

    test("unknown / interrupted / cancelling 不产生自动重试或远端成功提示", () => {
        expect(stage5TaskBoundaryNote({ status: "unknown" })).toContain("不会自动重试");
        expect(stage5TaskBoundaryNote({ status: "interrupted" })).toContain("不等于远端任务未提交");
        expect(stage5TaskBoundaryNote({ status: "cancelling", remoteConfirmed: false })).toContain("不能当作远端取消成功");
        expect(stage5TaskBoundaryNote({ status: "cancelled", cancelMethod: "local_abort" })).toContain("需要人工核对");
    });

    test("Stage 5 正式生成开关保持关闭", () => {
        expect(STAGE5_FORMAL_GENERATION_ENABLED).toBe(false);
    });
});

describe("Stage 5.1 音频账号隔离、范围与冻结配置", () => {
    test("内置豆包音频没有项目账号时阻断，即使全局账号池存在也不继承", () => {
        const config = testConfig();
        const project = builtinAudioProject("doubao", "");
        const preflight = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            kind: "dialogue",
            accounts: [account("doubao", true)],
        });
        expect(preflight.checks.find((item) => item.key === "account")?.status).toBe("block");
        expect(preflight.checks.find((item) => item.key === "account")?.message).toContain("不会继承全局账号");
        expect(preflight.checks.find((item) => item.key === "login")?.status).toBe("block");
        expect(preflight.checks.find((item) => item.key === "quota")?.status).toBe("block");
        expect(preflight.checks.find((item) => item.key === "audio_adapter")?.status).toBe("block");
    });

    test("Dola 音频模型不能使用豆包项目账号，账套不混用", () => {
        const config = testConfig();
        const project = builtinAudioProject("dola", "account-1");
        const preflight = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            kind: "dialogue",
            accounts: [account("doubao", true)],
        });
        const accountCheck = preflight.checks.find((item) => item.key === "account");
        expect(accountCheck?.status).toBe("block");
        expect(accountCheck?.message).toContain("不一致");
    });

    test("账号缺少站点归属时阻断，不把未知当作正确账号池", () => {
        const config = testConfig();
        const project = builtinAudioProject("doubao", "account-1");
        const preflight = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            kind: "dialogue",
            accounts: [{ ...account("doubao", true), provider: undefined } as never],
        });
        const accountCheck = preflight.checks.find((item) => item.key === "account");
        expect(accountCheck?.status).toBe("block");
        expect(accountCheck?.message).toContain("缺少站点归属");
    });

    test("登录状态未知时阻断，未知不能当成已登录", () => {
        const config = testConfig();
        const project = builtinAudioProject("doubao", "account-1");
        const preflight = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            kind: "dialogue",
            accounts: [account("doubao", null)],
        });
        expect(preflight.checks.find((item) => item.key === "login")?.status).toBe("block");
        expect(preflight.checks.find((item) => item.key === "login")?.message).toContain("登录状态未知");
    });

    test("音频额度未知只显示未知，不显示额度充足", () => {
        const config = testConfig();
        const project = builtinAudioProject("doubao", "account-1");
        const preflight = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            kind: "dialogue",
            accounts: [account("doubao", true)],
        });
        const quota = preflight.checks.find((item) => item.key === "quota");
        expect(quota?.status).toBe("warn");
        expect(quota?.message).toContain("未知");
        expect(preflight.warnings.join("；")).toContain("额度状态未知");
    });

    test("普通 API 音频模型不读取浏览器豆包 / Dola 账号池", () => {
        const config = testConfig();
        const { project } = testProject(config);
        const preflight = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "shot",
            currentShotId: project.episodes[0].shots[0].id,
            kind: "dialogue",
            accounts: [account("doubao", true)],
        });
        const accountCheck = preflight.checks.find((item) => item.key === "account");
        expect(accountCheck?.status).toBe("pass");
        expect(accountCheck?.message).toContain("渠道模型");
    });

    test("内置音频 Adapter 明确阻断正式生产；普通 API 渠道可用", () => {
        expect(stage5AudioAdapterSupportsProjectAccount("builtin-doubao::Audio doubao")).toBe(false);
        expect(stage5AudioAdapterSupportsProjectAccount("builtin-dola::Audio dola")).toBe(false);
        expect(stage5AudioAdapterSupportsProjectAccount(`${AUDIO_CHANNEL}::${AUDIO_MODEL}`)).toBe(true);
    });

    test("声音选中集与全剧范围按分集展开，任务数等于有效音频镜头数", () => {
        const config = testConfig();
        const { project } = twoEpisodeProject();
        project.episodes[1].shots[0].line = "第二集对白";
        project.episodes[1].shots[0].speaker = "沈夫人";
        const episodes = project.episodes.map((item) => item.id);
        const selected = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "episodes",
            selectedEpisodeIds: episodes,
            kind: "dialogue",
        });
        expect(selected.expectedCount).toBe(2);
        expect(selected.scopeLabel).toContain("2 集");
        expect(selected.checks.find((item) => item.key === "handoff")?.message).toContain("2 集");

        const series = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "series",
            kind: "dialogue",
        });
        expect(series.expectedCount).toBe(2);
        expect(series.scopeLabel).toContain("全剧 · 2 集");

        const oneEpisode = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "episodes",
            selectedEpisodeIds: [project.episodes[1].id],
            kind: "dialogue",
        });
        expect(oneEpisode.expectedCount).toBe(1);
        expect(oneEpisode.scopeLabel).toContain("选中集 · 1 集");
        expect(oneEpisode.checks.find((item) => item.key === "handoff")?.message).toContain("1 集");
        expect(stage5ScopeEpisodes({ project, currentEpisode: project.episodes[0], scope: "episodes", selectedEpisodeIds: [project.episodes[1].id] })).toHaveLength(1);
    });

    test("缺少音色的镜头不计入可生成任务数", () => {
        const config = testConfig();
        const { project } = twoEpisodeProject();
        project.assets[0].voiceId = "";
        const preflight = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "episodes",
            selectedEpisodeIds: project.episodes.map((item) => item.id),
            kind: "dialogue",
        });
        expect(preflight.expectedCount).toBe(0);
        expect(preflight.checks.find((item) => item.key === "audio_text")?.status).toBe("block");
        expect(preflight.checks.find((item) => item.key === "scope")?.status).toBe("block");
    });

    test("任意选中集没有对应音频内容时阻断整段范围，不默认其他集通过", () => {
        const config = testConfig();
        const { project } = twoEpisodeProject();
        const preflight = buildStage5AudioPreflight({
            project,
            currentEpisode: project.episodes[0],
            config,
            scope: "episodes",
            selectedEpisodeIds: project.episodes.map((item) => item.id),
            kind: "dialogue",
        });
        const coverage = preflight.checks.find((item) => item.key === "audio_scope");
        expect(coverage?.status).toBe("block");
        expect(coverage?.message).toContain("第 2 集");
        expect(preflight.expectedCount).toBe(1);
    });

    test("修改 4F 冻结字段会返回具体 stale 原因，并提示回第四步重新交接", () => {
        const config = testConfig();
        const { project, shot } = testProject(config);
        const handoff = frozenHandoff(project, shot);
        expect(stage5FrozenConfigChanges(project, handoff)).toEqual([]);
        project.settings.videoModel = "other::video-b";
        project.settings.audioModel = "other::audio-b";
        const changes = stage5FrozenConfigChanges(project, handoff);
        expect(changes).toContain("视频模型");
        expect(changes).toContain("音频模型");
        expect(STAGE5_HANDOFF_FROZEN_NOTE).toContain("不会静默重写");
        expect(STAGE5_HANDOFF_FROZEN_NOTE).toContain("重新生成并确认交接");
    });

    test("第五步冻结参数与预览计划一致，通用开关只按 Schema 声明提交", () => {
        const config = testConfig();
        const project = builtinProject("doubao");
        const shot = project.episodes[0].shots[0];
        const option = "builtin-doubao::Seedance 2.5";
        const fields = stage5VideoParamFields(option);
        const handoff = fakeHandoff(shot);
        const values = stage5VideoEffectiveParamValues({ project, option, fields, shot, handoff });
        expect(values.ratio).toBe("9:16");
        expect(values.duration).toBe(9);
        const plan = stage5VideoPreviewPlan({
            project,
            episode: project.episodes[0],
            shot,
            model: option,
            values,
            fields,
            handoff,
        });
        expect(plan.ratio).toBe("9:16");
        expect(plan.seconds).toBe(9);

        const genericFields = stage5VideoParamFields(`${VIDEO_CHANNEL}::${VIDEO_MODEL}`);
        const requestOptions = stage5VideoRequestOptions(genericFields, { generate_audio: true, watermark: false });
        expect(requestOptions.videoGenerateAudio).toBe("true");
        expect(requestOptions.videoWatermark).toBe("false");
        expect(stage5VideoRequestOptions([{ key: "unsupported", label: "不支持", type: "boolean", defaultValue: false, group: "高级参数" }], { unsupported: true })).toEqual({});
    });

    test("实际音频动作在无正式 handoff 时不创建任务", async () => {
        const config = testConfig();
        const { project, shot } = testProject(config);
        project.flowConfirmations = { assetsConfirmedAt: new Date().toISOString() };
        const { useStudioStore } = await import("../src/stores/use-studio-store");
        const { runShotAudio } = await import("../src/lib/studio/actions");
        useStudioStore.setState({ projects: [project] });
        const result = await runShotAudio(project.id, project.episodes[0].id, shot.id, "audio");
        expect(result.ok).toBe(false);
        expect(result.blocked).toBe(true);
        expect(result.taskId).toBeUndefined();
        expect(result.error).toContain("第五步门禁未通过");
    });

    test("实际视频动作在无正式 handoff 时不创建任务", async () => {
        const config = testConfig();
        const { project, shot } = testProject(config);
        const { useStudioStore } = await import("../src/stores/use-studio-store");
        const { runShotVideo } = await import("../src/lib/studio/actions");
        useStudioStore.setState({ projects: [project] });
        const result = await runShotVideo(project.id, project.episodes[0].id, shot.id);
        expect(result.ok).toBe(false);
        expect(result.blocked).toBe(true);
        expect(result.taskId).toBeUndefined();
    });
});
