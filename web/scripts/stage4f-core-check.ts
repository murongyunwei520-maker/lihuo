// Stage 4F 确定性测试：最终状态、显式 handoff、资产签名、事务写入与第五步门禁。
// 不调用图片 / 视频模型，不使用真实 IndexedDB；真实浏览器证据另记。

import "./stage2b-local-storage-stub";
import assert from "node:assert/strict";

import { createStudioProject } from "../src/lib/studio/factory";
import { createStoryboardSnapshot, storyboardContentHash } from "../src/lib/studio/storyboard-snapshots";
import { normalizeEpisodeProduction } from "../src/lib/studio/production-workspace";
import {
    analyzeStoryboardReview,
    createEmptyStoryboardReview,
    planStoryboardReviewStatus,
} from "../src/lib/studio/review-engine";
import { createStoryboardPreviewRecord, planStoryboardPreviewGeneration } from "../src/lib/studio/storyboard-preview";
import { buildStoryboardFinalStatus, buildStoryboardHandoff, buildStoryboardHandoffGate, storyboardHandoffShotBlockers } from "../src/lib/studio/stage4f-handoff";
import { confirmStoryboardHandoff } from "../src/lib/studio/stage4f-actions";
import { handoffTaskBinding, rerunStudioTask, runShotAudio, runShotVideo, resolveVideoResumeIdentity, videoHandoffGate } from "../src/lib/studio/actions";
import { parseStudioEnvelope, type StudioStatePlan, type StudioStateStore } from "../src/lib/studio-store-persistence";
import { useStudioStore } from "@/stores/use-studio-store";
import type { StudioAsset, StudioEpisodeProduction, StudioProject, StudioShot } from "../src/types/studio";
import type {
    StudioContinuityRun,
    StudioProductionShot,
    StudioScriptDocument,
    StudioStoryboardDocument,
    StudioStoryboardPreviewRecord,
    StudioStoryboardReview,
    StudioStoryboardVersion,
} from "../src/types/studio-production";

const now = "2026-11-26T10:00:00.000Z";
const projectId = "proj-4f";
const episodeId = "ep-4f";

function shot(shotId: string, shotNumber: number, overrides: Partial<StudioProductionShot> = {}): StudioProductionShot {
    const base: StudioProductionShot = {
        shotId,
        episodeId,
        sceneId: shotNumber === 1 ? "scene-a" : "scene-b",
        shotGroupId: shotNumber === 1 ? "group-a" : "group-b",
        shotNumber,
        duration: 6,
        shotSize: "中景",
        cameraPosition: "平视",
        cameraAngle: "正面",
        lens: "35mm",
        cameraMovement: "固定",
        composition: "人物在左三分之一",
        foreground: "湿栏杆",
        midground: "林舟与守钟人",
        background: "码头灯",
        characterBlocking: "林舟在左，守钟人在右",
        eyeline: "看向对方",
        action: "递出铜钥匙",
        facialExpression: "克制",
        emotion: "警觉",
        dialogue: [{ characterId: "char-a", speaker: "林舟", text: "钥匙在这里。", delivery: "低声", emotion: "克制" }],
        voiceOver: "",
        soundEffects: "水声",
        backgroundMusic: "",
        lighting: "冷色侧光",
        environment: "潮湿码头",
        continuityRules: ["铜钥匙保持左手"],
        characterBindings: [{ characterId: "char-a", name: "林舟", outfitId: "outfit-a" }, { characterId: "char-b", name: "守钟人" }],
        outfitBindings: [{ characterId: "char-a", outfitId: "outfit-a" }],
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
    return { ...base, ...overrides };
}

function group(shotGroupId: string, shotIds: string[], sceneId: string) {
    return {
        shotGroupId,
        episodeId,
        sceneId,
        groupNumber: shotGroupId === "group-a" ? 1 : 2,
        sceneTitle: sceneId === "scene-a" ? "码头入口" : "钟楼底层",
        sharedLayout: "林舟左，守钟人右",
        characterStartPositions: [{ characterId: "char-a", position: "左", orientation: "向右", eyeline: "看向守钟人" }],
        cameraAxis: "左到右",
        propStates: "钥匙在林舟左手",
        timeOfDay: "夜",
        lighting: "冷色侧光",
        weather: "雾",
        continuityRules: ["轴线不变"],
        shotIds,
        reviewedByUser: false,
        createdAt: now,
        updatedAt: now,
    };
}

function board(version = 5, count = 3): StudioStoryboardDocument {
    const shots = Array.from({ length: count }, (_, index) => shot(`shot-${String.fromCharCode(97 + index)}`, index + 1, {
        sceneId: index < 2 ? "scene-a" : "scene-b",
        shotGroupId: index < 2 ? "group-a" : "group-b",
        sceneBindings: { locationId: index < 2 ? "loc-a" : "loc-b", locationVariantId: "variant-night" },
        duration: 10,
    }));
    return {
        id: "storyboard-4f",
        episodeId,
        episodeNumber: 1,
        sourceScriptId: "script-4f",
        sourceScriptVersion: 1,
        sourceEpisodePlanId: "plan-4f",
        sourceBlueprintVersion: 1,
        sourceHandoffId: "handoff-4f",
        storyboardVersion: version,
        status: "draft",
        groups: [group("group-a", shots.slice(0, 2).map((item) => item.shotId), "scene-a"), group("group-b", shots.slice(2).map((item) => item.shotId), "scene-b")],
        shots,
        checks: [],
        sourceSceneVersions: { "scene-a": 1, "scene-b": 1 },
        createdAt: now,
        updatedAt: now,
    };
}

function script(): StudioScriptDocument {
    return {
        id: "script-4f",
        episodeId,
        episodeNumber: 1,
        title: "第一集",
        logline: "林舟接过钥匙",
        synopsis: "码头夜雾中交接钥匙。",
        durationTarget: 30,
        durationEstimate: { dialogueSeconds: 6, actionSeconds: 12, transitionSeconds: 0, pauseSeconds: 0, environmentSeconds: 0, totalSeconds: 30, deltaSeconds: 0, note: "" },
        sourceEpisodePlanId: "plan-4f",
        sourceBlueprintVersion: 1,
        sourceHandoffId: "handoff-4f",
        scriptVersion: 1,
        status: "draft",
        scenes: [
            { sceneId: "scene-a", sceneNumber: 1, sceneTitle: "码头入口", locationId: "loc-a", locationVariantId: "variant-night", timeOfDay: "夜", environment: "潮湿码头", charactersPresent: ["char-a", "char-b"], props: ["prop-key"], scenePurpose: "交接", conflict: "试探", action: "递交钥匙", dialogueBlocks: [], transitionIn: "切", transitionOut: "切", continuityNotes: "钥匙在左手", createdAt: now, updatedAt: now },
            { sceneId: "scene-b", sceneNumber: 2, sceneTitle: "钟楼底层", locationId: "loc-b", locationVariantId: "variant-night", timeOfDay: "夜", environment: "钟楼", charactersPresent: ["char-a"], props: [], scenePurpose: "发现", conflict: "犹豫", action: "抬头", dialogueBlocks: [], transitionIn: "切", transitionOut: "切", continuityNotes: "", createdAt: now, updatedAt: now },
        ],
        characterBindings: [
            { characterId: "char-a", name: "林舟", role: "引航员", costume: "深灰风衣", look: "", sceneIds: ["scene-a", "scene-b"] },
            { characterId: "char-b", name: "守钟人", role: "修钟师", costume: "旧呢帽", look: "", sceneIds: ["scene-a", "scene-b"] },
        ],
        locationBindings: [
            { locationId: "loc-a", name: "码头", variantId: "variant-night", timeOfDay: "夜", weather: "雾", description: "", sceneIds: ["scene-a"] },
            { locationId: "loc-b", name: "钟楼", variantId: "variant-night", timeOfDay: "夜", weather: "雾", description: "", sceneIds: ["scene-b"] },
        ],
        propBindings: [{ propId: "prop-key", name: "铜钥匙", holderCharacterId: "char-a", locationId: "loc-a", state: "发热", important: true, sceneIds: ["scene-a", "scene-b"] }],
        sourceReferences: {} as never,
        continuityDependencies: [],
        adaptationChanges: [],
        createdAt: now,
        updatedAt: now,
    } as StudioScriptDocument;
}

function asset(id: string, kind: StudioAsset["kind"], name: string): StudioAsset {
    return { id, kind, name, role: "", description: "", age: "", face: "", hair: "", body: "", costume: "", layout: "", environment: "", timeOfDay: "", weather: "", lighting: "", material: "", officialRef: `media/${id}.png`, versions: [], createdAt: now, updatedAt: now };
}

function assets(): StudioAsset[] {
    return [
        asset("char-a", "character", "林舟"),
        asset("char-b", "character", "守钟人"),
        asset("outfit-a", "costume", "深灰风衣"),
        asset("loc-a", "scene", "码头"),
        asset("loc-b", "scene", "钟楼"),
        asset("prop-key", "prop", "铜钥匙"),
    ];
}

function continuityRun(doc: StudioStoryboardDocument): StudioContinuityRun {
    return {
        id: "continuity-4f",
        scope: { type: "episode" },
        storyboardVersion: doc.storyboardVersion,
        checkedAt: now,
        checkedShots: doc.shots.length,
        checkedPairs: Math.max(0, doc.shots.length - 1),
        affectedShotIds: [],
        issueIds: [],
        counts: { error: 0, warning: 0, suggestion: 0, insufficient: 0 },
    };
}

function reviewFor(doc: StudioStoryboardDocument, withContinuity = true): StudioStoryboardReview {
    const base = createEmptyStoryboardReview(doc.episodeId, doc.storyboardVersion, now);
    const seeded = { ...base, continuityRuns: withContinuity ? [continuityRun(doc)] : [] };
    const plan = planStoryboardReviewStatus({
        document: doc,
        review: seeded,
        shotIds: doc.shots.map((item) => item.shotId),
        status: "approved",
        action: "approve",
        expectedVersion: doc.storyboardVersion,
        now,
    });
    assert.equal(plan.ok, true, "测试审核夹具必须能通过");
    return plan.review;
}

function previewFor(doc: StudioStoryboardDocument, snapshots: StudioStoryboardVersion[], shotId: string, key: string): StudioStoryboardPreviewRecord {
    const plan = planStoryboardPreviewGeneration({ document: doc, snapshots, scope: "shot", kind: "formal", shotIds: [shotId] });
    assert.equal(plan.ok, true, "预览规划必须成功");
    if (!plan.ok) throw new Error(plan.error);
    return createStoryboardPreviewRecord({ plan, projectId, episodeId, shotId, shotGroupId: doc.shots.find((item) => item.shotId === shotId)?.shotGroupId, prompt: plan.shots[0].prompt, status: "succeeded", storageKey: key });
}

function legacyShots(doc: StudioStoryboardDocument, missingImageFor?: string): StudioShot[] {
    return doc.shots.map((item) => ({
        id: item.shotId,
        episodeId,
        sceneId: item.sceneId,
        no: String(item.shotNumber).padStart(2, "0"),
        sceneName: "",
        description: "",
        characterNames: [],
        assetIds: [],
        action: item.action,
        expression: item.facialExpression,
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
        seconds: item.duration,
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
        imageRef: item.shotId === missingImageFor ? undefined : `media/${item.shotId}.png`,
        videoPrompt: item.videoPrompt,
    } as StudioShot));
}

function projectFor(input: {
    doc: StudioStoryboardDocument;
    snapshots: StudioStoryboardVersion[];
    review: StudioStoryboardReview;
    previews?: StudioStoryboardPreviewRecord[];
    projectAssets?: StudioAsset[];
    missingImageFor?: string;
}): StudioProject {
    const project = createStudioProject({ title: "Stage 4F 确定性项目", targetSeconds: 60, episodeCount: 1 });
    project.id = projectId;
    project.assets = input.projectAssets ?? assets();
    project.settings.videoModel = "test-video-model";
    const episode = project.episodes[0];
    episode.id = episodeId;
    episode.no = 1;
    episode.title = "第一集";
    episode.production = normalizeEpisodeProduction({
        version: 1,
        script: script(),
        scriptVersions: [],
        storyboard: input.doc,
        storyboardVersions: input.snapshots,
        storyboardDrafts: [],
        storyboardReview: input.review,
        storyboardPreviews: input.previews ?? [],
        storyboardRestoreRecords: [],
        checks: [],
        updatedAt: now,
    } as StudioEpisodeProduction, { projectId, episodeId, episodeNumber: 1 });
    episode.shots = legacyShots(input.doc, input.missingImageFor);
    episode.updatedAt = now;
    project.updatedAt = now;
    return project;
}

function envelope(project: StudioProject) {
    return JSON.stringify({ state: { projects: [project], migrationDone: true }, version: 0 });
}

class MemoryStore implements StudioStateStore {
    raw: string | null;
    failNextVerification = false;
    counters = { transactions: 0, writes: 0 };
    constructor(raw: string | null) { this.raw = raw; }
    async transact<T>(plan: (currentRaw: string | null) => StudioStatePlan<T>): Promise<T> {
        this.counters.transactions += 1;
        const state = plan(this.raw);
        if (state.nextRaw) {
            if (this.failNextVerification) throw new Error("模拟交接回读失败，事务未提交");
            this.counters.writes += 1;
            state.verify?.(state.nextRaw, state.nextRaw);
            this.raw = state.nextRaw;
        }
        return state.result;
    }
    async readRaw() { return this.raw; }
}

const doc = board(5);
const formal = createStoryboardSnapshot({ document: doc, snapshotType: "formal", basedOnVersion: 5, reason: "当前正式 v5", createdAt: now });
const review = reviewFor(doc);
const previews = doc.shots.map((item) => previewFor(doc, [formal], item.shotId, `media/${item.shotId}-v5.png`));
const project = projectFor({ doc, snapshots: [formal], review, previews });

// 1–3：最终状态、handoff 全字段、第五步 gate
const status = buildStoryboardFinalStatus({ project, episode: project.episodes[0], now });
assert.equal(status.status, "ready", status.blockingReasons.join("；"));
assert.equal(status.counts.approved, 3);
assert.equal(status.counts.total, 3);
assert.equal(status.previews.current, 3, "三镜都必须有当前预览");
assert.equal(status.generation.readyShots, 3, "三镜都必须具备正式首帧与提示词");
assert.equal(status.checks.filter((check) => check.blocking).length, 0);
const handoff = buildStoryboardHandoff({ project, episode: project.episodes[0], now });
assert.ok(handoff, "ready 最终状态必须能生成 handoff");
if (!handoff) throw new Error("handoff 缺失");
assert.equal(handoff.version, 1);
assert.equal(handoff.projectId, projectId);
assert.equal(handoff.episodeId, episodeId);
assert.equal(handoff.storyboardVersion, 5);
assert.equal(handoff.storyboardSnapshotId, formal.snapshotId);
assert.equal(handoff.shots.length, 3);
assert.equal(handoff.shots[0].outfitBindings[0].outfitId, "outfit-a");
assert.equal(handoff.shots[0].sceneBindings.locationVariantId, "variant-night");
assert.equal(handoff.shots[0].propBindings[0].propId, "prop-key");
assert.ok(handoff.shots[0].review?.projectId, "交接镜头审核必须带 projectId");
assert.equal(handoff.shots[0].preview?.storyboardVersion, 5);
assert.equal(handoff.scenes.length, 2);
assert.equal(handoff.groups.length, 2);
assert.ok(handoff.assets.some((item) => item.assetId === "outfit-a"));
assert.equal(handoff.continuity.latestRun?.storyboardVersion, 5);
assert.ok(handoff.audits.every((audit) => audit.projectId === projectId && audit.episodeId === episodeId));

const noHandoffGate = buildStoryboardHandoffGate({ project, episode: project.episodes[0], now });
assert.equal(noHandoffGate.status, "blocked", "尚未确认交接不得进入第五步");
assert.match(noHandoffGate.reasons.join("；"), /尚未确认交接/);
assert.equal(storyboardHandoffShotBlockers(handoff, "shot-a", project.episodes[0].shots[0]).length, 0);

// 4–6：事务确认；确认后 gate 才 ready；正式分镜版本不被推进
useStudioStore.setState({ projects: [project] });
const store = new MemoryStore(envelope(project));
const saved = await confirmStoryboardHandoff({ projectId, episodeId, actor: "4F-test", store, now });
assert.equal(saved.ok, true, saved.error);
assert.equal(saved.handoff?.handoffId, handoff.handoffId);
const savedRaw = store.raw;
const savedProjects = parseStudioEnvelope(savedRaw)?.state?.projects as StudioProject[] | undefined;
const savedProject = savedProjects?.[0];
const savedEpisode = savedProject?.episodes.find((item) => item.id === episodeId);
assert.ok(savedEpisode?.production?.storyboardHandoff, "交接对象必须落盘");
assert.equal(savedEpisode.production.storyboard?.storyboardVersion, 5, "交接不得推进正式分镜版本");
assert.equal(storyboardContentHash(savedEpisode.production.storyboard!), status.contentHash, "交接不得改正式分镜内容");
const savedGate = buildStoryboardHandoffGate({ project: savedProject!, episode: savedEpisode!, now });
assert.equal(savedGate.status, "ready", savedGate.reasons.join("；"));
assert.equal(savedGate.handoff?.handoffId, saved.handoff?.handoffId);

// 6b：交接对象身份 / 最终验收快照 / 镜头清单被替换时，门禁必须失败
const foreignProject = structuredClone(savedProject!) as StudioProject;
foreignProject.episodes[0].production!.storyboardHandoff!.projectId = "proj-other-4f";
const foreignGate = buildStoryboardHandoffGate({ project: foreignProject, episode: foreignProject.episodes[0], now });
assert.equal(foreignGate.status, "stale");
assert.ok(foreignGate.reasons.some((reason) => reason.includes("不属于当前项目")));

const payloadProject = structuredClone(savedProject!) as StudioProject;
payloadProject.episodes[0].production!.storyboardHandoff!.finalStatus.contentHash = "bad-final-hash";
payloadProject.episodes[0].production!.storyboardHandoff!.shots[0].shotId = "shot-foreign";
const payloadGate = buildStoryboardHandoffGate({ project: payloadProject, episode: payloadProject.episodes[0], now });
assert.equal(payloadGate.status, "blocked");
assert.ok(payloadGate.reasons.some((reason) => reason.includes("生成快照")), payloadGate.reasons.join("；"));

// 7：再次确认可重复执行，不改变正式分镜版本
const savedAgain = await confirmStoryboardHandoff({ projectId, episodeId, actor: "4F-test", store, now });
assert.equal(savedAgain.ok, true, savedAgain.error);
assert.equal((parseStudioEnvelope(store.raw)?.state?.projects as StudioProject[])[0].episodes[0].production?.storyboard?.storyboardVersion, 5);

// 8：资产换版后 gate 失配
const changedAssetProject = structuredClone(savedProject!) as StudioProject;
changedAssetProject.assets = changedAssetProject.assets.map((item) => item.id === "outfit-a" ? { ...item, officialRef: "media/outfit-a-v2.png" } : item);
const changedAssetGate = buildStoryboardHandoffGate({ project: changedAssetProject, episode: changedAssetProject.episodes[0], now });
assert.equal(changedAssetGate.status, "stale");
assert.ok(changedAssetGate.reasons.some((reason) => reason.includes("正式参考图已变化")));

// 8b：同一 officialRef 下正式版本 ID 变化也必须失配，不能只看路径字符串
const versionedProject = structuredClone(savedProject!) as StudioProject;
versionedProject.assets = versionedProject.assets.map((item) => item.id === "outfit-a" ? {
    ...item,
    officialRef: "media/outfit-a.png",
    versions: [{ id: "outfit-ver-1", storageKey: "media/outfit-a.png", source: "upload", createdAt: now }],
} : item);
const versionedHandoff = structuredClone(savedEpisode!.production!.storyboardHandoff!) as typeof savedEpisode.production.storyboardHandoff;
versionedHandoff!.assets = versionedHandoff!.assets.map((item) => item.assetId === "outfit-a" ? { ...item, officialRef: "media/outfit-a.png", officialVersionId: "outfit-ver-1" } : item);
versionedProject.episodes[0]!.production!.storyboardHandoff = versionedHandoff;
const versionMatchedGate = buildStoryboardHandoffGate({ project: versionedProject, episode: versionedProject.episodes[0], now });
assert.equal(versionMatchedGate.status, "ready", versionMatchedGate.reasons.join("；"));
const replacedVersionProject = structuredClone(versionedProject) as StudioProject;
replacedVersionProject.assets = replacedVersionProject.assets.map((item) => item.id === "outfit-a" ? {
    ...item,
    versions: [{ id: "outfit-ver-2", storageKey: "media/outfit-a.png", source: "upload", createdAt: "2026-11-26T12:00:00.000Z" }],
} : item);
const replacedVersionGate = buildStoryboardHandoffGate({ project: replacedVersionProject, episode: replacedVersionProject.episodes[0], now });
assert.equal(replacedVersionGate.status, "stale");
assert.ok(replacedVersionGate.reasons.some((reason) => reason.includes("正式参考版本已变化")));

// 8c：持久化 handoff 结构损坏必须 fail-closed，不能因数组缺失而放行
const brokenHandoffProject = structuredClone(savedProject!) as StudioProject;
delete (brokenHandoffProject.episodes[0]!.production!.storyboardHandoff as unknown as { shots?: unknown }).shots;
const brokenHandoffGate = buildStoryboardHandoffGate({ project: brokenHandoffProject, episode: brokenHandoffProject.episodes[0], now });
assert.equal(brokenHandoffGate.status, "blocked");
assert.ok(brokenHandoffGate.reasons.some((reason) => reason.includes("清单损坏")));

// 8d：finalStatus.counts 或镜头条目不完整时也必须 fail-closed，不能在门禁里抛异常
const brokenCountsProject = structuredClone(savedProject!) as StudioProject;
delete (brokenCountsProject.episodes[0]!.production!.storyboardHandoff!.finalStatus as unknown as { counts?: unknown }).counts;
const brokenCountsGate = buildStoryboardHandoffGate({ project: brokenCountsProject, episode: brokenCountsProject.episodes[0], now });
assert.equal(brokenCountsGate.status, "blocked");
assert.ok(brokenCountsGate.reasons.some((reason) => reason.includes("最终验收快照")));

const brokenShotProject = structuredClone(savedProject!) as StudioProject;
(brokenShotProject.episodes[0]!.production!.storyboardHandoff!.shots[0] as unknown as { shotId?: unknown }).shotId = undefined;
const brokenShotGate = buildStoryboardHandoffGate({ project: brokenShotProject, episode: brokenShotProject.episodes[0], now });
assert.equal(brokenShotGate.status, "blocked");
assert.ok(brokenShotGate.reasons.some((reason) => reason.includes("镜头条目损坏")));

// 9：审核记录变化后 gate 失配
const changedReviewProject = structuredClone(savedProject!) as StudioProject;
changedReviewProject.episodes[0].production!.storyboardReview!.updatedAt = "2026-11-26T11:00:00.000Z";
const changedReviewGate = buildStoryboardHandoffGate({ project: changedReviewProject, episode: changedReviewProject.episodes[0], now });
assert.equal(changedReviewGate.status, "stale");
assert.ok(changedReviewGate.reasons.some((reason) => reason.includes("审核记录在交接后已变化")));

// 9b：交接后资产归档、预览被移除必须失配
const archivedAssetProject = structuredClone(savedProject!) as StudioProject;
archivedAssetProject.assets = archivedAssetProject.assets.map((item) => item.id === "outfit-a" ? { ...item, archived: true } : item);
const archivedAssetGate = buildStoryboardHandoffGate({ project: archivedAssetProject, episode: archivedAssetProject.episodes[0], now });
assert.equal(archivedAssetGate.status, "stale");
assert.ok(archivedAssetGate.reasons.some((reason) => reason.includes("已归档")));

const removedPreviewProject = structuredClone(savedProject!) as StudioProject;
removedPreviewProject.episodes[0].production!.storyboardPreviews = removedPreviewProject.episodes[0].production!.storyboardPreviews!.filter((preview) => !(preview.shotIds ?? []).includes("shot-a"));
const removedPreviewGate = buildStoryboardHandoffGate({ project: removedPreviewProject, episode: removedPreviewProject.episodes[0], now });
assert.equal(removedPreviewGate.status, "stale");
assert.ok(removedPreviewGate.reasons.some((reason) => reason.includes("交接预览引用已不存在")));

// 10：未保存修改直接阻塞，且事务不写
const unsavedProject = projectFor({ doc, snapshots: [formal], review, previews });
useStudioStore.setState({ projects: [unsavedProject] });
const unsavedStore = new MemoryStore(envelope(unsavedProject));
const beforeUnsaved = unsavedStore.raw;
const unsavedResult = await confirmStoryboardHandoff({ projectId, episodeId, unsavedReason: "工作区保存失败", store: unsavedStore, now });
assert.equal(unsavedResult.ok, false);
assert.match(unsavedResult.error ?? "", /工作区保存失败/);
assert.equal(unsavedStore.raw, beforeUnsaved);
assert.ok(unsavedResult.finalStatus?.checks.some((check) => check.code === "workspace_unsaved" && check.blocking));

// 11：缺 formal 快照阻塞
const noFormal = projectFor({ doc, snapshots: [], review, previews });
const noFormalStatus = buildStoryboardFinalStatus({ project: noFormal, episode: noFormal.episodes[0], now });
assert.equal(noFormalStatus.status, "blocked");
assert.ok(noFormalStatus.checks.some((check) => check.code === "formal_snapshot_missing" && check.blocking));

// 11b：formal 快照内容被篡改、镜头组不存在都必须阻塞
const mismatchedFormal = structuredClone(formal);
mismatchedFormal.document.shots[0].duration = Number(mismatchedFormal.document.shots[0].duration) + 1;
const mismatchedProject = projectFor({ doc, snapshots: [mismatchedFormal], review, previews });
const mismatchedStatus = buildStoryboardFinalStatus({ project: mismatchedProject, episode: mismatchedProject.episodes[0], now });
assert.equal(mismatchedStatus.status, "blocked");
assert.ok(mismatchedStatus.checks.some((check) => check.code === "formal_snapshot_mismatch" && check.blocking));

const brokenGroupDoc = board(5);
const brokenGroupProject = projectFor({ doc: brokenGroupDoc, snapshots: [formal], review, previews });
brokenGroupProject.episodes[0].production!.storyboard!.shots[0].shotGroupId = "sg-missing-4f";
const brokenGroupStatus = buildStoryboardFinalStatus({ project: brokenGroupProject, episode: brokenGroupProject.episodes[0], now });
assert.equal(brokenGroupStatus.status, "blocked");
assert.ok(brokenGroupStatus.checks.some((check) => check.code === "scene_structure" && check.blocking));

// 12：未审核 / 待审阻塞
const pendingDoc = board(5);
const pendingReview = createEmptyStoryboardReview(pendingDoc.episodeId, pendingDoc.storyboardVersion, now);
const pendingProject = projectFor({ doc: pendingDoc, snapshots: [formal], review: pendingReview, previews });
const pendingStatus = buildStoryboardFinalStatus({ project: pendingProject, episode: pendingProject.episodes[0], now });
assert.equal(pendingStatus.status, "blocked");
assert.ok(pendingStatus.checks.some((check) => check.code === "review_pending" && check.blocking));

// 13：approved 必须有当前版本审核历史；内容签名不一致必须落为 stale
const noAuditProject = projectFor({ doc, snapshots: [formal], review, previews });
noAuditProject.episodes[0].production!.storyboardReview!.audits = [];
const noAuditStatus = buildStoryboardFinalStatus({ project: noAuditProject, episode: noAuditProject.episodes[0], now });
assert.equal(noAuditStatus.status, "blocked");
assert.ok(noAuditStatus.checks.some((check) => check.code === "review_audit_trace" && check.blocking));

const badHashProject = projectFor({ doc, snapshots: [formal], review, previews });
badHashProject.episodes[0].production!.storyboardReview!.shots["shot-a"].shotContentHash = "bad-hash";
const badHashStatus = buildStoryboardFinalStatus({ project: badHashProject, episode: badHashProject.episodes[0], now });
assert.equal(badHashStatus.status, "blocked");
assert.ok(badHashStatus.checks.some((check) => check.code === "review_stale" && check.blocking));

// 14：缺当前版本连续性检查阻塞
const noContinuityReview = reviewFor(doc, false);
const noContinuityProject = projectFor({ doc, snapshots: [formal], review: noContinuityReview, previews });
const noContinuityStatus = buildStoryboardFinalStatus({ project: noContinuityProject, episode: noContinuityProject.episodes[0], now });
assert.equal(noContinuityStatus.status, "blocked");
assert.ok(noContinuityStatus.checks.some((check) => check.code === "continuity_missing" && check.blocking));

// 15：缺资产阻塞
const invalidAssetsProject = projectFor({ doc, snapshots: [formal], review, previews, projectAssets: assets().filter((item) => item.id !== "char-a") });
const invalidAssetsStatus = buildStoryboardFinalStatus({ project: invalidAssetsProject, episode: invalidAssetsProject.episodes[0], now });
assert.equal(invalidAssetsStatus.status, "blocked");
assert.ok(invalidAssetsStatus.checks.some((check) => check.code === "asset_refs" && check.blocking));

// 15b：未处理版本冲突阻塞
const conflictProject = projectFor({ doc, snapshots: [formal], review, previews });
conflictProject.episodes[0].production!.storyboardReview!.proposals = [{
    proposalId: "ai-proposal-4f-conflict",
    storyboardVersion: 5,
    decision: { status: "conflict", note: "旧版本提案", decidedAt: now, decidedBy: "4F-test" },
} as never];
const conflictStatus = buildStoryboardFinalStatus({ project: conflictProject, episode: conflictProject.episodes[0], now });
assert.equal(conflictStatus.status, "blocked");
assert.ok(conflictStatus.checks.some((check) => check.code === "proposal_conflict" && check.blocking));

// 16：缺预览不阻塞，但必须显示 missing；缺首帧只阻塞逐镜生成
const noPreviewProject = projectFor({ doc, snapshots: [formal], review, previews: [] });
const noPreviewStatus = buildStoryboardFinalStatus({ project: noPreviewProject, episode: noPreviewProject.episodes[0], now });
assert.equal(noPreviewStatus.status, "ready");
assert.equal(noPreviewStatus.previews.current, 0);
assert.equal(noPreviewStatus.previews.missing, 3);
assert.ok(noPreviewStatus.checks.some((check) => check.code === "preview_missing" && !check.blocking));
const missingImageProject = projectFor({ doc, snapshots: [formal], review, previews, missingImageFor: "shot-a" });
const missingImageStatus = buildStoryboardFinalStatus({ project: missingImageProject, episode: missingImageProject.episodes[0], now });
assert.equal(missingImageStatus.status, "ready");
assert.equal(missingImageStatus.generation.blockedShots, 1);
assert.ok(missingImageStatus.checks.some((check) => check.code === "generation_conditions" && !check.blocking));
const missingImageHandoff = buildStoryboardHandoff({ project: missingImageProject, episode: missingImageProject.episodes[0], now });
assert.ok(missingImageHandoff);
assert.match(storyboardHandoffShotBlockers(missingImageHandoff, "shot-a", missingImageProject.episodes[0].shots[0]).join("；"), /正式首帧/);

// 17：旧 V2 项目没有正式分镜时保留 legacy 路径；新建项目有 adaptation 但未生成分镜时阻塞
const legacyProject = createStudioProject({ title: "旧 V2 项目", targetSeconds: 60, episodeCount: 1 });
legacyProject.id = "proj-legacy-4f";
legacyProject.legacySequenceId = "legacy-seq-4f";
legacyProject.episodes[0].legacyOrigin = "v2";
delete legacyProject.adaptation;
const legacyGate = buildStoryboardHandoffGate({ project: legacyProject, episode: legacyProject.episodes[0], now });
assert.equal(legacyGate.status, "legacy_readonly");
assert.match(legacyGate.reasons.join("；"), /旧版项目/);
const adaptedProject = structuredClone(legacyProject) as StudioProject;
adaptedProject.adaptation = { versionNumber: 1, episodePlans: [], checks: [], changes: [], characterArcs: [], foreshadowings: [], history: [], proposals: [], createdAt: now, updatedAt: now } as never;
const adaptedGate = buildStoryboardHandoffGate({ project: adaptedProject, episode: adaptedProject.episodes[0], now });
assert.equal(adaptedGate.status, "blocked");
assert.match(adaptedGate.reasons.join("；"), /尚未生成正式分镜/);

// 18：事务回读失败必须中止，不能替换旧 handoff
const failureProject = projectFor({ doc, snapshots: [formal], review, previews });
useStudioStore.setState({ projects: [failureProject] });
const failureStore = new MemoryStore(envelope(failureProject));
const beforeFailure = failureStore.raw;
failureStore.failNextVerification = true;
const failed = await confirmStoryboardHandoff({ projectId, episodeId, store: failureStore, now });
assert.equal(failed.ok, false);
assert.match(failed.error ?? "", /回读失败/);
assert.equal(failureStore.raw, beforeFailure, "回读失败不得部分提交");

// 19：最终状态可复现且不修改正式分镜 / 审核对象
const hashBefore = storyboardContentHash(project.episodes[0].production!.storyboard!);
const reviewUpdatedBefore = project.episodes[0].production!.storyboardReview!.updatedAt;
buildStoryboardFinalStatus({ project, episode: project.episodes[0], now });
buildStoryboardHandoff({ project, episode: project.episodes[0], now });
assert.equal(storyboardContentHash(project.episodes[0].production!.storyboard!), hashBefore);
assert.equal(project.episodes[0].production!.storyboardReview!.updatedAt, reviewUpdatedBefore);

// 20：分析层统计与 final status 一致
const analysis = analyzeStoryboardReview({ document: doc, script: script(), review });
assert.equal(status.counts.total, analysis.stats.total);
assert.equal(status.counts.errors, analysis.stats.errors);
assert.equal(status.counts.warnings, analysis.stats.warnings);

// 21：核心生成入口必须与 UI 使用同一门禁；未交接时单镜 / 批量 / 任务中心都无法绕过
useStudioStore.setState({ projects: [project] });
const blockedRun = await runShotVideo(projectId, episodeId, "shot-a");
assert.equal(blockedRun.ok, false);
assert.equal(blockedRun.blocked, true);
assert.match(blockedRun.error ?? "", /第四步交接门禁/);
assert.equal(blockedRun.taskId, undefined, "未通过门禁不得创建任务");

// 22：旧远程任务可安全续查，但只有与当前 ready handoff 完全一致才写正式版
const resumeProject = structuredClone(savedProject!) as StudioProject;
const resumeEpisode = resumeProject.episodes[0];
const resumeShot = resumeEpisode.shots.find((item) => item.id === "shot-a")!;
resumeShot.videoRemote = { taskId: "legacy-remote", provider: "doubao", model: "seedance", prompt: "旧任务", createdAt: now };
const noIdentity = resolveVideoResumeIdentity(resumeProject, resumeEpisode, resumeShot);
assert.equal(noIdentity.ok, true, noIdentity.ok ? "" : noIdentity.error);
if (!noIdentity.ok) throw new Error(noIdentity.error);
assert.equal(noIdentity.mode, "legacy_readonly", "没有 handoff 身份的旧任务只能作为候选续查");

resumeShot.videoRemote.handoffId = "sbh-old";
const oldIdentity = resolveVideoResumeIdentity(resumeProject, resumeEpisode, resumeShot);
assert.equal(oldIdentity.ok, true);
if (!oldIdentity.ok) throw new Error(oldIdentity.error);
assert.equal(oldIdentity.mode, "legacy_readonly", "旧 handoff 任务只能作为候选续查");

resumeShot.videoRemote.handoffId = savedGate.handoff!.handoffId;
resumeShot.videoRemote.storyboardVersion = savedGate.handoff!.storyboardVersion;
const currentIdentity = resolveVideoResumeIdentity(resumeProject, resumeEpisode, resumeShot);
assert.equal(currentIdentity.ok, true);
if (!currentIdentity.ok) throw new Error(currentIdentity.error);
assert.equal(currentIdentity.mode, "current_handoff", "身份完全一致的续查才允许写当前正式版");

resumeShot.videoRemote.storyboardVersion = savedGate.handoff!.storyboardVersion - 1;
const versionIdentity = resolveVideoResumeIdentity(resumeProject, resumeEpisode, resumeShot);
assert.equal(versionIdentity.ok, true);
if (!versionIdentity.ok) throw new Error(versionIdentity.error);
assert.equal(versionIdentity.mode, "legacy_readonly", "版本不一致的旧任务只能作为候选");

resumeShot.videoRemote.taskId = "";
const missingRemote = resolveVideoResumeIdentity(resumeProject, resumeEpisode, resumeShot);
assert.equal(missingRemote.ok, false);
assert.equal(missingRemote.blocked, true);
assert.match(missingRemote.error, /完整的远程任务身份/);

// 23：交接后项目生成设置、首帧、尾帧、提示词或模型参数变化都必须 stale
const changedSettingsProject = structuredClone(savedProject!) as StudioProject;
changedSettingsProject.settings.videoModel = "another-video-model";
const changedSettingsGate = buildStoryboardHandoffGate({ project: changedSettingsProject, episode: changedSettingsProject.episodes[0], now });
assert.equal(changedSettingsGate.status, "stale");
assert.ok(changedSettingsGate.reasons.some((reason) => reason.includes("项目生成设置")), changedSettingsGate.reasons.join("；"));

const changedFrameProject = structuredClone(savedProject!) as StudioProject;
changedFrameProject.episodes[0].shots[0].imageRef = "media/new-first-frame.png";
const changedFrameGate = buildStoryboardHandoffGate({ project: changedFrameProject, episode: changedFrameProject.episodes[0], now });
assert.equal(changedFrameGate.status, "stale");
assert.ok(changedFrameGate.reasons.some((reason) => reason.includes("首帧")), changedFrameGate.reasons.join("；"));

const driftedHandoff = structuredClone(savedGate.handoff!) as typeof savedGate.handoff;
driftedHandoff!.generation.shots["shot-a"].duration = 99;
driftedHandoff!.generation.shots["shot-a"].firstFrameRef = "media/stale-frame.png";
const driftBlockers = storyboardHandoffShotBlockers(driftedHandoff, "shot-a", savedProject!.episodes[0].shots[0]);
assert.ok(driftBlockers.some((reason) => reason.includes("时长")), driftBlockers.join("；"));
assert.ok(driftBlockers.some((reason) => reason.includes("首帧")), driftBlockers.join("；"));

const taskBinding = handoffTaskBinding(savedGate.handoff!, "shot-a");
assert.equal(taskBinding.handoffId, savedGate.handoff!.handoffId);
assert.equal(taskBinding.storyboardVersion, String(savedGate.handoff!.storyboardVersion));
assert.equal(taskBinding.storyboardSnapshotId, savedGate.handoff!.storyboardSnapshotId);
assert.ok(taskBinding.promptVersion, "任务必须绑定交接时的逐镜提示词版本");

const multiDialogueProject = structuredClone(savedProject!) as StudioProject;
const multiDialogueEpisode = multiDialogueProject.episodes[0];
const multiDialogueShot = multiDialogueEpisode.shots[0];
multiDialogueEpisode.production!.storyboardHandoff!.shots[0].dialogue = [
    { characterId: "char-a", speaker: "林舟", text: "第一句。", delivery: "", emotion: "" },
    { characterId: "char-b", speaker: "守钟人", text: "第二句。", delivery: "", emotion: "" },
];
useStudioStore.setState({ projects: [multiDialogueProject] });
const multiDialogueAudio = await runShotAudio(multiDialogueProject.id, multiDialogueEpisode.id, multiDialogueShot.id, "audio");
assert.equal(multiDialogueAudio.ok, false);
assert.equal(multiDialogueAudio.blocked, true);
assert.match(multiDialogueAudio.error ?? "", /多条对白/);
assert.equal(multiDialogueAudio.taskId, undefined, "多对白镜头不得创建音频任务");

// 24：legacy 只读门禁必须拦住单镜视频、单镜音频与任务中心重试
const emptyAdaptationLegacy = createStudioProject({ title: "空改编外壳旧项目", targetSeconds: 60, episodeCount: 1 });
emptyAdaptationLegacy.id = "proj-legacy-empty-adaptation";
emptyAdaptationLegacy.legacySequenceId = "legacy-seq-empty";
emptyAdaptationLegacy.episodes[0].id = "legacy-ep-empty";
emptyAdaptationLegacy.episodes[0].legacyOrigin = "v2";
assert.ok(emptyAdaptationLegacy.adaptation, "工厂会补空 adaptation 外壳");
const emptyAdaptationGate = buildStoryboardHandoffGate({ project: emptyAdaptationLegacy, episode: emptyAdaptationLegacy.episodes[0], now });
assert.equal(emptyAdaptationGate.status, "legacy_readonly", "空 adaptation 外壳不能被误判为新改编项目");

const readonlyProject = createStudioProject({ title: "旧项目只读", targetSeconds: 60, episodeCount: 1 });
readonlyProject.id = "proj-legacy-readonly";
readonlyProject.legacySequenceId = "legacy-seq-readonly";
delete readonlyProject.adaptation;
const readonlyEpisode = readonlyProject.episodes[0];
readonlyEpisode.id = "legacy-ep-readonly";
readonlyEpisode.legacyOrigin = "v2";
readonlyEpisode.shots = [{ ...structuredClone(savedProject!.episodes[0].shots[0]), id: "legacy-shot-a", episodeId: readonlyEpisode.id }];
useStudioStore.setState({ projects: [readonlyProject] });
const readonlyLegacyGate = buildStoryboardHandoffGate({ project: readonlyProject, episode: readonlyEpisode, now });
assert.equal(readonlyLegacyGate.status, "legacy_readonly");
const legacyVideoGate = videoHandoffGate(readonlyProject, readonlyEpisode, readonlyEpisode.shots[0]);
assert.ok(legacyVideoGate.blockers.length > 0);
assert.match(legacyVideoGate.blockers.join("；"), /旧项目只读/);
const legacyVideoRun = await runShotVideo(readonlyProject.id, readonlyEpisode.id, readonlyEpisode.shots[0].id);
assert.equal(legacyVideoRun.ok, false);
assert.equal(legacyVideoRun.blocked, true);
assert.equal(legacyVideoRun.taskId, undefined, "legacy 不得创建视频任务");
const legacyAudioRun = await runShotAudio(readonlyProject.id, readonlyEpisode.id, readonlyEpisode.shots[0].id, "audio");
assert.equal(legacyAudioRun.ok, false);
assert.equal(legacyAudioRun.blocked, true);
assert.equal(legacyAudioRun.taskId, undefined, "legacy 不得创建音频任务");

// 25：unknown 任务默认拒绝重试，只有显式 confirmUnknown 才放行到后续参数校验
const unknownTask = { id: "task-unknown", status: "unknown", kind: "video", projectId: "" } as never;
const unknownRetry = await rerunStudioTask(unknownTask);
assert.equal(unknownRetry.ok, false);
assert.equal(unknownRetry.blocked, true);
assert.match(unknownRetry.error ?? "", /远端结果未知/);
const confirmedRetry = await rerunStudioTask(unknownTask, { confirmUnknown: true });
assert.equal(confirmedRetry.ok, false);
assert.doesNotMatch(confirmedRetry.error ?? "", /远端结果未知/);
assert.match(confirmedRetry.error ?? "", /没有关联项目/);

console.log("Stage 4F core checks: PASS");
