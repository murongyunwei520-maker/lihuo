// Stage 5.4.1 隔离浏览器回归专用夹具：只在临时 Chrome profile 中使用生产模块写 IndexedDB。
// 不读取任何真实项目，不创建真实远端任务，所有 Bridge 请求都指向本地 Mock。
import { createStudioProject } from "@/lib/studio/factory";
import { createStoryboardSnapshot } from "@/lib/studio/storyboard-snapshots";
import { normalizeEpisodeProduction } from "@/lib/studio/production-workspace";
import { createEmptyStoryboardReview, planStoryboardReviewStatus } from "@/lib/studio/review-engine";
import { createStoryboardPreviewRecord, planStoryboardPreviewGeneration } from "@/lib/studio/storyboard-preview";
import { buildStoryboardFinalStatus, buildStoryboardHandoff } from "@/lib/studio/stage4f-handoff";
import { createIndexedDbStudioStateStore, parseStudioEnvelope, serializeStudioEnvelope } from "@/lib/studio-store-persistence";
import { setImageBlob } from "@/services/image-storage";
import type { StudioAsset, StudioProject, StudioShot } from "@/types/studio";
import type {
    StudioContinuityRun,
    StudioEpisodeProduction,
    StudioProductionShot,
    StudioScriptDocument,
    StudioStoryboardDocument,
    StudioStoryboardPreviewRecord,
    StudioStoryboardReview,
} from "@/types/studio-production";

export const STAGE541_ACCOUNT_ID = "db-mock-stage541";
export const STAGE541_MODEL = "builtin-doubao::Seedance 2.0 Fast";

function paintFirstFrame(): Promise<Blob> {
    const canvas = document.createElement("canvas");
    canvas.width = 720;
    canvas.height = 720;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    const sky = ctx.createLinearGradient(0, 0, 0, 720);
    sky.addColorStop(0, "#101c2b");
    sky.addColorStop(0.55, "#274052");
    sky.addColorStop(1, "#091018");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, 720, 720);
    ctx.fillStyle = "#0a1119";
    ctx.fillRect(0, 510, 720, 210);
    ctx.fillStyle = "#c94d2c";
    ctx.beginPath();
    ctx.ellipse(520, 280, 42, 56, 0, 0, Math.PI * 2);
    ctx.fill();
    return new Promise((resolve, reject) => {
        canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("canvas toBlob failed")), "image/png");
    });
}

function projectAsset(id: string, kind: StudioAsset["kind"], name: string): StudioAsset {
    return {
        id, kind, name, role: "", description: "", age: "", face: "", hair: "", body: "", costume: "",
        layout: "", environment: "", timeOfDay: "", weather: "", lighting: "", material: "",
        officialRef: "", versions: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
}

function productionShot(episodeId: string, shotId: string, now: string): StudioProductionShot {
    return {
        shotId,
        episodeId,
        sceneId: "scene-stage541",
        shotGroupId: "group-stage541",
        shotNumber: 1,
        duration: 5,
        shotSize: "中景",
        cameraPosition: "平视",
        cameraAngle: "正面",
        lens: "35mm",
        cameraMovement: "缓慢推进",
        composition: "灯笼在右三分之一",
        foreground: "湿石阶",
        midground: "红灯笼与木杆",
        background: "雾港水面",
        characterBlocking: "无人",
        eyeline: "无",
        action: "红灯笼在雾中轻轻晃动",
        facialExpression: "无",
        emotion: "静谧",
        dialogue: [],
        voiceOver: "",
        soundEffects: "水声与风声",
        backgroundMusic: "",
        lighting: "暖色灯笼光与冷色雾光",
        environment: "雾港码头",
        continuityRules: ["灯笼保持右三分之一"],
        characterBindings: [],
        outfitBindings: [],
        sceneBindings: { locationId: "loc-stage541", locationVariantId: "variant-night" },
        propBindings: [{ propId: "prop-lantern", name: "红灯笼", state: "点亮" }],
        sourceReferences: {} as never,
        sourceScriptSceneId: "scene-stage541",
        imagePrompt: "雾港夜码头，一盏红灯笼在木杆上轻轻晃动，电影感，16:9",
        videoPrompt: "红灯笼在雾港夜风中轻轻晃动，暖光穿透薄雾，镜头缓慢推进，画面稳定，16:9",
        keyframeRefs: [],
        status: "draft",
        version: 1,
        locked: false,
        createdAt: now,
        updatedAt: now,
    };
}

function script(episodeId: string, now: string): StudioScriptDocument {
    return {
        id: "script-stage541",
        episodeId,
        episodeNumber: 1,
        title: "雾港灯影",
        logline: "一盏红灯笼在雾港夜里亮起。",
        synopsis: "极简测试镜头：红灯笼、雾、水面。",
        durationTarget: 5,
        durationEstimate: { dialogueSeconds: 0, actionSeconds: 5, transitionSeconds: 0, pauseSeconds: 0, environmentSeconds: 0, totalSeconds: 5, deltaSeconds: 0, note: "" },
        sourceEpisodePlanId: "plan-stage541",
        sourceBlueprintVersion: 1,
        sourceHandoffId: "handoff-source-stage541",
        scriptVersion: 1,
        status: "draft",
        scenes: [{
            sceneId: "scene-stage541", sceneNumber: 1, sceneTitle: "雾港码头", locationId: "loc-stage541",
            locationVariantId: "variant-night", timeOfDay: "夜", environment: "雾港码头", charactersPresent: [],
            props: ["prop-lantern"], scenePurpose: "建立氛围", conflict: "无", action: "灯笼晃动",
            dialogueBlocks: [], transitionIn: "切", transitionOut: "切", continuityNotes: "", createdAt: now, updatedAt: now,
        }],
        characterBindings: [],
        locationBindings: [{ locationId: "loc-stage541", name: "雾港码头", variantId: "variant-night", timeOfDay: "夜", weather: "雾", description: "", sceneIds: ["scene-stage541"] }],
        propBindings: [{ propId: "prop-lantern", name: "红灯笼", holderCharacterId: "", locationId: "loc-stage541", state: "点亮", important: true, sceneIds: ["scene-stage541"] }],
        sourceReferences: {} as never,
        continuityDependencies: [],
        adaptationChanges: [],
        createdAt: now,
        updatedAt: now,
    } as StudioScriptDocument;
}

function continuityRun(version: number, now: string): StudioContinuityRun {
    return {
        id: "continuity-stage541", scope: { type: "episode" }, storyboardVersion: version, checkedAt: now,
        checkedShots: 1, checkedPairs: 0, affectedShotIds: [], issueIds: [],
        counts: { error: 0, warning: 0, suggestion: 0, insufficient: 0 },
    };
}

function reviewFor(doc: StudioStoryboardDocument, now: string): StudioStoryboardReview {
    const base = createEmptyStoryboardReview(doc.episodeId, doc.storyboardVersion, now);
    const seeded = { ...base, continuityRuns: [continuityRun(doc.storyboardVersion, now)] };
    const plan = planStoryboardReviewStatus({
        document: doc,
        review: seeded,
        shotIds: doc.shots.map((item) => item.shotId),
        status: "approved",
        action: "approve",
        expectedVersion: doc.storyboardVersion,
        now,
    });
    if (!plan.ok) throw new Error(`审核夹具失败：${plan.error}`);
    return plan.review;
}

function previewFor(doc: StudioStoryboardDocument, formal: ReturnType<typeof createStoryboardSnapshot>, shotId: string, imageKey: string, projectId: string, episodeId: string): StudioStoryboardPreviewRecord {
    const plan = planStoryboardPreviewGeneration({ document: doc, snapshots: [formal], scope: "shot", kind: "formal", shotIds: [shotId] });
    if (!plan.ok) throw new Error(`预览规划失败：${plan.error}`);
    return createStoryboardPreviewRecord({
        plan, projectId, episodeId, shotId, shotGroupId: "group-stage541",
        prompt: plan.shots[0].prompt, status: "succeeded", storageKey: imageKey,
    });
}

function legacyShot(episodeId: string, shotId: string, imageKey: string, now: string, ratio: string, seconds: string): StudioShot {
    return {
        id: shotId, episodeId, sceneId: "scene-stage541", no: "01", sceneName: "雾港码头", description: "",
        characterNames: [], assetIds: ["loc-stage541", "prop-lantern"], action: "红灯笼在雾中轻轻晃动",
        expression: "无", position: "", orientation: "", environment: "雾港码头", size: "中景", camera: "平视",
        lens: "35mm", movement: "缓慢推进", composition: "灯笼在右三分之一", lighting: "暖色灯笼光与冷色雾光",
        effects: "", line: "", speaker: "", narration: "", ambience: "水声与风声", sfx: "",
        seconds: Number(seconds), imageStatus: "done", videoStatus: "idle", audioStatus: "idle", narrationStatus: "idle", sfxStatus: "idle",
        imageVersions: [], videoVersions: [], audioVersions: [], narrationVersions: [], sfxVersions: [],
        imageRef: imageKey, videoPrompt: "红灯笼在雾港夜风中轻轻晃动，暖光穿透薄雾，镜头缓慢推进，画面稳定，16:9",
        videoRatio: ratio, videoSeconds: seconds,
        createdAt: now, updatedAt: now,
    } as unknown as StudioShot;
}

export async function seedStage541Project(label: string) {
    const now = new Date().toISOString();
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const projectId = `proj-stage541-${label}-${stamp}`;
    const episodeId = `ep-stage541-${label}-${stamp}`;
    const shotId = `shot-stage541-${label}`;
    const imageKey = `image:stage541-${label}-${stamp}`;
    const blob = await paintFirstFrame();
    await setImageBlob(imageKey, blob);

    const ratio = "16:9";
    const seconds = "5";
    const project = createStudioProject({
        title: `Stage 5.4.1 ${label} · 雾港灯影`,
        logline: "雾港夜灯，最小隔离视频回归镜头。",
        targetSeconds: 5,
        episodeCount: 1,
        settings: {
            videoModel: STAGE541_MODEL,
            videoAccountId: STAGE541_ACCOUNT_ID,
            videoRatio: ratio,
            videoSeconds: seconds,
            videoQuality: "自动",
            imageModel: "builtin-doubao::Seedream 5.0 Flash",
            imageRatio: ratio,
            imageQuality: "自动",
        },
    });
    project.id = projectId;
    project.projectStatus = "draft";
    project.currentStep = "video";
    project.stepStates = { ...project.stepStates, analysis: "completed", assets: "completed", script: "completed", review: "completed", video: "active" };
    project.assets = [
        projectAsset("loc-stage541", "scene", "雾港码头"),
        projectAsset("prop-lantern", "prop", "红灯笼"),
    ].map((asset) => ({ ...asset, officialRef: imageKey }));
    project.modelProfiles.selected.video = { channelId: "builtin-doubao", modelId: "Seedance 2.0 Fast" };

    const doc: StudioStoryboardDocument = {
        id: `storyboard-stage541-${label}`, episodeId, episodeNumber: 1,
        sourceScriptId: "script-stage541", sourceScriptVersion: 1,
        sourceEpisodePlanId: "plan-stage541", sourceBlueprintVersion: 1, sourceHandoffId: "handoff-source-stage541",
        storyboardVersion: 5, status: "draft",
        groups: [{
            shotGroupId: "group-stage541", episodeId, sceneId: "scene-stage541", groupNumber: 1, sceneTitle: "雾港码头",
            sharedLayout: "灯笼在右三分之一", characterStartPositions: [], cameraAxis: "静止",
            propStates: "灯笼点亮", timeOfDay: "夜", lighting: "暖色灯笼光与冷色雾光", weather: "雾",
            continuityRules: ["灯笼保持右三分之一"], shotIds: [shotId], reviewedByUser: true, createdAt: now, updatedAt: now,
        }],
        shots: [productionShot(episodeId, shotId, now)],
        checks: [], sourceSceneVersions: { "scene-stage541": 1 }, createdAt: now, updatedAt: now,
    };
    const formal = createStoryboardSnapshot({ document: doc, snapshotType: "formal", basedOnVersion: 5, reason: "Stage 5.4.1 正式快照", createdAt: now });
    const review = reviewFor(doc, now);
    const previews = [previewFor(doc, formal, shotId, imageKey, projectId, episodeId)];

    const episode = project.episodes[0];
    episode.id = episodeId;
    episode.no = 1;
    episode.title = "雾港灯影";
    episode.targetSeconds = 5;
    episode.shots = [legacyShot(episodeId, shotId, imageKey, now, ratio, seconds)];
    episode.production = normalizeEpisodeProduction({
        version: 1,
        script: script(episodeId, now),
        scriptVersions: [],
        storyboard: doc,
        storyboardVersions: [formal],
        storyboardDrafts: [],
        storyboardReview: review,
        storyboardPreviews: previews,
        storyboardRestoreRecords: [],
        checks: [],
        updatedAt: now,
    } as StudioEpisodeProduction, { projectId, episodeNumber: 1 });
    project.updatedAt = now;

    const finalStatus = buildStoryboardFinalStatus({ project, episode, now });
    if (finalStatus.status !== "ready") throw new Error(`最终状态未 ready：${finalStatus.blockingReasons.join("；")}`);
    const handoff = buildStoryboardHandoff({ project, episode, actor: "stage5.4.1-browser-fixture", now });
    if (!handoff) throw new Error("正式交接生成失败");
    episode.production.storyboardHandoff = handoff;

    const store = createIndexedDbStudioStateStore();
    const existing = parseStudioEnvelope(await store.readRaw());
    const projects = (existing?.state?.projects as StudioProject[] | undefined) ?? [];
    const nextEnvelope = {
        ...(existing ?? {}),
        state: { ...(existing?.state ?? {}), projects: [...projects.filter((item) => item.id !== projectId), project], migrationDone: true },
        version: 0,
    };
    await store.transact(() => ({ nextRaw: serializeStudioEnvelope(nextEnvelope), result: true }));

    return {
        projectId,
        episodeId,
        shotId,
        imageKey,
        handoffId: handoff.handoffId,
        handoffVersion: handoff.version,
        ratio,
        seconds,
        shotCount: episode.shots.length,
        imageBytes: blob.size,
    };
}
