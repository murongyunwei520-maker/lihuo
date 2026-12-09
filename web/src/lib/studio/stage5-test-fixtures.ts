// Stage 5.2.4 测试夹具：全部为本地虚构数据，不读取真实 Cookie / Token / 账号。
import assert from "node:assert/strict";

import { createStudioProject } from "./factory";
import { createStoryboardSnapshot } from "./storyboard-snapshots";
import { normalizeEpisodeProduction } from "./production-workspace";
import { createEmptyStoryboardReview, planStoryboardReviewStatus } from "./review-engine";
import { createStoryboardPreviewRecord, planStoryboardPreviewGeneration } from "./storyboard-preview";
import { buildStoryboardFinalStatus, buildStoryboardHandoff, buildStoryboardHandoffGate } from "./stage4f-handoff";
import { buildStage5VideoProductionPlan } from "./stage5-production";
import type { Stage5VideoProductionPlan } from "./stage5-production";
import type { Stage5Preflight, Stage5Scope } from "./stage5-workbench";
import { useStudioStore } from "@/stores/use-studio-store";
import { useStudioTasks } from "@/stores/use-studio-tasks";
import type { AiConfig } from "@/stores/use-config-store";
import type { StudioAsset, StudioProject, StudioShot } from "@/types/studio";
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
import type { DoubaoAccount, DoubaoVideoCapsSnapshot } from "@/services/api/doubao-bridge";

export const fixtureNow = "2026-11-28T12:00:00.000Z";
export const fixtureProjectId = "proj-stage524";
export const fixtureEpisodeId = "ep-stage524";
export const fixtureAccountId = "account-doubao-01";
export const fixtureShotIds = ["shot-stage524-01", "shot-stage524-02", "shot-stage524-03"];

export function fixtureCaps(overrides: Record<string, unknown> = {}): DoubaoVideoCapsSnapshot {
    return {
        caps: {
            capability: "视频生成",
            model: { current: "Seedance 2.0 Mini", options: ["Seedance 2.5", "Seedance 2.0 Mini"] },
            ratio: { current: "自动", options: ["自动", "16:9", "9:16"] },
            duration: { current: 10, min: 4, max: 15 },
            resolution: { current: null, options: [], supported: false },
            readAt: fixtureNow,
            ...overrides,
        } as never,
        cached: false,
        stale: false,
        source: "live",
        fetchedAt: fixtureNow,
    };
}

export function fixtureStaleCaps(): DoubaoVideoCapsSnapshot {
    return { ...fixtureCaps(), cached: true, stale: true, source: "stale-cache", error: "Stage 5.2.4 失败注入" };
}

export function fixtureAccount(overrides: Partial<DoubaoAccount> = {}): DoubaoAccount {
    return {
        id: fixtureAccountId,
        name: "豆包测试账号",
        provider: "doubao",
        providerName: "豆包",
        state: { loggedIn: true, quotaBlocks: [] },
        ...overrides,
    } as DoubaoAccount;
}

function productionShot(shotId: string, shotNumber: number): StudioProductionShot {
    return {
        shotId,
        episodeId: fixtureEpisodeId,
        sceneId: "scene-a",
        shotGroupId: "group-a",
        shotNumber,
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
        imagePrompt: `码头夜景，林舟递出铜钥匙 ${shotNumber}`,
        videoPrompt: "林舟递出铜钥匙，镜头固定",
        keyframeRefs: [],
        status: "draft",
        version: 1,
        locked: false,
        createdAt: fixtureNow,
        updatedAt: fixtureNow,
    };
}

function board(shotIds: string[]): StudioStoryboardDocument {
    return {
        id: "storyboard-stage524",
        episodeId: fixtureEpisodeId,
        episodeNumber: 1,
        sourceScriptId: "script-stage524",
        sourceScriptVersion: 1,
        sourceEpisodePlanId: "plan-stage524",
        sourceBlueprintVersion: 1,
        sourceHandoffId: "handoff-source",
        storyboardVersion: 5,
        status: "draft",
        groups: [{
            shotGroupId: "group-a",
            episodeId: fixtureEpisodeId,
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
            shotIds,
            reviewedByUser: false,
            createdAt: fixtureNow,
            updatedAt: fixtureNow,
        }],
        shots: shotIds.map((id, index) => productionShot(id, index + 1)),
        checks: [],
        sourceSceneVersions: { "scene-a": 1 },
        createdAt: fixtureNow,
        updatedAt: fixtureNow,
    };
}

function script(shotCount: number): StudioScriptDocument {
    const totalSeconds = 10 * shotCount;
    return {
        id: "script-stage524",
        episodeId: fixtureEpisodeId,
        episodeNumber: 1,
        title: "第一集",
        logline: "林舟接过钥匙",
        synopsis: "码头夜雾中交接钥匙。",
        durationTarget: totalSeconds,
        durationEstimate: { dialogueSeconds: 0, actionSeconds: totalSeconds, transitionSeconds: 0, pauseSeconds: 0, environmentSeconds: 0, totalSeconds, deltaSeconds: 0, note: "" },
        sourceEpisodePlanId: "plan-stage524",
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
            createdAt: fixtureNow,
            updatedAt: fixtureNow,
        }],
        characterBindings: [{ characterId: "char-a", name: "林舟", role: "引航员", costume: "深灰风衣", look: "", sceneIds: ["scene-a"] }],
        locationBindings: [{ locationId: "loc-a", name: "码头", variantId: "variant-night", timeOfDay: "夜", weather: "雾", description: "", sceneIds: ["scene-a"] }],
        propBindings: [{ propId: "prop-key", name: "铜钥匙", holderCharacterId: "char-a", locationId: "loc-a", state: "发热", important: true, sceneIds: ["scene-a"] }],
        sourceReferences: {} as never,
        continuityDependencies: [],
        adaptationChanges: [],
        createdAt: fixtureNow,
        updatedAt: fixtureNow,
    } as unknown as StudioScriptDocument;
}

function projectAsset(id: string, kind: StudioAsset["kind"], name: string): StudioAsset {
    return { id, kind, name, role: "", description: "", age: "", face: "", hair: "", body: "", costume: "", layout: "", environment: "", timeOfDay: "", weather: "", lighting: "", material: "", officialRef: `media/${id}.png`, versions: [], createdAt: fixtureNow, updatedAt: fixtureNow };
}

function assets(): StudioAsset[] {
    return [
        projectAsset("char-a", "character", "林舟"),
        projectAsset("outfit-a", "costume", "深灰风衣"),
        projectAsset("loc-a", "scene", "码头"),
        projectAsset("prop-key", "prop", "铜钥匙"),
    ];
}

function continuityRun(version: number, shotCount: number): StudioContinuityRun {
    return {
        id: "continuity-stage524",
        scope: { type: "episode" },
        storyboardVersion: version,
        checkedAt: fixtureNow,
        checkedShots: shotCount,
        checkedPairs: 0,
        affectedShotIds: [],
        issueIds: [],
        counts: { error: 0, warning: 0, suggestion: 0, insufficient: 0 },
    };
}

function reviewFor(doc: StudioStoryboardDocument): StudioStoryboardReview {
    const base = createEmptyStoryboardReview(doc.episodeId, doc.storyboardVersion, fixtureNow);
    const seeded = { ...base, continuityRuns: [continuityRun(doc.storyboardVersion, doc.shots.length)] };
    const plan = planStoryboardReviewStatus({
        document: doc,
        review: seeded,
        shotIds: doc.shots.map((item) => item.shotId),
        status: "approved",
        action: "approve",
        expectedVersion: doc.storyboardVersion,
        now: fixtureNow,
    });
    assert.equal(plan.ok, true, "Stage 5.2.4 审核夹具必须通过");
    return plan.review;
}

function previewFor(doc: StudioStoryboardDocument, snapshot: StudioStoryboardVersion, shotId: string): StudioStoryboardPreviewRecord {
    const plan = planStoryboardPreviewGeneration({ document: doc, snapshots: [snapshot], scope: "shot", kind: "formal", shotIds: [shotId] });
    assert.equal(plan.ok, true, "Stage 5.2.4 预览规划必须通过");
    if (!plan.ok) throw new Error("Stage 5.2.4 预览规划失败");
    return createStoryboardPreviewRecord({
        plan,
        projectId: fixtureProjectId,
        episodeId: fixtureEpisodeId,
        shotId,
        shotGroupId: "group-a",
        prompt: plan.shots[0].prompt,
        status: "succeeded",
        storageKey: `media/${shotId}.png`,
    });
}

function legacyShot(shotId: string, shotNumber: number): StudioShot {
    return {
        id: shotId,
        episodeId: fixtureEpisodeId,
        sceneId: "scene-a",
        no: String(shotNumber).padStart(2, "0"),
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
        imageRef: `media/${shotId}.png`,
        videoPrompt: "林舟递出铜钥匙，镜头固定",
    } as unknown as StudioShot;
}

export function fixtureProject(shotCount = 1): StudioProject {
    const shotIds = fixtureShotIds.slice(0, shotCount);
    const doc = board(shotIds);
    const snapshot = createStoryboardSnapshot({ document: doc, snapshotType: "formal", basedOnVersion: 5, reason: "Stage 5.2.4 夹具", createdAt: fixtureNow });
    const review = reviewFor(doc);
    const previews = shotIds.map((id) => previewFor(doc, snapshot, id));
    const project = createStudioProject({ title: "Stage 5.2.4 入口夹具", targetSeconds: 30, episodeCount: 1 });
    project.id = fixtureProjectId;
    // 夹具代表「已完成 2/3/4 并正式交接」的既有项目：按旧项目豁免新的资产确认门禁，
    // 与 normalizeStudioProject() 对已有分集 / 资产项目的迁移结果一致。
    project.flowConfirmations = { legacyBypassAt: fixtureNow };
    project.assets = assets();
    project.settings.videoModel = "builtin-doubao::Seedance 2.0 Mini";
    project.settings.videoAccountId = fixtureAccountId;
    project.modelProfiles.selected.video = { channelId: "builtin-doubao", modelId: "Seedance 2.0 Mini" };
    const episode = project.episodes[0];
    episode.id = fixtureEpisodeId;
    episode.no = 1;
    episode.title = "第一集";
    episode.shots = shotIds.map((id, index) => legacyShot(id, index + 1));
    episode.production = normalizeEpisodeProduction({
        version: 1,
        script: script(shotCount),
        scriptVersions: [],
        storyboard: doc,
        storyboardVersions: [snapshot],
        storyboardDrafts: [],
        storyboardReview: review,
        storyboardPreviews: previews,
        storyboardRestoreRecords: [],
        checks: [],
        updatedAt: fixtureNow,
    } as StudioEpisodeProduction, { projectId: fixtureProjectId, episodeNumber: 1 });
    const status = buildStoryboardFinalStatus({ project, episode, now: fixtureNow });
    assert.equal(status.status, "ready", status.checks.filter((check) => check.blocking).map((check) => `${check.code}:${check.message}`).join("；"));
    const handoff = buildStoryboardHandoff({ project, episode, now: fixtureNow });
    assert.ok(handoff, "Stage 5.2.4 夹具必须生成正式交接");
    episode.production.storyboardHandoff = handoff;
    const gate = buildStoryboardHandoffGate({ project, episode, now: fixtureNow });
    assert.equal(gate.status, "ready", gate.reasons.join("；"));
    project.updatedAt = fixtureNow;
    return project;
}

export function readyPreflight(count = 1): Stage5Preflight {
    return { ready: true, checks: [], blockers: [], warnings: [], expectedCount: count, scopeLabel: count === 1 ? "单镜" : `已选 ${count} 镜`, checkedAt: fixtureNow };
}

export function fixturePlan(project: StudioProject, config: AiConfig, options?: { scope?: Stage5Scope; shotIds?: string[]; preflight?: Stage5Preflight }): Stage5VideoProductionPlan {
    const scope = options?.scope ?? "selected";
    const shotIds = options?.shotIds ?? project.episodes[0].shots.map((shot) => shot.id);
    const count = scope === "shot" ? 1 : shotIds.length;
    return buildStage5VideoProductionPlan({
        project,
        currentEpisode: project.episodes[0],
        config,
        scope,
        selectedShotIds: shotIds,
        currentShotId: shotIds[0],
        preflight: options?.preflight ?? readyPreflight(count),
        accounts: [fixtureAccount()],
        handoffs: { [fixtureEpisodeId]: project.episodes[0].production!.storyboardHandoff! },
    });
}

export function resetFixtureStore(project: StudioProject) {
    useStudioStore.setState({ projects: [project], hydrated: true });
    useStudioTasks.setState({ tasks: [], hydrated: true });
}
