// Stage 4E 确定性测试：预览版本隔离、字段级差异、安全恢复计划、恢复执行与失败中止。
// 不调用图片模型，不使用真实 IndexedDB；真实浏览器/IDB 证据必须另记。

import "./stage2b-local-storage-stub";
import assert from "node:assert/strict";

import { createStudioProject } from "../src/lib/studio/factory";
import { createStoryboardSnapshot, storyboardContentHash } from "../src/lib/studio/storyboard-snapshots";
import { normalizeEpisodeProduction } from "../src/lib/studio/production-workspace";
import { createEmptyStoryboardReview, effectiveShotReviewStatus, planStoryboardReviewStatus } from "../src/lib/studio/review-engine";
import { planStoryboardPreviewGeneration, createStoryboardPreviewRecord, validateStoryboardPreviewReference, normalizeStoryboardPreviews, latestPreviewForShot, latestPreviewAttemptForShot } from "../src/lib/studio/storyboard-preview";
import { diffStoryboardVersions } from "../src/lib/studio/storyboard-version-diff";
import { planStoryboardRestore } from "../src/lib/studio/storyboard-restore";
import { restoreStoryboardVersionSafe } from "../src/lib/studio/production-actions";
import { persistStoryboardPreviewRecord } from "../src/lib/studio/stage4e-preview-actions";
import { parseStudioEnvelope, type StudioStatePlan, type StudioStateStore } from "../src/lib/studio-store-persistence";
import { useStudioStore } from "../src/stores/use-studio-store";
import type { StudioAsset, StudioEpisodeProduction, StudioProject } from "../src/types/studio";
import type { StudioProductionShot, StudioScriptDocument, StudioStoryboardDocument, StudioStoryboardPreviewRecord, StudioStoryboardReview, StudioStoryboardVersion } from "../src/types/studio-production";

const now = "2026-11-26T08:00:00.000Z";
const targetCreatedAt = "2026-11-24T08:00:00.000Z";

function shot(shotId: string, shotNumber: number, overrides: Partial<StudioProductionShot> = {}): StudioProductionShot {
    const base: StudioProductionShot = {
        shotId,
        episodeId: "ep-4e",
        sceneId: "scene-a",
        shotGroupId: "group-a",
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

function group(shotGroupId: string, shotIds: string[], sceneId = "scene-a") {
    return {
        shotGroupId,
        episodeId: "ep-4e",
        sceneId: sceneId,
        groupNumber: 1,
        sceneTitle: "码头入口",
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

function board(version: number, overrides: { count?: number; target?: boolean } = {}): StudioStoryboardDocument {
    const count = overrides.count ?? 3;
    const shots = Array.from({ length: count }, (_, index) => shot(`shot-${String.fromCharCode(97 + index)}`, index + 1, {
        action: index === 0 && !overrides.target ? "人工修改后的动作" : `动作${index + 1}`,
        manualEditedAt: index === 0 && !overrides.target ? "2026-11-25T08:00:00.000Z" : undefined,
        manualEditedFields: index === 0 && !overrides.target ? ["action"] : undefined,
        duration: 6 + index,
    }));
    return {
        id: "storyboard-4e",
        episodeId: "ep-4e",
        episodeNumber: 1,
        sourceScriptId: "script-4e",
        sourceScriptVersion: 1,
        sourceEpisodePlanId: "plan-4e",
        sourceBlueprintVersion: 1,
        sourceHandoffId: "handoff-4e",
        storyboardVersion: version,
        status: "draft",
        groups: count === 1 ? [group("group-a", ["shot-a"], "scene-a")] : [group("group-a", shots.slice(0, 2).map((item) => item.shotId), "scene-a"), group("group-b", shots.slice(2).map((item) => item.shotId), "scene-b")],
        shots: shots.map((item, index) => index < 2 ? item : { ...item, shotGroupId: "group-b", sceneId: "scene-b" }),
        checks: [],
        sourceSceneVersions: { "scene-a": 1, "scene-b": 1 },
        createdAt: now,
        updatedAt: now,
    };
}

function script(): StudioScriptDocument {
    return {
        id: "script-4e",
        episodeId: "ep-4e",
        episodeNumber: 1,
        title: "第一集",
        logline: "林舟接过钥匙",
        synopsis: "码头夜雾中交接钥匙。",
        durationTarget: 30,
        durationEstimate: { dialogueSeconds: 6, actionSeconds: 12, transitionSeconds: 0, pauseSeconds: 0, environmentSeconds: 0, totalSeconds: 30, deltaSeconds: 0, note: "" },
        sourceEpisodePlanId: "plan-4e",
        sourceBlueprintVersion: 1,
        sourceHandoffId: "handoff-4e",
        scriptVersion: 1,
        status: "draft",
        scenes: [
            {
                sceneId: "scene-a", sceneNumber: 1, sceneTitle: "码头入口", locationId: "loc-a", locationVariantId: "variant-night", timeOfDay: "夜", environment: "潮湿码头", charactersPresent: ["char-a", "char-b"], props: ["prop-key"], scenePurpose: "交接", conflict: "试探", action: "递交钥匙", dialogueBlocks: [], transitionIn: "切", transitionOut: "切", continuityNotes: "钥匙在左手", createdAt: now, updatedAt: now,
            },
            {
                sceneId: "scene-b", sceneNumber: 2, sceneTitle: "钟楼底层", locationId: "loc-a", locationVariantId: "variant-night", timeOfDay: "夜", environment: "钟楼", charactersPresent: ["char-a"], props: [], scenePurpose: "发现", conflict: "犹豫", action: "抬头", dialogueBlocks: [], transitionIn: "切", transitionOut: "切", continuityNotes: "", createdAt: now, updatedAt: now,
            },
        ],
        characterBindings: [
            { characterId: "char-a", name: "林舟", role: "引航员", costume: "深灰风衣", look: "", sceneIds: ["scene-a", "scene-b"] },
            { characterId: "char-b", name: "守钟人", role: "修钟师", costume: "旧呢帽", look: "", sceneIds: ["scene-a", "scene-b"] },
        ],
        locationBindings: [{ locationId: "loc-a", name: "码头", variantId: "variant-night", timeOfDay: "夜", weather: "雾", description: "", sceneIds: ["scene-a", "scene-b"] }],
        propBindings: [{ propId: "prop-key", name: "铜钥匙", holderCharacterId: "char-a", locationId: "loc-a", state: "发热", important: true, sceneIds: ["scene-a", "scene-b"] }],
        sourceReferences: {} as never,
        continuityDependencies: [],
        adaptationChanges: [],
        createdAt: now,
        updatedAt: now,
    } as StudioScriptDocument;
}

function asset(id: string, kind: StudioAsset["kind"], name: string): StudioAsset {
    return { id, kind, name, role: "", description: "", age: "", face: "", hair: "", body: "", costume: "", layout: "", environment: "", timeOfDay: "", weather: "", lighting: "", material: "", versions: [], createdAt: now, updatedAt: now };
}

function assets(): StudioAsset[] {
    return [
        asset("char-a", "character", "林舟"),
        asset("char-b", "character", "守钟人"),
        asset("outfit-a", "costume", "深灰风衣"),
        asset("loc-a", "scene", "码头"),
        asset("prop-key", "prop", "铜钥匙"),
    ];
}

function reviewFor(doc: StudioStoryboardDocument): StudioStoryboardReview {
    const base = createEmptyStoryboardReview(doc.episodeId, doc.storyboardVersion, now);
    const plan = planStoryboardReviewStatus({
        document: doc,
        review: base,
        shotIds: doc.shots.map((item) => item.shotId),
        status: "approved",
        action: "approve",
        expectedVersion: doc.storyboardVersion,
        now,
    });
    assert.equal(plan.ok, true, "测试审核夹具必须能通过");
    return plan.review;
}

function previewFor(doc: StudioStoryboardDocument, snapshots: StudioStoryboardVersion[], kind: "temporary" | "review" | "formal", key: string): StudioStoryboardPreviewRecord {
    const plan = planStoryboardPreviewGeneration({ document: doc, snapshots, scope: "shot", kind, shotIds: ["shot-a"] });
    assert.equal(plan.ok, true, "预览规划必须成功");
    if (!plan.ok) throw new Error(plan.error);
    return createStoryboardPreviewRecord({ plan, projectId: "proj-4e", episodeId: "ep-4e", shotId: "shot-a", shotGroupId: "group-a", prompt: plan.shots[0].prompt, status: "succeeded", storageKey: key });
}

function projectFor(current: StudioStoryboardDocument, snapshots: StudioStoryboardVersion[], review: StudioStoryboardReview, previews: StudioStoryboardPreviewRecord[], projectAssets = assets()): StudioProject {
    const project = createStudioProject({ title: "Stage 4E 确定性项目", targetSeconds: 60, episodeCount: 1 });
    project.id = "proj-4e";
    project.assets = projectAssets;
    const episode = project.episodes[0];
    episode.id = "ep-4e";
    episode.no = 1;
    episode.title = "第一集";
    episode.production = normalizeEpisodeProduction({
        version: 1,
        script: script(),
        scriptVersions: [],
        storyboard: current,
        storyboardVersions: snapshots,
        storyboardDrafts: [],
        storyboardReview: review,
        storyboardPreviews: previews,
        storyboardRestoreRecords: [],
        checks: [],
        updatedAt: now,
    } as StudioEpisodeProduction, { projectId: project.id, episodeId: episode.id, episodeNumber: 1 });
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
            if (this.failNextVerification) throw new Error("模拟备份校验失败，事务未提交");
            this.counters.writes += 1;
            state.verify?.(state.nextRaw, state.nextRaw);
            this.raw = state.nextRaw;
        }
        return state.result;
    }
    async readRaw() { return this.raw; }
}

const current = board(5);
const target = board(3, { target: true });
const currentFormal = createStoryboardSnapshot({ document: current, snapshotType: "formal", basedOnVersion: 5, reason: "当前正式 v5", createdAt: now });
const targetFormal = createStoryboardSnapshot({ document: target, snapshotType: "formal", basedOnVersion: 3, reason: "目标正式 v3", createdAt: targetCreatedAt });
const currentReview = reviewFor(current);
const currentPreview = previewFor(current, [currentFormal], "formal", "media/storyboard-v5.png");
const targetPreview = previewFor(target, [targetFormal], "review", "media/storyboard-v3.png");
const snapshots = [currentFormal, targetFormal];
const project = projectFor(current, snapshots, currentReview, [currentPreview, targetPreview]);

// 1–4：单镜 / 批量 / 整集 / 九宫格规划与预览版本隔离
const single = planStoryboardPreviewGeneration({ document: current, snapshots, scope: "shot", kind: "review", shotIds: ["shot-a"] });
assert.equal(single.ok, true);
assert.equal(single.ok && single.shots.length, 1);
const badSingle = planStoryboardPreviewGeneration({ document: current, snapshots, scope: "shot", kind: "review", shotIds: ["shot-a", "shot-b"] });
assert.equal(badSingle.ok, false);
const selection = planStoryboardPreviewGeneration({ document: current, snapshots, scope: "selection", kind: "review", shotIds: ["shot-a", "shot-b"] });
assert.equal(selection.ok, true);
assert.equal(selection.ok && selection.shots.length, 2);
const episodePlan = planStoryboardPreviewGeneration({ document: current, snapshots, scope: "episode", kind: "review" });
assert.equal(episodePlan.ok, true);
assert.equal(episodePlan.ok && episodePlan.shots.length, 3);
const tenShotBoard = board(5, { count: 10 });
const grid = planStoryboardPreviewGeneration({ document: tenShotBoard, snapshots, scope: "grid", kind: "review" });
assert.equal(grid.ok, true);
assert.equal(grid.ok && grid.shots.length, 9, "九宫格最多九镜");
const noSnapshotFormal = planStoryboardPreviewGeneration({ document: current, snapshots: [], scope: "shot", kind: "formal", shotIds: ["shot-a"] });
assert.equal(noSnapshotFormal.ok, false, "正式预览必须有 formal 快照");
assert.equal(validateStoryboardPreviewReference(currentPreview, current, snapshots).ok, true);
assert.equal(validateStoryboardPreviewReference(targetPreview, current, snapshots).ok, false);
assert.match(String((validateStoryboardPreviewReference(targetPreview, current, snapshots) as { reason?: string }).reason), /v3/);
const fakeFormal: StudioStoryboardPreviewRecord = { ...currentPreview, storyboardSnapshotId: undefined, previewId: "fake-formal" };
assert.equal(validateStoryboardPreviewReference(fakeFormal, current, snapshots).ok, false);
const normalizedPreviews = normalizeStoryboardPreviews([{ ...currentPreview, status: "unknown" as never }]);
assert.equal(normalizedPreviews[0].status, "failed", "未知预览状态不得升级为成功");

// 5：字段级差异，必须能定位到镜头和字段
const diffTarget = JSON.parse(JSON.stringify(target)) as StudioStoryboardDocument;
diffTarget.storyboardVersion = 3;
diffTarget.groups[0].sharedLayout = "新布局：林舟退到右侧";
diffTarget.groups[0].shotIds = ["shot-b", "shot-a"];
diffTarget.shots[0].duration = 3;
diffTarget.shots[0].composition = "新构图";
diffTarget.shots[0].foreground = "新前景";
diffTarget.shots[0].lighting = "暖色顶光";
diffTarget.shots[0].environment = "暴雨码头";
diffTarget.shots[0].imagePrompt = "新的图像提示词";
diffTarget.shots[0].outfitBindings = [{ characterId: "char-a", outfitId: "outfit-b" }];
diffTarget.shots[0].sceneBindings = { locationId: "loc-a", locationVariantId: "variant-dawn" };
diffTarget.shots[0].propBindings = [{ propId: "prop-key", name: "铜钥匙", state: "冷却" }];
diffTarget.shots[0].dialogue = [{ characterId: "char-a", speaker: "林舟", text: "新对白", delivery: "低声" }];
diffTarget.shots[0].soundEffects = "雨声";
const diff = diffStoryboardVersions({ current, target: diffTarget, currentPreviews: [currentPreview], targetPreviews: [targetPreview] });
assert.equal(diff.summary.currentShots, 3);
assert.equal(diff.summary.targetShots, 3);
assert.equal(diff.order.changed, true);
const shotADiff = diff.shots.find((item) => item.shotId === "shot-a");
assert.ok(shotADiff);
for (const path of ["duration", "composition", "foreground", "lighting", "environment", "imagePrompt", "outfitBindings", "sceneBindings", "propBindings", "dialogue", "soundEffects", "previewRefs", "order"]) {
    assert.ok(shotADiff.fields.some((field) => field.path === path), `差异必须包含字段 ${path}`);
}
assert.ok(diff.groups.find((item) => item.shotGroupId === "group-a")?.fields.some((field) => field.path === "sharedLayout"));
assert.ok(diff.shots.every((item) => item.shotId));
assert.ok(diff.shots.find((item) => item.shotId === "shot-a")?.fields.every((field) => field.label && field.path));

// 5.1：文档级元数据也必须进入字段差异，不能只比较镜头 / 组
const documentDiffTarget = JSON.parse(JSON.stringify(target)) as StudioStoryboardDocument;
documentDiffTarget.sourceHandoffId = "sbh-different";
documentDiffTarget.status = "needs_revision";
const documentDiff = diffStoryboardVersions({ current, target: documentDiffTarget });
assert.ok(documentDiff.documentFields.some((field) => field.path === "sourceHandoffId"), "文档来源交接变化必须进入差异");
assert.ok(documentDiff.documentFields.some((field) => field.path === "status"), "文档状态变化必须进入差异");

// 5.2：九宫格超过 9 镜必须显式记录被省略的镜头，不能静默截断
const gridDocument = JSON.parse(JSON.stringify(current)) as StudioStoryboardDocument;
gridDocument.shots = Array.from({ length: 11 }, (_, index) => ({ ...current.shots[0], shotId: `grid-shot-${index + 1}`, shotNumber: index + 1 }));
gridDocument.groups = [{ ...current.groups[0], shotIds: gridDocument.shots.map((shot) => shot.shotId) }];
const gridPlan = planStoryboardPreviewGeneration({ document: gridDocument, snapshots, scope: "grid", kind: "review" });
assert.ok(gridPlan.ok, "九宫格预览计划必须成功");
assert.equal(gridPlan.shots.length, 9);
assert.equal(gridPlan.requestedShotCount, 11);
assert.equal(gridPlan.omittedShotIds.length, 2);

// 6–9：人工编辑保护、资产 invalid / unverified、备份要求
const baseRestore = {
    projectId: "proj-4e",
    episodeId: "ep-4e",
    current,
    snapshots,
    snapshot: targetFormal,
    assets: assets(),
    script: script(),
    review: currentReview,
    previews: [currentPreview, targetPreview],
    expectedVersion: 5,
};
const noAck = planStoryboardRestore(baseRestore);
assert.equal(noAck.ok, false);
assert.equal(noAck.requiresManualOverride, true);
assert.ok(noAck.checks.manualConflicts.some((conflict) => conflict.shotId === "shot-a" && conflict.fields.some((field) => field.path === "action")));
assert.equal(noAck.checks.backupRequired, true);
assert.equal(noAck.checks.assetStatus, "unverified");
assert.equal(noAck.checks.auditImpact.willRequireReReview, true);
assert.equal(noAck.checks.continuityWillRun, true);

const ack = planStoryboardRestore({ ...baseRestore, acknowledgeManualOverwrite: true });
assert.equal(ack.ok, true);
if (!ack.ok) throw new Error(ack.error);
assert.equal(ack.newVersion, 6);
assert.equal(ack.backup.document.storyboardVersion, 5);
assert.equal(ack.formal.document.storyboardVersion, 6);
assert.equal(ack.restored.shots[0].action, target.shots[0].action);
assert.equal(ack.continuity.storyboardVersion, 6);
assert.equal(ack.checks.manualConflicts.length, 1);
assert.equal(ack.checks.assetStatus, "unverified");

const invalidAssets = assets().filter((item) => item.id !== "char-a");
const invalidCurrent = board(5);
const invalidSnapshot = createStoryboardSnapshot({ document: invalidCurrent, snapshotType: "formal", basedOnVersion: 5, reason: "无人物资产目标", createdAt: now });
const invalidPlan = planStoryboardRestore({ ...baseRestore, current: invalidCurrent, snapshot: invalidSnapshot, snapshots: [invalidSnapshot], review: reviewFor(invalidCurrent), previews: [], assets: invalidAssets });
assert.equal(invalidPlan.ok, false);
assert.equal(invalidPlan.checks.assetStatus, "invalid");
assert.ok(invalidPlan.checks.blockers.some((item) => item.includes("人物")));

const sameVersion = planStoryboardRestore({
    ...baseRestore,
    snapshot: currentFormal,
    expectedVersion: 5,
    review: currentReview,
    assets: assets(),
});
assert.equal(sameVersion.ok, true, "同一版本内容恢复也必须走新版本与备份");
if (!sameVersion.ok) throw new Error(sameVersion.error);
assert.equal(sameVersion.checks.targetVersion, 5);
assert.equal(sameVersion.checks.manualConflicts.length, 0);

// 10–12：真实执行层的内存事务测试；真实 IndexedDB 另记
useStudioStore.setState({ projects: [project] });
const successStore = new MemoryStore(envelope(project));
const success = await restoreStoryboardVersionSafe("proj-4e", "ep-4e", targetFormal.snapshotId, { expectedVersion: 5, acknowledgeManualOverwrite: true, store: successStore });
assert.equal(success.ok, true, success.error);
assert.equal(success.newVersion, 6);
assert.equal(success.manualOverride, true);
const savedProjects = parseStudioEnvelope(successStore.raw)?.state?.projects as StudioProject[] | undefined;
const savedEpisode = savedProjects?.[0]?.episodes.find((item) => item.id === "ep-4e");
assert.ok(savedEpisode?.production?.storyboard);
assert.equal(success.backupSnapshotId, savedEpisode.production.storyboardVersions[0]?.snapshotId);
assert.equal(savedEpisode.production.storyboardVersions[0]?.snapshotType, "backup");
assert.equal(savedEpisode.production.storyboard.storyboardVersion, 6);
assert.equal(savedEpisode.production.storyboard.shots[0].action, target.shots[0].action);
assert.equal(savedEpisode.production.storyboardRestoreRecords?.length, 1);
assert.equal(savedEpisode.production.storyboardRestoreRecords?.[0].status, "committed");
assert.equal(savedEpisode.production.storyboardReview?.storyboardVersion, 6);
assert.equal(effectiveShotReviewStatus(savedEpisode.production.storyboard, savedEpisode.production.storyboardReview, savedEpisode.production.storyboard.shots[0]), "stale", "恢复后旧审核必须 stale");
assert.ok((savedEpisode.production.storyboardReview?.audits?.length ?? 0) >= (currentReview.audits?.length ?? 0), "历史审核不能丢失");
assert.ok(savedEpisode.production.storyboardReview?.continuityRuns?.some((run) => run.storyboardVersion === 6), "恢复后连续性检查必须绑定新版本");
assert.equal(storyboardContentHash(savedEpisode.production.storyboard), storyboardContentHash(ack.restored));

// 13：备份/提交校验失败中止，旧数据不变
const failureProject = projectFor(board(5), [targetFormal, currentFormal], currentReview, [currentPreview]);
useStudioStore.setState({ projects: [failureProject] });
const beforeRaw = envelope(failureProject);
const failureStore = new MemoryStore(beforeRaw);
failureStore.failNextVerification = true;
const failed = await restoreStoryboardVersionSafe("proj-4e", "ep-4e", targetFormal.snapshotId, { expectedVersion: 5, acknowledgeManualOverwrite: true, store: failureStore });
assert.equal(failed.ok, false);
assert.equal(await failureStore.readRaw(), beforeRaw, "校验失败必须阻止提交，不能部分成功");
assert.equal(true, /备份|失败|abort|校验/.test(String(failed.error)));

// 14：并发版本不一致拒绝
const conflictProject = projectFor(board(5), [targetFormal, currentFormal], currentReview, [currentPreview]);
useStudioStore.setState({ projects: [conflictProject] });
const conflictStore = new MemoryStore(envelope(conflictProject));
const conflict = await restoreStoryboardVersionSafe("proj-4e", "ep-4e", targetFormal.snapshotId, { expectedVersion: 4, acknowledgeManualOverwrite: true, store: conflictStore });
assert.equal(conflict.ok, false);
assert.equal(conflict.checks?.currentVersion, 5);
assert.equal(conflict.conflict?.currentVersion, 5);
assert.equal(conflictStore.raw, envelope(conflictProject), "版本冲突不能写入任何内容");

// 15：预览记录事务写入 + 生成期间版本变化必须降级为 failed
const previewProject = projectFor(board(5), [currentFormal], currentReview, []);
useStudioStore.setState({ projects: [previewProject] });
const previewStore = new MemoryStore(envelope(previewProject));
const persisted = await persistStoryboardPreviewRecord({ projectId: "proj-4e", episodeId: "ep-4e", record: previewFor(board(5), [currentFormal], "formal", "media/preview-new.png"), store: previewStore });
assert.equal(persisted.ok, true);
assert.equal(persisted.record?.status, "succeeded");
const persistedProjects = parseStudioEnvelope(previewStore.raw)?.state?.projects as StudioProject[] | undefined;
assert.equal(persistedProjects?.[0].episodes[0].production?.storyboardPreviews?.length, 1);

const changedVersionProject = projectFor(board(6), [currentFormal], currentReview, []);
useStudioStore.setState({ projects: [changedVersionProject] });
const changedStore = new MemoryStore(envelope(changedVersionProject));
const stalePreview = await persistStoryboardPreviewRecord({ projectId: "proj-4e", episodeId: "ep-4e", record: previewFor(board(5), [currentFormal], "formal", "media/preview-stale.png"), store: changedStore });
assert.equal(stalePreview.ok, true);
assert.equal(stalePreview.record?.status, "failed");
assert.match(String(stalePreview.record?.error), /生成期间正式分镜已变为 v6/);
const changedSaved = parseStudioEnvelope(changedStore.raw)?.state?.projects as StudioProject[] | undefined;
assert.equal(changedSaved?.[0].episodes[0].production?.storyboardPreviews?.[0].status, "failed");
const failedRecord = stalePreview.record!;
assert.equal(latestPreviewAttemptForShot({ previews: [failedRecord], shotId: "shot-a" })?.status, "failed", "失败预览必须仍可在 UI 被识别");
assert.equal(latestPreviewForShot({ previews: [failedRecord], document: board(5), snapshots: [currentFormal], shotId: "shot-a" }), undefined, "失败预览不能被当作有效当前预览");

// 16：旧项目缺失新增字段时归一化为空数组，不丢旧分镜
const legacy = normalizeEpisodeProduction({
    version: 1,
    scriptVersions: [],
    storyboard: current,
    storyboardVersions: [targetFormal],
    storyboardDrafts: [],
    checks: [],
    updatedAt: now,
} as StudioEpisodeProduction, { projectId: "proj-legacy", episodeId: "ep-4e", episodeNumber: 1 });
assert.deepEqual(legacy.storyboardPreviews, []);
assert.deepEqual(legacy.storyboardRestoreRecords, []);
assert.equal(legacy.storyboard?.storyboardVersion, 5);

console.log("Stage 4E core checks: PASS");
console.log(JSON.stringify({
    previewPlans: { single: single.ok, selection: selection.ok, episode: episodePlan.ok, grid: grid.ok },
    diffFields: shotADiff.fields.map((field) => field.path),
    restore: { version: success.newVersion, stale: true, continuity: true },
    previewPersist: { success: persisted.record?.status, stale: stalePreview.record?.status, failedVisible: latestPreviewAttemptForShot({ previews: [failedRecord], shotId: "shot-a" })?.status },
}, null, 2));
