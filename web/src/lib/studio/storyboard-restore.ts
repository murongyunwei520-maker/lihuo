// Stage 4E：安全恢复的纯计划层。
// 先检查人工编辑、审核影响、资产引用和版本并发，再由正式写入协议创建备份并提交。

import { nanoid } from "nanoid";

import { markStoryboardStaleForScriptChange } from "./production-protection";
import { buildContinuityCheck } from "./continuity-engine";
import { createStoryboardSnapshot, storyboardContentHash } from "./storyboard-snapshots";
import { diffStoryboardVersions, type StudioStoryboardDiffField } from "./storyboard-version-diff";
import { validateStoryboardAssetReferences } from "./storyboard-asset-validation";
import { previewVersionSummary } from "./storyboard-preview";
import type { StudioAsset } from "@/types/studio";
import type {
    StudioContinuityCheckReport,
    StudioProductionShot,
    StudioScriptDocument,
    StudioStoryboardDocument,
    StudioStoryboardPreviewRecord,
    StudioStoryboardRestoreRecord,
    StudioStoryboardReview,
    StudioStoryboardVersion,
} from "@/types/studio-production";

const nowIso = () => new Date().toISOString();

export type StudioStoryboardManualConflict = {
    shotId: string;
    shotNumber: number;
    editedAt?: string;
    sourceVersion: number;
    fields: StudioStoryboardDiffField[];
    note: string;
};

export type StudioStoryboardRestoreChecks = {
    currentVersion: number;
    targetVersion: number;
    targetSnapshotId: string;
    targetSnapshotType: StudioStoryboardVersion["snapshotType"];
    targetCreatedAt: string;
    versionMatches: boolean;
    manualConflicts: StudioStoryboardManualConflict[];
    requiresManualOverride: boolean;
    auditImpact: {
        currentVersionAuditCount: number;
        approvedShotCount: number;
        oldAuditHistoryCount: number;
        willRequireReReview: boolean;
        message: string;
    };
    assetStatus: "valid" | "unverified" | "invalid";
    assetDetails: string[];
    unverifiedDetails: string[];
    continuityWillRun: boolean;
    continuityPreview?: {
        checkId: string;
        checkedPairs: number;
        counts: StudioContinuityCheckReport["counts"];
    };
    previewImpact: {
        currentFormalPreviews: number;
        targetVersionPreviews: number;
        message: string;
    };
    backupRequired: boolean;
    blockers: string[];
    warnings: string[];
};

export type StudioStoryboardRestorePlan =
    | {
          ok: false;
          error: string;
          conflict?: boolean;
          requiresManualOverride?: boolean;
          checks: StudioStoryboardRestoreChecks;
      }
    | {
          ok: true;
          checks: StudioStoryboardRestoreChecks;
          backup: StudioStoryboardVersion;
          restored: StudioStoryboardDocument;
          formal: StudioStoryboardVersion;
          newVersion: number;
          continuity: StudioContinuityCheckReport;
          restoreId: string;
          operationId: string;
      };

function cloneDocument(document: StudioStoryboardDocument): StudioStoryboardDocument {
    return JSON.parse(JSON.stringify(document)) as StudioStoryboardDocument;
}

function targetVersionOf(snapshot: StudioStoryboardVersion) {
    return snapshot.snapshotType === "formal" ? snapshot.version : snapshot.basedOnVersion;
}

function manualEditsAfterTarget(input: {
    current: StudioStoryboardDocument;
    snapshots: StudioStoryboardVersion[];
    target: StudioStoryboardDocument;
    targetVersion: number;
}): StudioStoryboardManualConflict[] {
    const edits = new Map<string, { editedAt?: string; sourceVersion: number; fields: string[] }>();
    const collect = (document: StudioStoryboardDocument) => {
        for (const shot of document.shots) {
            if (!shot.manualEditedAt && !shot.manualEditedFields?.length) continue;
            const previous = edits.get(shot.shotId);
            const fields = new Set([...(previous?.fields ?? []), ...(shot.manualEditedFields ?? [])]);
            if (!shot.manualEditedFields?.length) fields.add("*");
            edits.set(shot.shotId, {
                editedAt: shot.manualEditedAt ?? previous?.editedAt,
                sourceVersion: Math.max(previous?.sourceVersion ?? 0, document.storyboardVersion),
                fields: [...fields],
            });
        }
    };
    for (const snapshot of input.snapshots) {
        if (snapshot.snapshotType !== "formal" || snapshot.version <= input.targetVersion) continue;
        collect(snapshot.document);
    }
    if (input.current.storyboardVersion > input.targetVersion) collect(input.current);
    if (!edits.size) return [];
    const diff = diffStoryboardVersions({ current: input.current, target: input.target });
    const diffByShot = new Map(diff.shots.map((shot) => [shot.shotId, shot]));
    const targetShotById = new Map(input.target.shots.map((shot) => [shot.shotId, shot]));
    return [...edits.entries()].map(([shotId, edit]) => {
        const shotDiff = diffByShot.get(shotId);
        const targetShot = targetShotById.get(shotId);
        const allFields = shotDiff?.fields ?? [];
        const selectedFields = edit.fields.includes("*")
            ? allFields
            : allFields.filter((field) => edit.fields.includes(field.path) || (field.path === "order" && edit.fields.includes("shotNumber")));
        return {
            shotId,
            shotNumber: targetShot?.shotNumber ?? shotDiff?.shotNumber ?? 0,
            editedAt: edit.editedAt,
            sourceVersion: edit.sourceVersion,
            fields: selectedFields.length
                ? selectedFields
                : [{ path: "shot", label: "镜头内容", before: "当前人工编辑内容", after: "目标恢复内容", }],
            note: selectedFields.length ? "人工编辑字段将在恢复时被目标版本覆盖。" : "检测到人工编辑，但当前字段差异不可展开；仍需明确确认。",
        };
    });
}

function auditImpact(current: StudioStoryboardDocument, review: StudioStoryboardReview | undefined) {
    const currentRecords = Object.values(review?.shots ?? {}).filter((record) => record.storyboardVersion === current.storyboardVersion);
    const approved = currentRecords.filter((record) => record.status === "approved").length;
    const currentAudits = (review?.audits ?? []).filter((audit) => audit.storyboardVersion === current.storyboardVersion).length;
    return {
        currentVersionAuditCount: currentAudits,
        approvedShotCount: approved,
        oldAuditHistoryCount: review?.audits?.length ?? 0,
        willRequireReReview: true,
        message: `恢复会生成新的正式版本；所有绑定 v${current.storyboardVersion} 的审核记录都会 stale，历史审核保留。恢复后必须重新审核，锁定和内容哈希相同都不能代表通过。`,
    };
}

function targetPreviewImpact(previews: StudioStoryboardPreviewRecord[] | undefined, currentVersion: number, targetVersion: number) {
    const currentFormal = previewVersionSummary(previews, currentVersion).formal;
    const target = previewVersionSummary(previews, targetVersion).total;
    return {
        currentFormalPreviews: currentFormal,
        targetVersionPreviews: target,
        message: `目标版本有 ${target} 条预览记录；恢复后新正式版本不会自动继承目标版本预览，当前正式预览 ${currentFormal} 条也不会冒充新版本，需要重新生成/绑定。`,
    };
}

function block(error: string, checks: StudioStoryboardRestoreChecks, options: { requiresManualOverride?: boolean; conflict?: boolean } = {}): StudioStoryboardRestorePlan {
    return { ok: false, error, checks, ...options };
}

/** 纯函数：不写 IndexedDB，不递增正式版本。 */
export function planStoryboardRestore(input: {
    projectId: string;
    episodeId: string;
    current: StudioStoryboardDocument;
    snapshots: StudioStoryboardVersion[];
    snapshot: StudioStoryboardVersion;
    assets?: StudioAsset[];
    script?: StudioScriptDocument;
    review?: StudioStoryboardReview;
    previews?: StudioStoryboardPreviewRecord[];
    expectedVersion: number;
    acknowledgeManualOverwrite?: boolean;
    operationId?: string;
    now?: string;
}): StudioStoryboardRestorePlan {
    const now = input.now ?? nowIso();
    const targetVersion = targetVersionOf(input.snapshot);
    const blockers: string[] = [];
    const warnings: string[] = [];
    if (input.current.status === "locked") blockers.push("当前分镜已锁定，先解锁再恢复");
    if (input.current.shots.some((shot) => shot.locked)) blockers.push("当前分镜仍有锁定镜头，整集恢复会覆盖内容，请先解锁");
    if (input.current.storyboardVersion !== input.expectedVersion) {
        blockers.push(`当前正式版本已从 v${input.expectedVersion} 变为 v${input.current.storyboardVersion}；请刷新后重新检查`);
    }
    if (input.snapshot.document.episodeId !== input.current.episodeId) blockers.push("目标快照不属于当前分集");
    if (targetVersion > input.current.storyboardVersion) blockers.push("目标版本高于当前正式版本，不能从未来版本恢复");
    if (input.snapshot.document.storyboardVersion !== targetVersion && input.snapshot.snapshotType !== "conflict") {
        warnings.push(`目标快照文档版本 v${input.snapshot.document.storyboardVersion} 与快照版本 v${targetVersion} 不一致；恢复将以快照目标版本元数据为准。`);
    }

    const manualConflicts = manualEditsAfterTarget({
        current: input.current,
        snapshots: input.snapshots,
        target: input.snapshot.document,
        targetVersion,
    });
    const assetValidation = validateStoryboardAssetReferences(input.snapshot.document, input.assets);
    if (assetValidation.status === "invalid") blockers.push(assetValidation.error);
    if (assetValidation.status === "unverified") warnings.push(...assetValidation.unverifiedDetails);
    if (manualConflicts.length) warnings.push(`检测到 ${manualConflicts.length} 个镜头在目标版本之后有人工编辑。`);

    const audit = auditImpact(input.current, input.review);
    const previewImpact = targetPreviewImpact(input.previews, input.current.storyboardVersion, targetVersion);
    const checks: StudioStoryboardRestoreChecks = {
        currentVersion: input.current.storyboardVersion,
        targetVersion,
        targetSnapshotId: input.snapshot.snapshotId,
        targetSnapshotType: input.snapshot.snapshotType,
        targetCreatedAt: input.snapshot.createdAt,
        versionMatches: input.current.storyboardVersion === input.expectedVersion && targetVersion <= input.current.storyboardVersion,
        manualConflicts,
        requiresManualOverride: manualConflicts.length > 0,
        auditImpact: audit,
        assetStatus: assetValidation.status,
        assetDetails: assetValidation.status === "invalid" ? assetValidation.details : [],
        unverifiedDetails: assetValidation.status === "unverified" ? assetValidation.unverifiedDetails : [],
        continuityWillRun: true,
        previewImpact,
        backupRequired: true,
        blockers,
        warnings,
    };

    if (blockers.length) return block(blockers[0], checks, { conflict: input.current.storyboardVersion !== input.expectedVersion });
    if (manualConflicts.length && input.acknowledgeManualOverwrite !== true) {
        return block("恢复会覆盖目标版本之后的人工编辑；必须查看冲突字段并明确确认覆盖", checks, { requiresManualOverride: true });
    }

    const newVersion = input.current.storyboardVersion + 1;
    const backup = createStoryboardSnapshot({
        document: input.current,
        snapshotType: "backup",
        basedOnVersion: input.current.storyboardVersion,
        reason: `恢复 ${input.snapshot.snapshotId} 前备份当前 v${input.current.storyboardVersion}`,
        createdAt: now,
    });
    let restored: StudioStoryboardDocument = {
        ...cloneDocument(input.snapshot.document),
        episodeId: input.current.episodeId,
        episodeNumber: input.current.episodeNumber,
        storyboardVersion: newVersion,
        status: "draft",
        restoredFromSnapshotId: input.snapshot.snapshotId,
        updatedAt: now,
    };
    if (input.script) {
        const marked = markStoryboardStaleForScriptChange(restored, input.script, input.script);
        restored = { ...marked.document, storyboardVersion: newVersion, restoredFromSnapshotId: input.snapshot.snapshotId, updatedAt: now };
        if (marked.changedSceneIds.length) warnings.push(`恢复后的分镜与当前剧本在 ${marked.changedSceneIds.length} 个场景上不一致，已标记 stale。`);
    }
    const formal = createStoryboardSnapshot({
        document: restored,
        snapshotType: "formal",
        basedOnVersion: newVersion,
        reason: `从 ${input.snapshot.snapshotId} 恢复为 v${newVersion}`,
        createdAt: now,
    });
    const continuity = buildContinuityCheck({ document: restored, script: input.script, scope: { type: "episode" } });
    checks.continuityPreview = {
        checkId: continuity.checkId,
        checkedPairs: continuity.checkedPairs,
        counts: continuity.counts,
    };
    return {
        ok: true,
        checks,
        backup,
        restored,
        formal,
        newVersion,
        continuity,
        restoreId: `sbr-${nanoid(10)}`,
        operationId: input.operationId ?? `sba-${nanoid(12)}`,
    };
}

export function createCommittedRestoreRecord(input: {
    plan: Extract<StudioStoryboardRestorePlan, { ok: true }>;
    projectId: string;
    episodeId: string;
    actor: string;
    manualOverride: boolean;
    now?: string;
}): StudioStoryboardRestoreRecord {
    const now = input.now ?? nowIso();
    return {
        restoreId: input.plan.restoreId,
        projectId: input.projectId,
        episodeId: input.episodeId,
        operationId: input.plan.operationId,
        fromVersion: input.plan.checks.currentVersion,
        toVersion: input.plan.newVersion,
        targetSnapshotId: input.plan.checks.targetSnapshotId,
        targetVersion: input.plan.checks.targetVersion,
        backupSnapshotId: input.plan.backup.snapshotId,
        // ok 计划不会被 invalid 资产创建；invalid 只出现在被阻止的检查结果里。
        assetStatus: input.plan.checks.assetStatus === "valid" ? "valid" : "unverified",
        continuityCheckId: input.plan.continuity.checkId,
        manualOverride: input.manualOverride,
        status: "committed",
        actor: input.actor,
        createdAt: now,
        updatedAt: now,
    };
}

/** 版本绑定检查：调用方在 UI 上展示后，恢复执行层会再次用事务内版本校验。 */
export function verifyStoryboardRestoreBinding(input: {
    current: StudioStoryboardDocument;
    snapshot: StudioStoryboardVersion;
    expectedVersion: number;
}) {
    return {
        ok: input.current.storyboardVersion === input.expectedVersion && input.snapshot.document.episodeId === input.current.episodeId,
        currentHash: storyboardContentHash(input.current),
        targetHash: storyboardContentHash(input.snapshot.document),
    };
}

export function restoreTargetLabel(snapshot: StudioStoryboardVersion) {
    if (snapshot.snapshotType === "formal") return `正式快照 v${snapshot.version}`;
    if (snapshot.snapshotType === "conflict") return `冲突快照（基于 v${snapshot.basedOnVersion}）`;
    return `自动备份（基于 v${snapshot.basedOnVersion}）`;
}
