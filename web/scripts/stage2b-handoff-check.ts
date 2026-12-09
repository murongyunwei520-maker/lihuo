import "./stage2b-local-storage-stub";

import assert from "node:assert/strict";

import type { NovelAnalysis } from "../src/types/novel";
import type { StudioEpisodePlan, StudioSeriesBlueprint } from "../src/types/studio-adaptation";
import { createStudioProject, normalizeStudioProject } from "../src/lib/studio/factory";
import { createStudioAdaptationWorkspace } from "../src/lib/studio/adaptation-workspace";
import {
    buildStage2BHandoff,
    stage2bPlanVersion,
    syncStage2BHandoff,
    validateStage2BHandoff,
} from "../src/lib/studio/stage2b-handoff";

const project = createStudioProject({ title: "Stage 2B handoff test", targetSeconds: 60, episodeCount: 0 });
const now = "2026-11-26T12:00:00.000Z";
project.novel = {
    id: "novel-handoff",
    file: { name: "handoff.txt", format: "txt", mimeType: "text/plain", bytes: 20, hash: "hash-handoff", lastModified: 0 },
    status: "ready",
    encoding: "utf-8",
    parserVersion: "test",
    importedAt: now,
    updatedAt: now,
    preamble: "",
    chapters: [{ id: "chapter-1", no: 1, title: "第一章", text: "林舟提灯走进雾港。", charStart: 0, charEnd: 9, paragraphStart: 0, paragraphEnd: 0, detectedBy: "heading" }],
    charCount: 9,
    chapterCount: 1,
    warnings: [],
};
const evidence = [{ chapterId: "chapter-1", chapterTitle: "第一章", excerpt: "林舟提灯走进雾港", sourceLocation: { charStart: 0, charEnd: 8 }, confidence: 1, evidenceType: "explicit" as const }];
const analysis: NovelAnalysis = {
    id: "analysis-handoff",
    novelId: "novel-handoff",
    novelHash: "hash-handoff",
    version: 1,
    runId: "run-handoff",
    model: { channelId: "test", modelId: "test", label: "test" },
    modelParams: {},
    createdAt: now,
    updatedAt: now,
    status: "complete",
    profile: { title: "handoff", author: "", genre: "悬疑", worldType: "现实", era: "近代", mainLocations: ["雾港"], mainline: "寻船", coreConflict: "旧案", totalChapters: 1, analyzedChapters: 1, completeness: 100, evidence: [] },
    characters: [{ id: "char-lin", name: "林舟", aliases: [], identity: "", age: "", personality: "", appearance: "", abilities: "", occupation: "", status: "alive", motivation: "", arc: "", firstChapterId: "chapter-1", keyChapterIds: [], fate: "", evidence: [] }],
    relationships: [],
    world: { summary: "", rules: [], powerSystem: "", socialStructure: "", entries: [], evidence: [] },
    scenes: [{ id: "scene-port", name: "雾港", type: "港口", space: "", region: "", organization: "", firstChapterId: "chapter-1", keyChapterIds: [], plotUses: "", stateChanges: [], variants: [], evidence: [] }],
    events: [{ id: "event-arrive", title: "抵达雾港", content: "林舟抵达雾港", chapterId: "chapter-1", participantIds: ["char-lin"], participantNames: ["林舟"], locationId: "scene-port", locationName: "雾港", preconditions: [], results: [], impacts: [], causeEventTitles: [], consequenceEventTitles: [], causeEventIds: [], consequenceEventIds: [], foreshadowingIds: [], evidence: [] }],
    foreshadowings: [],
    warnings: [],
};
project.novelAnalysis = analysis;
project.adaptation = createStudioAdaptationWorkspace(project);
project.adaptation.settings.targetEpisodes = 1;
project.adaptation.settings.targetEpisodeSeconds = 60;
project.adaptation.strategy = {
    id: "strategy-handoff",
    version: 1,
    createdAt: now,
    updatedAt: now,
    reviewStatus: "approved",
    locked: false,
    logline: "林舟在雾港寻找失踪的船。",
    positioningSummary: "悬疑短剧",
    structureStrategy: "单集闭环",
    characterStrategy: "林舟主动查案",
    conflictStrategy: "船帮阻挠",
    foreshadowingStrategy: "钥匙指向沉船",
    endingStrategy: "真相公开",
    episodeCountPlan: "1 集",
    warnings: [],
    changes: [],
    sourceAnalysisVersion: 1,
    sourceNovelHash: "hash-handoff",
};
const blueprint: StudioSeriesBlueprint = {
    id: "blueprint-handoff",
    version: 1,
    createdAt: now,
    updatedAt: now,
    reviewStatus: "approved",
    locked: false,
    title: "雾港夜航",
    theme: "面对旧案",
    logline: "林舟在雾港寻找失踪的船。",
    mainline: "抵达雾港—找到线索—揭开旧案",
    centralConflict: "船帮封锁与真相",
    protagonistGoals: ["找回失踪的船"],
    antagonist: { name: "船帮", motivation: "掩盖旧案", pressure: "封锁航道" },
    relationshipEvolution: "从旁观到并肩",
    stages: [{ id: "stage-1", name: "开端", description: "抵达与调查", fromEpisode: 1, toEpisode: 1 }],
    keyEvents: [{ id: "blueprint-event-1", order: 1, act: "开端", title: "抵达雾港", description: "林舟抵达雾港", episodeHint: "第 1 集", sourceType: "explicit", sourceReferences: { chapterIds: ["chapter-1"], eventIds: ["event-arrive"], sceneIds: [], foreshadowingIds: [], evidence: [evidence] }, adaptationChangeIds: [] }],
    climax: "沉船被找到",
    ending: "真相公开",
    foreshadowingPlan: "钥匙指向沉船",
    characters: [{ characterId: "char-lin", name: "林舟", role: "主角", goal: "寻船", arcSummary: "从回避到主动", entranceEpisode: 1, fate: "活着", sourceType: "explicit" }],
    relationships: [],
    locations: [{ sceneId: "scene-port", name: "雾港", usage: "调查", episodeNumbers: [1] }],
    timeline: "一夜",
    sourceAnalysisVersion: 1,
    sourceNovelHash: "hash-handoff",
};
const plan: StudioEpisodePlan = {
    episodeId: "ep-plan-1",
    episodeNumber: 1,
    episodeTitle: "雾港",
    episodeLogline: "林舟抵达雾港寻找失踪的船。",
    episodeSynopsis: "林舟提灯进入雾港，在旧钟楼找到第一把钥匙。",
    dramaticGoal: "找到失踪船的线索",
    openingHook: "雾港只剩一盏灯",
    mainConflict: "船帮阻止调查",
    keyEvents: [{ id: "plan-event-1", description: "林舟提灯走进雾港", sourceType: "explicit", sourceReferences: { chapterIds: ["chapter-1"], eventIds: ["event-arrive"], sceneIds: ["scene-port"], foreshadowingIds: [], evidence: [evidence] }, adaptationChangeIds: [] }],
    characterAppearances: [{ characterId: "char-lin", name: "林舟", role: "主角", summary: "码头少年" }],
    characterStates: [{ characterId: "char-lin", name: "林舟", location: "雾港", knows: ["船失踪"], unknown: ["旧案真相"], relationships: "独行", physicalState: "正常", abilityState: "熟悉码头", identityState: "船工", present: true, lifeState: "alive" }],
    characterRelationshipChanges: [],
    locations: [{ sceneId: "scene-port", name: "雾港", purpose: "调查" }],
    emotionalProgression: ["警惕", "决心"],
    climax: "找到铜钥匙",
    endingHook: "钥匙开始发烫",
    foreshadowingIntroduced: [],
    foreshadowingAdvanced: [],
    foreshadowingResolved: [],
    continuityDependencies: [],
    estimatedDuration: 60,
    sourceReferences: { chapterIds: ["chapter-1"], eventIds: ["event-arrive"], sceneIds: ["scene-port"], foreshadowingIds: [], evidence: [evidence] },
    adaptationChanges: [],
    reviewStatus: "approved",
    version: 1,
    createdAt: now,
    updatedAt: now,
    locked: false,
    versions: [],
};
project.adaptation.blueprint = blueprint;
project.adaptation.episodePlans = [plan];
project.adaptation.versionNumber = 1;
const synced = syncStage2BHandoff(project, project.adaptation);
project.adaptation = synced;
assert.ok(synced.handoff, "同步后必须持久化 handoff");
assert.equal(synced.handoff.snapshotId, buildStage2BHandoff(project, synced)!.snapshotId, "handoff 快照 ID 必须稳定");
assert.ok(synced.handoff.handoffId.startsWith("sbh-"), "handoffId 必须可追溯");

const valid = validateStage2BHandoff(project);
assert.equal(valid.ok, true, `完整 2B 交接必须通过：${valid.errors.map((item) => item.message).join("；")}`);
assert.ok(valid.handoff?.handoffId, "通过后必须返回持久化 handoff");

const missing = validateStage2BHandoff({ ...project, adaptation: { ...project.adaptation, handoff: undefined } });
assert.equal(missing.ok, false);
assert.ok(missing.errors.some((item) => item.code === "handoff_missing"), "缺少持久化 handoff 必须阻止");

const missingPlan = validateStage2BHandoff({ ...project, adaptation: { ...project.adaptation, episodePlans: [] } });
assert.ok(missingPlan.errors.some((item) => item.code === "plan_missing"), "删除分集规划必须阻止");

const pendingPlan = validateStage2BHandoff({ ...project, adaptation: { ...project.adaptation, episodePlans: [{ ...plan, reviewStatus: "pending_review" }] } });
assert.ok(pendingPlan.errors.some((item) => item.code === "plan_review_pending"), "未审核分集规划必须阻止");

const keyless = validateStage2BHandoff({ ...project, adaptation: { ...project.adaptation, episodePlans: [{ ...plan, keyEvents: [] }] } });
assert.ok(keyless.errors.some((item) => item.code === "plan_key_events_missing"), "没有核心事件必须阻止");

const stale = validateStage2BHandoff({ ...project, adaptation: { ...project.adaptation, episodePlans: [{ ...plan, episodeTitle: "改动标题" }] } });
assert.ok(stale.errors.some((item) => item.code === "handoff_stale"), "内容变化未重新保存 handoff 必须阻止");
assert.notEqual(stage2bPlanVersion({ ...project.adaptation, episodePlans: [{ ...plan, episodeTitle: "改动标题" }] }), stage2bPlanVersion(project.adaptation));

const blueprintStale = validateStage2BHandoff({ ...project, adaptation: { ...project.adaptation, blueprint: { ...blueprint, theme: "未重新审核的蓝图改动" } } });
assert.ok(blueprintStale.errors.some((item) => item.code === "handoff_stale"), "蓝图内容变化但版本未变也必须阻止");

const strategyStale = validateStage2BHandoff({ ...project, adaptation: { ...project.adaptation, strategy: { ...project.adaptation.strategy!, structureStrategy: "未重新审核的结构改动" } } });
assert.ok(strategyStale.errors.some((item) => item.code === "handoff_stale"), "改编方案内容变化但版本未变也必须阻止");

const tamperedHandoff = structuredClone(project);
tamperedHandoff.adaptation!.handoff!.episodePlans = [{ ...tamperedHandoff.adaptation!.handoff!.episodePlans[0], episodeTitle: "被篡改的分集标题" }];
const payloadMismatch = validateStage2BHandoff(tamperedHandoff);
assert.ok(payloadMismatch.errors.some((item) => item.code === "handoff_payload_mismatch"), "handoff 载荷被篡改但快照 ID 未变时必须阻止");

const wrongProject = validateStage2BHandoff({ ...project, id: "other-project" });
assert.ok(wrongProject.errors.some((item) => item.code === "handoff_project_mismatch"), "不能跨项目读取 handoff");

const wrongAnalysis = validateStage2BHandoff({ ...project, novelAnalysis: { ...analysis, version: 2 } });
assert.ok(wrongAnalysis.errors.some((item) => item.code === "analysis_version_mismatch"), "分析版本不一致必须阻止");

const partialAnalysis = validateStage2BHandoff({ ...project, novelAnalysis: { ...analysis, status: "partial" } });
assert.ok(partialAnalysis.errors.some((item) => item.code === "analysis_incomplete"), "部分完成的分析不能进入 Stage 3");

const foreignAnalysis = validateStage2BHandoff({ ...project, novelAnalysis: { ...analysis, novelHash: "other-hash" } });
assert.ok(foreignAnalysis.errors.some((item) => item.code === "analysis_novel_mismatch"), "分析档案与当前小说 hash 不一致必须阻止");

const legacyWithoutHandoff = normalizeStudioProject(JSON.parse(JSON.stringify({ ...project, adaptation: { ...project.adaptation, handoff: undefined } })));
assert.equal(legacyWithoutHandoff.adaptation?.handoff, undefined, "读取旧项目不能伪造 handoff");
assert.equal(validateStage2BHandoff(legacyWithoutHandoff).ok, false, "旧项目缺少 handoff 仍必须阻止");

const roundtrip = normalizeStudioProject(JSON.parse(JSON.stringify(project)));
assert.ok(roundtrip.adaptation?.handoff, "刷新/重新打开后必须从持久化数据恢复 handoff");
assert.equal(validateStage2BHandoff(roundtrip).ok, true, "刷新后有效 handoff 必须继续通过");

console.log(JSON.stringify({
    ok: true,
    handoffId: valid.handoff?.handoffId,
    snapshotId: valid.handoff?.snapshotId,
    checks: {
        valid: valid.ok,
        missing: missing.ok,
        missingPlan: missingPlan.ok,
        pendingPlan: pendingPlan.ok,
        keyless: keyless.ok,
        stale: stale.ok,
        blueprintStale: blueprintStale.ok,
        strategyStale: strategyStale.ok,
        payloadMismatch: payloadMismatch.ok,
        wrongProject: wrongProject.ok,
        wrongAnalysis: wrongAnalysis.ok,
        partialAnalysis: partialAnalysis.ok,
        foreignAnalysis: foreignAnalysis.ok,
        legacy: validateStage2BHandoff(legacyWithoutHandoff).ok,
        roundtrip: validateStage2BHandoff(roundtrip).ok,
    },
}, null, 2));
