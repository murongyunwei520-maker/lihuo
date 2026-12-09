// Stage 2B → Stage 3 的唯一交接协议。
// 2B 只把“当前工作区的正式快照”保存为 handoff；Stage 3 只读取持久化 handoff 并做完整校验。
// 这里不生成蓝图、不补分集规划，也不调用模型。

import { revalidateAdaptationWorkspace } from "./adaptation-schema";
import { simpleHash } from "./novel-chapters";
import type { StudioProject } from "@/types/studio";
import type {
    StudioAdaptationHandoff,
    StudioAdaptationWorkspace,
} from "@/types/studio-adaptation";

const nowIso = () => new Date().toISOString();

export type Stage2BHandoffIssueCode =
    | "handoff_missing"
    | "handoff_stale"
    | "handoff_payload_mismatch"
    | "handoff_not_ready"
    | "handoff_project_mismatch"
    | "analysis_missing"
    | "analysis_incomplete"
    | "analysis_novel_mismatch"
    | "analysis_version_mismatch"
    | "analysis_hash_mismatch"
    | "blueprint_missing"
    | "strategy_missing"
    | "blueprint_version_mismatch"
    | "plan_missing"
    | "plan_episode_missing"
    | "plan_episode_extra"
    | "plan_count_mismatch"
    | "plan_id_missing"
    | "plan_id_duplicate"
    | "plan_key_events_missing"
    | "plan_character_empty"
    | "plan_character_ref_invalid"
    | "plan_location_ref_invalid"
    | "plan_foreshadowing_ref_invalid"
    | "plan_review_pending"
    | "blueprint_review_pending"
    | "strategy_review_pending"
    | "high_risk_unconfirmed"
    | "check_error_open";

export type Stage2BHandoffIssue = {
    code: Stage2BHandoffIssueCode;
    message: string;
    severity: "error" | "warning";
    repairStep: "analysis" | "adaptation";
    episodeNumber?: number;
};

export type Stage2BHandoffValidation = {
    ok: boolean;
    handoff?: StudioAdaptationHandoff;
    issues: Stage2BHandoffIssue[];
    errors: Stage2BHandoffIssue[];
    warnings: Stage2BHandoffIssue[];
};

function stableValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stableValue);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
            .filter(([, item]) => item !== undefined)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, item]) => [key, stableValue(item)]),
    );
}

function stableJson(value: unknown) {
    return JSON.stringify(stableValue(value));
}

/** 2B 工作区完整内容签名：蓝图、方案、分集、人物弧、伏笔、改编变更、检查结果任一漂移都让旧交接失效。 */
function stage2bWorkspaceSignature(value: StudioAdaptationWorkspace) {
    const { handoff: _handoff, updatedAt: _updatedAt, ...content } = value;
    return simpleHash(stableJson(content));
}

function analysisHash(project: StudioProject) {
    return project.novel?.file.hash ?? "";
}

/** 分集规划内容的稳定签名；版本号没涨但内容被改动时也必须让旧 handoff 失效。 */
export function stage2bPlanVersion(value: StudioAdaptationWorkspace) {
    return simpleHash(stableJson(value.episodePlans.map((plan) => ({
        episodeId: plan.episodeId,
        episodeNumber: plan.episodeNumber,
        episodeTitle: plan.episodeTitle,
        episodeLogline: plan.episodeLogline,
        episodeSynopsis: plan.episodeSynopsis,
        dramaticGoal: plan.dramaticGoal,
        openingHook: plan.openingHook,
        mainConflict: plan.mainConflict,
        version: plan.version,
        keyEvents: plan.keyEvents,
        characterAppearances: plan.characterAppearances,
        characterStates: plan.characterStates,
        characterRelationshipChanges: plan.characterRelationshipChanges,
        locations: plan.locations,
        emotionalProgression: plan.emotionalProgression,
        climax: plan.climax,
        endingHook: plan.endingHook,
        foreshadowingIntroduced: plan.foreshadowingIntroduced,
        foreshadowingAdvanced: plan.foreshadowingAdvanced,
        foreshadowingResolved: plan.foreshadowingResolved,
        continuityDependencies: plan.continuityDependencies,
        estimatedDuration: plan.estimatedDuration,
        sourceReferences: plan.sourceReferences,
        adaptationChanges: plan.adaptationChanges,
    }))));
}

/** handoff 身份只取当前工作区、原著分析版本和正式审核状态，不取渲染时间。 */
export function stage2bSnapshotId(project: StudioProject, value: StudioAdaptationWorkspace) {
    return `handoff-${simpleHash(stableJson({
        projectId: project.id,
        analysisVersion: project.novelAnalysis?.version ?? 0,
        analysisHash: analysisHash(project),
        blueprintId: value.blueprint?.id ?? "",
        blueprintVersion: value.blueprint?.version ?? 0,
        blueprintReviewStatus: value.blueprint?.reviewStatus ?? "",
        blueprintLocked: Boolean(value.blueprint?.locked),
        strategyReviewStatus: value.strategy?.reviewStatus ?? "",
        packageVersion: value.versionNumber,
        contentSignature: stage2bWorkspaceSignature(value),
        planVersion: stage2bPlanVersion(value),
        plans: value.episodePlans.map((plan) => [plan.episodeNumber, plan.episodeId, plan.version, plan.reviewStatus, plan.locked]),
        checks: value.checks.map((check) => [check.id, check.code, check.level, check.status, check.episodeNumbers.join(",")]),
    }))}`;
}

/**
 * 由 2B 工作区构造 handoff。只有 Store 的 2B 写入路径和测试可以调用；
 * Stage 3 只能读结果，不能自己调用它来绕过 2B。
 */
export function buildStage2BHandoff(project: StudioProject, value: StudioAdaptationWorkspace): StudioAdaptationHandoff | undefined {
    if (!value.blueprint || !value.episodePlans.length) return undefined;
    const snapshotId = stage2bSnapshotId(project, value);
    const previous = value.handoff;
    const createdAt = previous?.snapshotId === snapshotId ? previous.createdAt : nowIso();
    const savedAt = previous?.snapshotId === snapshotId ? previous.savedAt : createdAt;
    return {
        handoffId: `sbh-${simpleHash(snapshotId).slice(0, 10)}`,
        projectId: project.id,
        analysisVersion: project.novelAnalysis?.version ?? 0,
        analysisHash: analysisHash(project),
        blueprintId: value.blueprint.id,
        blueprintVersion: value.blueprint.version,
        blueprint: value.blueprint,
        packageVersion: value.versionNumber,
        planVersion: stage2bPlanVersion(value),
        episodePlans: value.episodePlans,
        characterArcs: value.characterArcs,
        foreshadowings: value.foreshadowings,
        changes: value.changes,
        checks: value.checks,
        settings: value.settings,
        blueprintReviewStatus: value.blueprint.reviewStatus,
        strategyReviewStatus: value.strategy?.reviewStatus ?? "draft",
        lockedEpisodeNumbers: value.episodePlans.filter((plan) => plan.locked).map((plan) => plan.episodeNumber).sort((a, b) => a - b),
        lockedBlueprint: value.blueprint.locked,
        snapshotId,
        status: "ready",
        createdAt,
        savedAt,
        sourceUpdatedAt: value.updatedAt,
    };
}

/** handoff 除渲染时间外的完整内容签名；仅快照 ID 相同不代表交接载荷可信。 */
function handoffPayloadSignature(handoff: StudioAdaptationHandoff) {
    const { createdAt: _createdAt, savedAt: _savedAt, sourceUpdatedAt: _sourceUpdatedAt, ...payload } = handoff;
    return stableJson(payload);
}

/**
 * 2B 写入后的持久化同步：有蓝图和分集规划就保存 handoff；
 * 清空关键数据时同时移除交接，避免旧 handoff 被误当成当前版本。
 */
export function syncStage2BHandoff(project: StudioProject, value: StudioAdaptationWorkspace): StudioAdaptationWorkspace {
    if (!value.blueprint || !value.episodePlans.length) {
        if (!value.handoff) return value;
        const { handoff: _removed, ...rest } = value;
        return rest;
    }
    const handoff = buildStage2BHandoff(project, value);
    if (!handoff) return value;
    if (value.handoff?.snapshotId === handoff.snapshotId) return value;
    return { ...value, handoff };
}

function issue(
    code: Stage2BHandoffIssueCode,
    message: string,
    severity: "error" | "warning" = "error",
    repairStep: "analysis" | "adaptation" = "adaptation",
    episodeNumber?: number,
): Stage2BHandoffIssue {
    return { code, message, severity, repairStep, ...(episodeNumber ? { episodeNumber } : {}) };
}

function uniqueStrings(value: string[] | undefined) {
    return new Set((value ?? []).filter((item) => typeof item === "string" && item.trim()));
}

/**
 * Stage 3 的唯一准入检查。错误必须说明缺哪一项、哪一集、该回哪一步修。
 * 只要存在 error 就不能进入正式剧本生产；warning 单独返回，不静默 swallowed。
 */
export function validateStage2BHandoff(project: StudioProject): Stage2BHandoffValidation {
    const value = project.adaptation;
    const issues: Stage2BHandoffIssue[] = [];
    if (!value) {
        issues.push(issue("handoff_missing", "项目没有 Stage 2B 工作区；先完成小说分析并生成全剧蓝图与分集规划。", "error", "analysis"));
        return finish(issues);
    }

    const analysis = project.novelAnalysis;
    if (!analysis) {
        issues.push(issue("analysis_missing", "Stage 2A 小说分析不存在；Stage 3 不能在没有正式分析档案时读取 2B 规划。", "error", "analysis"));
    } else {
        if (analysis.status !== "complete") {
            issues.push(issue("analysis_incomplete", "Stage 2A 分析仍是部分完成状态；Stage 3 只能消费完整分析。", "error", "analysis"));
        }
        if (project.novel?.status !== "ready" || analysis.novelId !== project.novel?.id || analysis.novelHash !== analysisHash(project)) {
            issues.push(issue("analysis_novel_mismatch", "分析档案绑定的原著或 hash 与当前小说不一致；请重新完成第一步分析。", "error", "analysis"));
        }
    }
    if (!value.blueprint) {
        issues.push(issue("blueprint_missing", "缺少全剧蓝图；Stage 3 不会自行规划全剧。", "error", "adaptation"));
    }
    if (!value.strategy) {
        issues.push(issue("strategy_missing", "缺少短剧改编方案；2B 正式交接必须包含已审核的改编方案。", "error", "adaptation"));
    }
    if (!value.episodePlans.length) {
        issues.push(issue("plan_missing", "缺少分集规划；只有镜头或旧剧本不等于 2B 已完成。", "error", "adaptation"));
    }
    if (issues.some((item) => item.code === "analysis_missing" || item.code === "strategy_missing" || item.code === "blueprint_missing" || item.code === "plan_missing")) {
        return finish(issues);
    }

    const handoff = value.handoff;
    if (!handoff) {
        issues.push(issue("handoff_missing", "当前 2B 数据还没有正式交接快照；请回到 2B 保存交接后再进入第三步。", "error", "adaptation"));
        return finish(issues);
    }
    if (handoff.status !== "ready") {
        issues.push(issue("handoff_not_ready", `交接状态为 ${handoff.status}，不能作为正式生产依据。`, "error", "adaptation"));
    }
    if (handoff.projectId !== project.id) {
        issues.push(issue("handoff_project_mismatch", "交接对象不属于当前项目，已阻止跨项目读取。", "error", "adaptation"));
    }
    if (handoff.analysisVersion !== (analysis?.version ?? 0)) {
        issues.push(issue("analysis_version_mismatch", `交接绑定分析 v${handoff.analysisVersion}，当前分析为 v${analysis?.version ?? 0}；请重新生成 2B。`, "error", "adaptation"));
    }
    if (handoff.analysisHash !== analysisHash(project)) {
        issues.push(issue("analysis_hash_mismatch", "交接绑定的原著 hash 与当前小说不一致；不能把旧原著的规划交给新原著。", "error", "adaptation"));
    }
    if (handoff.blueprintId !== value.blueprint?.id || handoff.blueprintVersion !== value.blueprint?.version) {
        issues.push(issue("blueprint_version_mismatch", `交接绑定蓝图 ${handoff.blueprintId} v${handoff.blueprintVersion}，当前蓝图 ${value.blueprint?.id ?? "?"} v${value.blueprint?.version ?? 0}。`, "error", "adaptation"));
    }

    const target = value.settings.targetEpisodes;
    const expectedNumbers = Array.from({ length: target }, (_, index) => index + 1);
    const actualNumbers = value.episodePlans.map((plan) => plan.episodeNumber);
    const planIds = uniqueStrings(value.episodePlans.map((plan) => plan.episodeId));
    if (planIds.size !== value.episodePlans.length) {
        issues.push(issue("plan_id_duplicate", "分集规划存在重复或空的稳定 episodeId；Stage 3 无法可靠承载。", "error", "adaptation"));
    }
    for (const plan of value.episodePlans) {
        if (!plan.episodeId?.trim()) issues.push(issue("plan_id_missing", `第 ${plan.episodeNumber} 集没有稳定 episodeId。`, "error", "adaptation", plan.episodeNumber));
        if (!plan.keyEvents?.length) issues.push(issue("plan_key_events_missing", `第 ${plan.episodeNumber} 集没有核心事件；只有集标题不算可执行规划。`, "error", "adaptation", plan.episodeNumber));
        if (!plan.characterAppearances?.length && !plan.characterStates?.length) issues.push(issue("plan_character_empty", `第 ${plan.episodeNumber} 集没有任何人物出场或人物状态。`, "error", "adaptation", plan.episodeNumber));
    }
    for (const number of expectedNumbers) {
        if (!actualNumbers.includes(number)) issues.push(issue("plan_episode_missing", `目标 ${target} 集，但缺少第 ${number} 集规划。`, "error", "adaptation", number));
    }
    for (const number of actualNumbers) {
        if (!expectedNumbers.includes(number)) issues.push(issue("plan_episode_extra", `分集规划含超出目标 ${target} 集的第 ${number} 集。`, "error", "adaptation", number));
    }
    if (value.episodePlans.length !== target) {
        issues.push(issue("plan_count_mismatch", `分集规划 ${value.episodePlans.length} 集与目标 ${target} 集不一致。`, "error", "adaptation"));
    }
    if (stage2bSnapshotId(project, value) !== handoff.snapshotId || handoff.planVersion !== stage2bPlanVersion(value)) {
        issues.push(issue("handoff_stale", "当前蓝图、分集规划或审核状态已变化，持久化交接不是当前版本；请回到 2B 重新保存。", "error", "adaptation"));
    }
    const expectedHandoff = buildStage2BHandoff(project, value);
    if (expectedHandoff && handoffPayloadSignature(handoff) !== handoffPayloadSignature(expectedHandoff)) {
        issues.push(issue("handoff_payload_mismatch", "持久化交接的载荷与当前 2B 工作区不一致；不能把被篡改或残缺的交接交给 Stage 3，请回到 2B 重新保存。", "error", "adaptation"));
    }

    const characterIds = new Set<string>([
        ...(analysis?.characters ?? []).map((character) => character.id),
        ...(value.blueprint?.characters ?? []).map((character) => character.characterId),
        ...value.characterArcs.map((arc) => arc.characterId),
        ...value.episodePlans.flatMap((plan) => plan.characterAppearances.map((character) => character.characterId)),
    ]);
    const sceneIds = new Set<string>([
        ...(analysis?.scenes ?? []).map((scene) => scene.id),
        ...(value.blueprint?.locations ?? []).map((location) => location.sceneId),
        ...value.episodePlans.flatMap((plan) => plan.locations.map((location) => location.sceneId)),
    ]);
    const foreshadowingIds = new Set<string>([
        ...(analysis?.foreshadowings ?? []).map((item) => item.id),
        ...value.foreshadowings.map((item) => item.foreshadowingId),
    ]);
    for (const plan of value.episodePlans) {
        for (const state of plan.characterStates) {
            if (!characterIds.has(state.characterId)) {
                issues.push(issue("plan_character_ref_invalid", `第 ${plan.episodeNumber} 集人物状态引用 ${state.characterId} 不在分析人物、蓝图人物或分集出场表中。`, "error", "adaptation", plan.episodeNumber));
            }
        }
        for (const location of plan.locations) {
            if (!sceneIds.has(location.sceneId)) {
                issues.push(issue("plan_location_ref_invalid", `第 ${plan.episodeNumber} 集地点引用 ${location.sceneId} 不在分析场景或蓝图地点中。`, "error", "adaptation", plan.episodeNumber));
            }
        }
        for (const id of [...plan.foreshadowingIntroduced, ...plan.foreshadowingAdvanced, ...plan.foreshadowingResolved]) {
            if (!foreshadowingIds.has(id)) {
                issues.push(issue("plan_foreshadowing_ref_invalid", `第 ${plan.episodeNumber} 集伏笔引用 ${id} 不在分析伏笔或伏笔池中。`, "error", "adaptation", plan.episodeNumber));
            }
        }
    }

    if (value.strategy && !["approved", "locked"].includes(value.strategy.reviewStatus)) {
        issues.push(issue("strategy_review_pending", "改编方案尚未通过审核；正式交接要求方案已批准或锁定。", "error", "adaptation"));
    }
    if (value.blueprint && !["approved", "locked"].includes(value.blueprint.reviewStatus)) {
        issues.push(issue("blueprint_review_pending", "全剧蓝图尚未通过审核；正式交接要求蓝图已批准或锁定。", "error", "adaptation"));
    }
    for (const plan of value.episodePlans) {
        if (!["approved", "locked"].includes(plan.reviewStatus)) {
            issues.push(issue("plan_review_pending", `第 ${plan.episodeNumber} 集规划仍为${plan.reviewStatus === "draft" ? "草稿" : "待审核"}；不能作为正式剧本上游。`, "error", "adaptation", plan.episodeNumber));
        }
    }

    const canonicalChanges = [...(value.strategy?.changes ?? []), ...value.changes];
    for (const change of canonicalChanges) {
        if ((change.highRisk || (change.riskTags?.length ?? 0) > 0) && !["approved", "locked"].includes(change.reviewStatus)) {
            issues.push(issue("high_risk_unconfirmed", `高风险改编「${change.adaptationChangeId}」未逐条确认，不能当成正式事实。`, "error", "adaptation"));
        }
    }

    const currentChecks = revalidateAdaptationWorkspace(project, value).checks;
    for (const check of currentChecks) {
        if (check.level === "error" && check.status === "open") {
            issues.push(issue("check_error_open", `2B 必须修复项未处理：${check.message}`, "error", "adaptation", check.episodeNumbers[0]));
        }
    }

    return finish(issues, handoff);
}

function finish(issues: Stage2BHandoffIssue[], handoff?: StudioAdaptationHandoff): Stage2BHandoffValidation {
    const errors = issues.filter((item) => item.severity === "error");
    return {
        ok: errors.length === 0,
        handoff: errors.length === 0 ? handoff : undefined,
        issues,
        errors,
        warnings: issues.filter((item) => item.severity === "warning"),
    };
}

/** 供 UI 与生产动作复用的单行错误摘要。 */
export function stage2bHandoffMessage(validation: Stage2BHandoffValidation) {
    return validation.errors.slice(0, 3).map((item) => item.message).join("；") || "Stage 2B handoff 不完整";
}
