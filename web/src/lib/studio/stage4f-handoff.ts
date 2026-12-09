// Stage 4F：第四步最终验收、显式交接对象与第五步门禁。
// 纯函数层：只读取当前正式分镜 / 审核 / 预览 / 资产，不做模型调用，不自动写正式分镜。
// 门禁必须 fail-closed：任何阻塞项、旧版本审核、旧交接或资产换版都不得静默进入第五步。

import { simpleHash } from "./novel-chapters";
import { buildShotVideoPrompt, referenceKeysForShot } from "./prompt";
import { validateStoryboardAssetReferences } from "./storyboard-asset-validation";
import { latestPreviewAttemptForShot, latestPreviewForShot } from "./storyboard-preview";
import { storyboardContentHash } from "./storyboard-snapshots";
import {
    analyzeStoryboardReview,
    effectiveShotReviewStatus,
    type StudioStoryboardReviewAnalysis,
} from "./review-engine";
import type { StudioAsset, StudioEpisode, StudioProject, StudioShot } from "@/types/studio";
import type {
    StudioScriptDocument,
    StudioStoryboardDocument,
    StudioStoryboardFinalStatus,
    StudioStoryboardHandoff,
    StudioStoryboardHandoffAsset,
    StudioStoryboardHandoffCheck,
    StudioStoryboardHandoffContinuity,
    StudioStoryboardHandoffGate,
    StudioStoryboardHandoffGeneration,
    StudioStoryboardHandoffScene,
    StudioStoryboardHandoffShot,
    StudioStoryboardReview,
    StudioStoryboardShotReview,
    StudioStoryboardVersion,
} from "@/types/studio-production";

const nowIso = () => new Date().toISOString();

function pushCheck(
    checks: StudioStoryboardHandoffCheck[],
    input: Omit<StudioStoryboardHandoffCheck, "shotIds"> & { shotIds?: string[] },
) {
    checks.push({ ...input, shotIds: input.shotIds?.length ? [...new Set(input.shotIds)] : undefined });
}

function formalSnapshotForVersion(snapshots: StudioStoryboardVersion[] | undefined, version: number) {
    return (snapshots ?? []).find((snapshot) => snapshot.snapshotType === "formal" && snapshot.version === version);
}

function emptyCounts() {
    return {
        total: 0,
        approved: 0,
        pending: 0,
        needsRevision: 0,
        rejected: 0,
        stale: 0,
        locked: 0,
        errors: 0,
        warnings: 0,
        suggestions: 0,
        scenes: 0,
        groups: 0,
        duration: 0,
    };
}

function emptyPreviewCounts() {
    return { current: 0, missing: 0, stale: 0, failed: 0, totalRecords: 0 };
}

function emptyGeneration() {
    return { modelConfigured: false, readyShots: 0, blockedShots: 0, blocks: [] as { shotId: string; shotNumber: number; reasons: string[] }[] };
}

function blockedWithoutStoryboard(unsavedReason?: string, now = nowIso()): StudioStoryboardFinalStatus {
    const checks: StudioStoryboardHandoffCheck[] = [];
    if (unsavedReason) {
        pushCheck(checks, { code: "workspace_unsaved", severity: "error", blocking: true, label: "工作区尚未保存", message: unsavedReason });
    }
    pushCheck(checks, {
        code: "storyboard_missing",
        severity: "error",
        blocking: true,
        label: "缺少正式分镜",
        message: "本集还没有正式分镜；第四步最终验收与第五步交接都无法完成。",
    });
    return {
        status: "blocked",
        storyboardVersion: 0,
        reviewVersion: 0,
        contentHash: "",
        counts: emptyCounts(),
        previews: emptyPreviewCounts(),
        generation: emptyGeneration(),
        checks,
        blockingReasons: checks.filter((check) => check.blocking).map((check) => check.message),
        checkedAt: now,
    };
}

function latestContinuityRun(review: StudioStoryboardReview, version: number) {
    return (review.continuityRuns ?? [])
        .filter((run) => run.storyboardVersion === version)
        .sort((left, right) => right.checkedAt.localeCompare(left.checkedAt))[0];
}

function stampedReviewRecord(record: StudioStoryboardShotReview | undefined, projectId: string, episodeId: string) {
    if (!record) return undefined;
    // 交接对象不再重复保存 reviewedShot 全量快照；正式镜头本身已经携带当前内容。
    const { reviewedShot: _reviewedShot, ...rest } = record;
    return { ...rest, projectId, episodeId };
}

/** 只按稳定 ID 收集资产；找不到的资产不伪造记录，交由 asset_refs 检查明确报错。 */
function collectHandoffAssets(project: StudioProject, episodeId: string, document: StudioStoryboardDocument, scenes: StudioStoryboardHandoffScene[]): StudioStoryboardHandoffAsset[] {
    const byId = new Map((project.assets ?? []).map((asset) => [asset.id, asset]));
    const wanted = new Map<string, StudioAsset>();
    const add = (assetId: string | undefined | null) => {
        if (!assetId) return;
        const asset = byId.get(assetId);
        if (asset) wanted.set(asset.id, asset);
    };
    for (const shot of document.shots) {
        for (const binding of shot.characterBindings ?? []) {
            add(binding.characterId);
            add(binding.outfitId);
        }
        for (const binding of shot.outfitBindings ?? []) {
            add(binding.characterId);
            add(binding.outfitId);
        }
        add(shot.sceneBindings?.locationId);
        for (const binding of shot.propBindings ?? []) add(binding.propId);
        for (const line of shot.dialogue ?? []) add(line.characterId);
        for (const state of shot.continuity?.characters ?? []) {
            add(state.characterId);
            add(state.outfitId);
            add(state.weaponPropId);
        }
        for (const state of shot.continuity?.props ?? []) add(state.propId);
    }
    for (const scene of scenes) {
        add(scene.locationId);
        for (const characterId of scene.characterIds) add(characterId);
        for (const propId of scene.propIds) add(propId);
    }
    return [...wanted.values()].map((asset) => {
        const officialVersion = asset.officialRef ? asset.versions?.find((version) => version.storageKey === asset.officialRef) : undefined;
        return {
            projectId: project.id,
            episodeId,
            assetId: asset.id,
            kind: asset.kind,
            name: asset.name,
            officialRef: asset.officialRef,
            officialVersionId: officialVersion?.id,
            archived: Boolean(asset.archived),
        };
    });
}

export function buildStoryboardFinalStatus(input: {
    project: StudioProject;
    episode: StudioEpisode;
    analysis?: StudioStoryboardReviewAnalysis;
    unsavedReason?: string;
    now?: string;
}): StudioStoryboardFinalStatus {
    const now = input.now ?? nowIso();
    const production = input.episode.production;
    const document = production?.storyboard;
    if (!document) return blockedWithoutStoryboard(input.unsavedReason, now);
    const script = production?.script;
    const analysis = input.analysis ?? analyzeStoryboardReview({ document, script, review: production?.storyboardReview });
    const review = analysis.review;
    const stats = analysis.stats;
    const checks: StudioStoryboardHandoffCheck[] = [];
    const snapshots = production?.storyboardVersions ?? [];
    const formal = formalSnapshotForVersion(snapshots, document.storyboardVersion);
    const contentHash = storyboardContentHash(document);
    const rawReview = production?.storyboardReview;

    if (input.unsavedReason) {
        pushCheck(checks, {
            code: "workspace_unsaved",
            severity: "error",
            blocking: true,
            label: "工作区尚未保存",
            message: `${input.unsavedReason}；未保存修改不能作为交接依据。`,
        });
    }

    if (!rawReview) {
        pushCheck(checks, {
            code: "review_record_missing",
            severity: "error",
            blocking: true,
            label: "缺少审核记录",
            message: "本集没有已保存的审核记录；请先在第四步重新检查并完成逐镜审核。",
        });
    } else if (Number(rawReview.storyboardVersion) !== document.storyboardVersion) {
        pushCheck(checks, {
            code: "review_record_version",
            severity: "error",
            blocking: true,
            label: "审核记录版本过期",
            message: `审核记录仍绑定 v${rawReview.storyboardVersion}，当前正式分镜为 v${document.storyboardVersion}。`,
        });
    }

    if (!formal) {
        pushCheck(checks, {
            code: "formal_snapshot_missing",
            severity: "error",
            blocking: true,
            label: "缺少 formal 快照",
            message: `正式分镜 v${document.storyboardVersion} 没有 formal 快照；无法绑定交接对象与预览引用。`,
        });
    } else if (storyboardContentHash(formal.document) !== contentHash) {
        pushCheck(checks, {
            code: "formal_snapshot_mismatch",
            severity: "error",
            blocking: true,
            label: "formal 快照内容不一致",
            message: `formal 快照 ${formal.snapshotId} 的内容签名与当前正式分镜不一致。`,
        });
    }
    const newerFormal = (snapshots ?? []).find((snapshot) => snapshot.snapshotType === "formal" && snapshot.version > document.storyboardVersion);
    if (newerFormal) {
        pushCheck(checks, {
            code: "formal_snapshot_newer",
            severity: "error",
            blocking: true,
            label: "存在更新的正式快照",
            message: `已存在 v${newerFormal.version} 的 formal 快照，当前工作区 v${document.storyboardVersion} 不是最新正式版本。`,
        });
    }

    if (!script) {
        pushCheck(checks, {
            code: "script_missing",
            severity: "error",
            blocking: true,
            label: "缺少正式剧本",
            message: "交接数据必须携带场景来源；当前分集没有正式剧本。",
        });
    } else if (script.scriptVersion !== document.sourceScriptVersion) {
        pushCheck(checks, {
            code: "script_version_mismatch",
            severity: "error",
            blocking: true,
            label: "剧本版本不一致",
            message: `正式分镜基于剧本 v${document.sourceScriptVersion}，当前剧本为 v${script.scriptVersion}；请先处理分镜 stale。`,
        });
    }

    if (stats.pending) {
        pushCheck(checks, {
            code: "review_pending",
            severity: "error",
            blocking: true,
            label: "存在未审核镜头",
            message: `${stats.pending} 个镜头尚未审核；第四步审核门要求逐镜确认。`,
        });
    }
    if (stats.needsRevision) {
        pushCheck(checks, {
            code: "review_needs_revision",
            severity: "error",
            blocking: true,
            label: "存在需修改镜头",
            message: `${stats.needsRevision} 个镜头仍需修改。`,
        });
    }
    if (stats.rejected) {
        pushCheck(checks, {
            code: "review_rejected",
            severity: "error",
            blocking: true,
            label: "存在驳回镜头",
            message: `${stats.rejected} 个镜头已被驳回。`,
        });
    }
    if (stats.stale) {
        pushCheck(checks, {
            code: "review_stale",
            severity: "error",
            blocking: true,
            label: "存在待重新审核镜头",
            message: `${stats.stale} 个镜头的审核记录绑定旧版本或旧内容。`,
        });
    }
    if (stats.errors) {
        pushCheck(checks, {
            code: "review_errors",
            severity: "error",
            blocking: true,
            label: "Error 未解决",
            message: `${stats.errors} 条 Error 仍未解决。`,
        });
    }
    if (stats.warnings) {
        pushCheck(checks, {
            code: "review_warnings",
            severity: "warning",
            blocking: true,
            label: "Warning 未处理",
            message: `${stats.warnings} 条 Warning 未处理；审核门要求先处理或确认检查结果。`,
        });
    }

    const approvedShots = document.shots.filter((shot) => analysis.statuses[shot.shotId] === "approved");
    const approvedWithoutAudit = approvedShots.filter((shot) => !(review.audits ?? []).some((audit) =>
        audit.shotId === shot.shotId
        && audit.toStatus === "approved"
        && audit.storyboardVersion === document.storyboardVersion,
    ));
    if (approvedWithoutAudit.length) {
        pushCheck(checks, {
            code: "review_audit_trace",
            severity: "error",
            blocking: true,
            label: "缺少当前版本审核历史",
            message: `${approvedWithoutAudit.length} 个已通过镜头没有当前版本的通过记录；不能证明 approved 就是当前版本审核。`,
            shotIds: approvedWithoutAudit.map((shot) => shot.shotId),
        });
    }

    if (stats.locked) {
        pushCheck(checks, {
            code: "review_locked",
            severity: "info",
            blocking: false,
            label: "锁定镜头",
            message: `${stats.locked} 个镜头已锁定；锁定只限制修改，不改变审核结论。`,
        });
    }

    const proposals = review.proposals ?? [];
    const conflictProposals = proposals.filter((proposal) => proposal.decision.status === "conflict");
    if (conflictProposals.length) {
        pushCheck(checks, {
            code: "proposal_conflict",
            severity: "error",
            blocking: true,
            label: "存在未处理版本冲突",
            message: `${conflictProposals.length} 条 AI 提案已标记版本冲突，必须先处理。`,
        });
    }
    const stalePendingProposals = proposals.filter((proposal) => proposal.decision.status === "pending" && proposal.storyboardVersion !== document.storyboardVersion);
    if (stalePendingProposals.length) {
        pushCheck(checks, {
            code: "proposal_stale_pending",
            severity: "error",
            blocking: true,
            label: "存在旧版本待处理提案",
            message: `${stalePendingProposals.length} 条 pending 提案绑定旧版本，不能当作当前建议。`,
        });
    }
    const currentPendingProposals = proposals.filter((proposal) => proposal.decision.status === "pending" && proposal.storyboardVersion === document.storyboardVersion);
    if (currentPendingProposals.length) {
        pushCheck(checks, {
            code: "proposal_pending",
            severity: "info",
            blocking: false,
            label: "待处理 AI 提案",
            message: `${currentPendingProposals.length} 条 AI 提案仍未决定；它们不会自动写入正式分镜。`,
        });
    }

    const sceneIssues: string[] = [];
    if (script) {
        for (const shot of document.shots) {
            if (!script.scenes.some((scene) => scene.sceneId === shot.sceneId)) sceneIssues.push(`镜头 ${shot.shotNumber} 的场景 ${shot.sceneId} 不在正式剧本中`);
            if (!document.groups.some((group) => group.shotGroupId === shot.shotGroupId)) sceneIssues.push(`镜头 ${shot.shotNumber} 的镜头组 ${shot.shotGroupId} 不存在`);
        }
        for (const group of document.groups) {
            if (!script.scenes.some((scene) => scene.sceneId === group.sceneId)) sceneIssues.push(`镜头组 ${group.shotGroupId} 的场景 ${group.sceneId} 不在正式剧本中`);
            const groupShots = document.shots.filter((shot) => shot.shotGroupId === group.shotGroupId);
            const missingFromGroup = groupShots.filter((shot) => !group.shotIds.includes(shot.shotId));
            if (missingFromGroup.length) sceneIssues.push(`镜头组 ${group.shotGroupId} 未登记 ${missingFromGroup.length} 个镜头`);
            const extraInGroup = group.shotIds.filter((shotId) => !groupShots.some((shot) => shot.shotId === shotId));
            if (extraInGroup.length) sceneIssues.push(`镜头组 ${group.shotGroupId} 登记了不存在的镜头 ${extraInGroup.slice(0, 3).join("、")}`);
            const wrongScene = groupShots.find((shot) => shot.sceneId !== group.sceneId);
            if (wrongScene) sceneIssues.push(`镜头 ${wrongScene.shotNumber} 与镜头组场景不一致`);
        }
    }
    if (sceneIssues.length) {
        pushCheck(checks, {
            code: "scene_structure",
            severity: "error",
            blocking: true,
            label: "场景 / 镜头组结构不一致",
            message: sceneIssues.slice(0, 3).join("；") + (sceneIssues.length > 3 ? `；另有 ${sceneIssues.length - 3} 项` : ""),
        });
    }

    const assetCheck = validateStoryboardAssetReferences(document, input.project.assets);
    if (assetCheck.status === "invalid") {
        pushCheck(checks, {
            code: "asset_refs",
            severity: "error",
            blocking: true,
            label: "资产引用无效",
            message: assetCheck.error,
        });
    } else if (assetCheck.status === "unverified") {
        pushCheck(checks, {
            code: "asset_unverified",
            severity: "warning",
            blocking: false,
            label: "资产引用未完全验证",
            message: `${assetCheck.unverifiedDetails.length} 项资产引用无法验证：${assetCheck.unverifiedDetails[0] ?? ""}。`,
        });
    }

    const continuity = latestContinuityRun(review, document.storyboardVersion);
    if (!continuity) {
        pushCheck(checks, {
            code: "continuity_missing",
            severity: "error",
            blocking: true,
            label: "当前版本缺少连续性检查",
            message: `正式分镜 v${document.storyboardVersion} 尚未运行整集连续性检查；交接必须携带当前版本结果。`,
        });
    } else {
        pushCheck(checks, {
            code: "continuity_current",
            severity: "info",
            blocking: false,
            label: "连续性检查",
            message: `当前版本已检查 ${continuity.checkedPairs} 对；Error ${continuity.counts.error} / Warning ${continuity.counts.warning} / Suggestion ${continuity.counts.suggestion}。`,
        });
        if (continuity.scope.type !== "episode" || continuity.checkedShots < document.shots.length) {
            pushCheck(checks, {
                code: "continuity_scope",
                severity: "warning",
                blocking: false,
                label: "连续性检查范围不完整",
                message: `当前连续性检查覆盖 ${continuity.checkedShots}/${document.shots.length} 镜，范围 ${continuity.scope.type}。`,
            });
        }
    }

    const previews = production?.storyboardPreviews ?? [];
    let previewCurrent = 0;
    let previewMissing = 0;
    let previewStale = 0;
    let previewFailed = 0;
    for (const shot of document.shots) {
        const valid = latestPreviewForShot({ previews, document, snapshots, shotId: shot.shotId });
        if (valid) previewCurrent += 1;
        else {
            const attempt = latestPreviewAttemptForShot({ previews, shotId: shot.shotId });
            if (attempt?.status === "failed") previewFailed += 1;
            else if (attempt) previewStale += 1;
            else previewMissing += 1;
        }
    }
    if (previewMissing) {
        pushCheck(checks, {
            code: "preview_missing",
            severity: "warning",
            blocking: false,
            label: "缺少当前预览图",
            message: `${previewMissing} 个镜头没有当前版本预览图；第五步仍以正式首帧为准。`,
        });
    }
    if (previewStale) {
        pushCheck(checks, {
            code: "preview_stale",
            severity: "warning",
            blocking: false,
            label: "存在旧版本预览",
            message: `${previewStale} 个镜头的最新预览来自旧版本或未绑定当前正式分镜，不会冒充当前预览。`,
        });
    }
    if (previewFailed) {
        pushCheck(checks, {
            code: "preview_failed",
            severity: "warning",
            blocking: false,
            label: "存在失败预览",
            message: `${previewFailed} 个镜头的最新预览生成失败；记录保留但不作为当前预览。`,
        });
    }

    const modelConfigured = Boolean(input.project.settings.videoModel?.trim());
    const blocks: { shotId: string; shotNumber: number; reasons: string[] }[] = [];
    for (const shot of document.shots) {
        const legacy = input.episode.shots.find((item) => item.id === shot.shotId);
        const reasons: string[] = [];
        if (!legacy) reasons.push("第五步旧镜头投影缺失");
        else if (!legacy.imageRef) reasons.push("缺少正式首帧");
        if (!shot.videoPrompt?.trim()) reasons.push("缺少视频提示词");
        if (!Number.isFinite(Number(shot.duration)) || Number(shot.duration) <= 0) reasons.push("镜头时长无效");
        if (reasons.length) blocks.push({ shotId: shot.shotId, shotNumber: shot.shotNumber, reasons });
    }
    if (!modelConfigured) {
        pushCheck(checks, {
            code: "generation_model",
            severity: "warning",
            blocking: false,
            label: "未选择视频模型",
            message: "项目还没有选择视频模型；进入第五步后仍需选择模型才能提交。",
        });
    }
    if (blocks.length) {
        pushCheck(checks, {
            code: "generation_conditions",
            severity: "warning",
            blocking: false,
            label: "部分镜头缺少生成条件",
            message: `${blocks.length} 个镜头缺少正式首帧 / 视频提示词 / 有效时长；第五步会逐镜拦下。`,
            shotIds: blocks.map((block) => block.shotId),
        });
    }

    const blockingReasons = checks.filter((check) => check.blocking).map((check) => check.message);
    return {
        status: blockingReasons.length ? "blocked" : "ready",
        storyboardVersion: document.storyboardVersion,
        reviewVersion: review.storyboardVersion,
        contentHash,
        storyboardSnapshotId: formal?.snapshotId,
        reviewUpdatedAt: review.updatedAt,
        counts: {
            total: stats.total,
            approved: stats.approved,
            pending: stats.pending,
            needsRevision: stats.needsRevision,
            rejected: stats.rejected,
            stale: stats.stale,
            locked: stats.locked,
            errors: stats.errors,
            warnings: stats.warnings,
            suggestions: stats.suggestions,
            scenes: stats.scenes,
            groups: stats.groups,
            duration: stats.duration,
        },
        previews: {
            current: previewCurrent,
            missing: previewMissing,
            stale: previewStale,
            failed: previewFailed,
            totalRecords: previews.length,
        },
        generation: {
            modelConfigured,
            readyShots: Math.max(0, document.shots.length - blocks.length),
            blockedShots: blocks.length,
            blocks,
        },
        checks,
        blockingReasons,
        checkedAt: now,
    };
}

function handoffScenes(project: StudioProject, episodeId: string, document: StudioStoryboardDocument, script: StudioScriptDocument | undefined): StudioStoryboardHandoffScene[] {
    const sceneIds = [...new Set(document.shots.map((shot) => shot.sceneId))];
    return sceneIds.map((sceneId) => {
        const scene = script?.scenes.find((item) => item.sceneId === sceneId);
        const shots = document.shots.filter((shot) => shot.sceneId === sceneId);
        const characterIds = new Set<string>(scene?.charactersPresent ?? []);
        const propIds = new Set<string>(scene?.props ?? []);
        for (const shot of shots) {
            for (const binding of shot.characterBindings ?? []) characterIds.add(binding.characterId);
            for (const binding of shot.propBindings ?? []) propIds.add(binding.propId);
        }
        return {
            projectId: project.id,
            episodeId,
            sceneId,
            sceneNumber: scene?.sceneNumber ?? 0,
            sceneTitle: scene?.sceneTitle ?? "",
            locationId: scene?.locationId ?? shots[0]?.sceneBindings?.locationId ?? "",
            locationVariantId: scene?.locationVariantId ?? shots[0]?.sceneBindings?.locationVariantId ?? "",
            timeOfDay: scene?.timeOfDay ?? "",
            environment: scene?.environment ?? "",
            characterIds: [...characterIds],
            propIds: [...propIds],
        };
    });
}

function handoffGeneration(project: StudioProject, episode: StudioEpisode, document: StudioStoryboardDocument): StudioStoryboardHandoffGeneration {
    const settings = Object.fromEntries(Object.entries(project.settings).map(([key, value]) => [key, String(value)]));
    const visualStyle = Object.fromEntries(Object.entries(project.visualStyle).map(([key, value]) => [key, String(value)]));
    const shots: StudioStoryboardHandoffGeneration["shots"] = {};
    for (const shot of document.shots) {
        const legacy = episode.shots.find((item) => item.id === shot.shotId);
        const prompt = legacy ? buildShotVideoPrompt(project, episode, legacy) : shot.videoPrompt;
        const promptVersion = `pv-${simpleHash([
            shot.imagePrompt,
            shot.videoPrompt,
            prompt,
            shot.duration,
            shot.shotSize,
            shot.cameraAngle,
            shot.cameraMovement,
            shot.composition,
            shot.lighting,
            shot.action,
        ].join("\u0001"))}`;
        shots[shot.shotId] = {
            promptVersion,
            prompt,
            imagePrompt: shot.imagePrompt,
            duration: shot.duration,
            modelParams: {
                imageModel: legacy?.imageModel || project.settings.imageModel || "",
                videoModel: legacy?.videoModel || project.settings.videoModel || "",
                audioModel: legacy?.audioModel || project.settings.audioModel || "",
                imageRatio: legacy?.imageRatio || project.settings.imageRatio || "",
                videoRatio: legacy?.videoRatio || project.settings.videoRatio || "",
                videoSeconds: String(shot.duration || legacy?.videoSeconds || project.settings.videoSeconds || ""),
                videoQuality: project.settings.videoQuality || "",
                videoAccountId: project.settings.videoAccountId || "",
                narratorVoice: project.settings.narratorVoice || "",
            },
            referenceRefs: legacy ? referenceKeysForShot(project, legacy, episode) : [],
            firstFrameRef: legacy?.imageRef ?? "",
            lastFrameRef: legacy?.videoLastFrameRef ?? "",
        };
    }
    return { settings, visualStyle, shots };
}

const HANDOFF_SETTING_LABELS: Record<string, string> = {
    textModel: "文本模型",
    imageModel: "图片模型",
    videoModel: "视频模型",
    audioModel: "音频模型",
    style: "项目风格",
    imageRatio: "图片比例",
    imageQuality: "图片质量",
    videoRatio: "视频比例",
    videoQuality: "视频质量",
    videoSeconds: "视频时长",
    videoAccountId: "项目桥接账号",
    targetSeconds: "目标时长",
    lens: "镜头",
    aperture: "光圈",
    keyLight: "主光",
    fillLight: "辅光",
    composition: "构图",
    narratorVoice: "旁白音色",
    concurrency: "任务并发",
};

const HANDOFF_VISUAL_LABELS: Record<string, string> = {
    mainStyle: "主风格",
    renderMode: "渲染模式",
    palette: "色板",
    photography: "摄影",
    lighting: "光线",
    material: "材质",
    negative: "负面风格",
    consistency: "一致性",
};

const HANDOFF_MODEL_PARAM_LABELS: Record<string, string> = {
    imageModel: "图片模型",
    videoModel: "视频模型",
    audioModel: "音频模型",
    imageRatio: "图片比例",
    videoRatio: "视频比例",
    videoSeconds: "视频时长",
    videoQuality: "视频画质",
    videoAccountId: "项目桥接账号",
    narratorVoice: "旁白音色",
};

function changedLabels(frozen: Record<string, string> | undefined, current: Record<string, string> | undefined, labels: Record<string, string>) {
    const currentValues = current ?? {};
    return Object.keys(labels).filter((key) => String(frozen?.[key] ?? "") !== String(currentValues[key] ?? "")).map((key) => labels[key]);
}

function generationStaleReasons(project: StudioProject, episode: StudioEpisode, document: StudioStoryboardDocument, handoff: StudioStoryboardHandoff): string[] {
    if (!handoff.generation || !handoff.generation.shots || typeof handoff.generation.shots !== "object") {
        return ["交接对象缺少生成输入快照（提示词、首尾帧或模型参数）；必须重新确认交接。"];
    }
    const current = handoffGeneration(project, episode, document);
    const reasons: string[] = [];
    if (JSON.stringify(handoff.generation.settings) !== JSON.stringify(current.settings)) {
        const labels = changedLabels(handoff.generation.settings, current.settings, HANDOFF_SETTING_LABELS);
        reasons.push(`项目生成设置在交接后已变化：${labels.length ? labels.join("、") : "其他配置"}。必须回到第四步重新生成并确认正式交接。`);
    }
    if (JSON.stringify(handoff.generation.visualStyle) !== JSON.stringify(current.visualStyle)) {
        const labels = changedLabels(handoff.generation.visualStyle, current.visualStyle, HANDOFF_VISUAL_LABELS);
        reasons.push(`项目视觉风格在交接后已变化：${labels.length ? labels.join("、") : "其他视觉配置"}。必须回到第四步重新确认交接。`);
    }
    for (const shot of handoff.shots) {
        const approved = handoff.generation.shots[shot.shotId];
        const currentShot = current.shots[shot.shotId];
        if (!approved || !currentShot) {
            reasons.push(`镜头 ${shot.shotNumber} 的交接生成快照不完整。`);
            continue;
        }
        if (approved.firstFrameRef !== currentShot.firstFrameRef) reasons.push(`镜头 ${shot.shotNumber} 的首帧在交接后已变化。`);
        if (approved.lastFrameRef !== currentShot.lastFrameRef) reasons.push(`镜头 ${shot.shotNumber} 的尾帧在交接后已变化。`);
        if (approved.duration !== currentShot.duration) reasons.push(`镜头 ${shot.shotNumber} 的计划时长在交接后已变化。`);
        if (approved.promptVersion !== currentShot.promptVersion) {
            reasons.push(`镜头 ${shot.shotNumber} 的视频提示词或影响提示词的字段在交接后已变化。`);
        }
        if (approved.imagePrompt !== currentShot.imagePrompt) {
            reasons.push(`镜头 ${shot.shotNumber} 的图片提示词在交接后已变化。`);
        }
        if (JSON.stringify(approved.referenceRefs) !== JSON.stringify(currentShot.referenceRefs)) {
            reasons.push(`镜头 ${shot.shotNumber} 的参考图清单在交接后已变化。`);
        }
        const modelKeys = Object.keys(HANDOFF_MODEL_PARAM_LABELS);
        const changedModelKeys = modelKeys.filter((key) => approved.modelParams?.[key] !== currentShot.modelParams?.[key]);
        if (changedModelKeys.length) {
            reasons.push(`镜头 ${shot.shotNumber} 的生成模型参数在交接后已变化：${changedModelKeys.map((key) => HANDOFF_MODEL_PARAM_LABELS[key]).join("、")}。`);
        }
    }
    return [...new Set(reasons)];
}

export function buildStoryboardHandoff(input: {
    project: StudioProject;
    episode: StudioEpisode;
    actor?: string;
    analysis?: StudioStoryboardReviewAnalysis;
    unsavedReason?: string;
    now?: string;
}): StudioStoryboardHandoff | undefined {
    const now = input.now ?? nowIso();
    const production = input.episode.production;
    const document = production?.storyboard;
    if (!document) return undefined;
    const finalStatus = buildStoryboardFinalStatus(input);
    const snapshots = production?.storyboardVersions ?? [];
    const formal = formalSnapshotForVersion(snapshots, document.storyboardVersion);
    if (!formal) return undefined;
    const analysis = input.analysis ?? analyzeStoryboardReview({ document, script: production?.script, review: production?.storyboardReview });
    const review = analysis.review;
    const scenes = handoffScenes(input.project, document.episodeId, document, production?.script);
    const previews = production?.storyboardPreviews ?? [];
    const continuity = latestContinuityRun(review, document.storyboardVersion);
    const continuityIssues = review.issues.filter((issue) => issue.ruleId?.startsWith("continuity.") && issue.status === "open" && !issue.continuityStale);

    const shots: StudioStoryboardHandoffShot[] = document.shots.map((shot) => {
        const scene = scenes.find((item) => item.sceneId === shot.sceneId);
        const record = review.shots[shot.shotId];
        const preview = latestPreviewForShot({ previews, document, snapshots, shotId: shot.shotId });
        const reviewStatus = analysis.statuses[shot.shotId] ?? effectiveShotReviewStatus(document, review, shot);
        return {
            ...shot,
            sceneTitle: scene?.sceneTitle ?? "",
            reviewStatus,
            review: stampedReviewRecord(record, input.project.id, document.episodeId),
            preview: preview
                ? {
                      previewId: preview.previewId,
                      kind: preview.kind,
                      storageKey: preview.storageKey ?? "",
                      storyboardVersion: preview.storyboardVersion,
                      storyboardSnapshotId: preview.storyboardSnapshotId,
                      contentHash: preview.contentHash,
                  }
                : undefined,
            openIssues: review.issues
                .filter((issue) => issue.shotId === shot.shotId && issue.status === "open" && !issue.continuityStale)
                .map((issue) => ({ ...issue, projectId: input.project.id, episodeId: document.episodeId })),
        };
    });

    const continuityPayload: StudioStoryboardHandoffContinuity = {
        latestRun: continuity,
        runs: (review.continuityRuns ?? []).map((run) => ({ ...run })),
        openIssues: continuityIssues.map((issue) => ({ ...issue, projectId: input.project.id, episodeId: document.episodeId })),
    };

    const seed = `${input.project.id}:${document.episodeId}:${document.storyboardVersion}:${finalStatus.contentHash}:${review.updatedAt ?? ""}`;
    return {
        version: 1,
        handoffId: `sbh-${simpleHash(seed)}`,
        projectId: input.project.id,
        episodeId: document.episodeId,
        episodeNumber: document.episodeNumber,
        storyboardVersion: document.storyboardVersion,
        contentHash: finalStatus.contentHash,
        storyboardSnapshotId: formal.snapshotId,
        reviewUpdatedAt: review.updatedAt,
        finalStatus,
        shots,
        groups: document.groups.map((group) => ({ ...group, projectId: input.project.id, episodeId: document.episodeId })),
        scenes,
        assets: collectHandoffAssets(input.project, document.episodeId, document, scenes),
        generation: handoffGeneration(input.project, input.episode, document),
        continuity: continuityPayload,
        audits: review.audits.map((audit) => ({ ...audit, projectId: audit.projectId ?? input.project.id, episodeId: audit.episodeId || document.episodeId })),
        proposals: (review.proposals ?? []).map((proposal) => ({ ...proposal, projectId: input.project.id, episodeId: document.episodeId })),
        actor: input.actor ?? "本地用户",
        createdAt: now,
    };
}

/** 读取持久化 handoff 前先做结构校验；损坏数据必须 fail-closed，不能因字段缺失而放行。 */
function invalidHandoffReason(handoff: StudioStoryboardHandoff | undefined): string | undefined {
    if (!handoff || typeof handoff !== "object") return "交接对象缺失";
    if (typeof handoff.handoffId !== "string" || !handoff.handoffId) return "交接对象 ID 缺失";
    if (!Array.isArray(handoff.shots) || !Array.isArray(handoff.groups) || !Array.isArray(handoff.scenes) || !Array.isArray(handoff.assets)) {
        return "交接对象的镜头 / 镜头组 / 场景 / 资产清单损坏";
    }
    if (!handoff.shots.every((shot) => shot && typeof shot.shotId === "string" && typeof shot.shotNumber === "number")) {
        return "交接对象的镜头条目损坏";
    }
    if (!handoff.groups.every((group) => group && typeof group.shotGroupId === "string")) {
        return "交接对象的镜头组条目损坏";
    }
    if (!handoff.scenes.every((scene) => scene && typeof scene.sceneId === "string")) {
        return "交接对象的场景条目损坏";
    }
    if (!handoff.assets.every((asset) => asset && typeof asset.assetId === "string" && typeof asset.kind === "string")) {
        return "交接对象的资产条目损坏";
    }
    if (!handoff.finalStatus || typeof handoff.finalStatus.status !== "string" || !handoff.finalStatus.counts || typeof handoff.finalStatus.counts.approved !== "number") {
        return "交接对象缺少最终验收快照";
    }
    if (!handoff.continuity || !Array.isArray(handoff.continuity.runs) || !Array.isArray(handoff.continuity.openIssues)) {
        return "交接对象的连续性结果损坏";
    }
    if (!handoff.generation || typeof handoff.generation !== "object" || !handoff.generation.shots || typeof handoff.generation.shots !== "object") {
        return "交接对象缺少生成输入快照";
    }
    if (!handoff.shots.every((shot) => Boolean(handoff.generation.shots[shot.shotId]))) {
        return "交接对象的逐镜生成快照不完整";
    }
    if (typeof handoff.storyboardVersion !== "number" || typeof handoff.contentHash !== "string" || typeof handoff.storyboardSnapshotId !== "string") {
        return "交接对象的版本 / 内容签名 / 快照身份损坏";
    }
    return undefined;
}

/** 迁移/工厂会补一个空的 adaptation 外壳；只有实际规划或蓝图存在时才视为新改编项目。 */
function hasAdaptationContent(project: StudioProject) {
    const adaptation = project.adaptation;
    if (!adaptation) return false;
    return Boolean(adaptation.versionNumber > 0 || adaptation.blueprint || adaptation.episodePlans?.length || adaptation.handoff);
}

/** 第五步唯一门禁入口：legacy 只用于没有正式分镜和正式改编内容的旧 V2 项目。 */
export function buildStoryboardHandoffGate(input: {
    project: StudioProject;
    episode: StudioEpisode;
    unsavedReason?: string;
    now?: string;
}): StudioStoryboardHandoffGate {
    const production = input.episode.production;
    const document = production?.storyboard;
    if (!document) {
        if (!hasAdaptationContent(input.project) && input.project.legacySequenceId) {
            return {
                status: "legacy_readonly",
                reasons: ["这是旧版项目，没有正式分镜与正式交接；历史分集、镜头、图片和视频只读保留，可查看和导出，但不能创建新的视频 / 音频任务。已提交的旧远程任务可在任务中心安全续查，不会写入当前正式交接。"],
            };
        }
        return { status: "blocked", reasons: ["第四步尚未生成正式分镜，不能进入第五步生成。"] };
    }
    const finalStatus = buildStoryboardFinalStatus(input);
    const handoff = production?.storyboardHandoff;
    if (finalStatus.status !== "ready") {
        return {
            status: handoff ? "stale" : "blocked",
            reasons: finalStatus.blockingReasons.length ? finalStatus.blockingReasons : ["第四步最终验收未通过"],
            finalStatus,
            handoff,
        };
    }
    if (!handoff) {
        return { status: "blocked", reasons: ["第四步尚未确认交接；请先在分镜审核页完成最终验收并确认交接。"], finalStatus };
    }
    const invalidReason = invalidHandoffReason(handoff);
    if (invalidReason) {
        return { status: "blocked", reasons: [invalidReason], finalStatus, handoff };
    }
    const reasons: string[] = [];
    if (handoff.projectId !== input.project.id) reasons.push("交接对象不属于当前项目。");
    if (handoff.episodeId !== document.episodeId) reasons.push("交接对象不属于当前分集。");
    if (handoff.episodeNumber !== document.episodeNumber) reasons.push(`交接对象绑定第 ${handoff.episodeNumber} 集，当前正式分集为第 ${document.episodeNumber} 集。`);
    if (handoff.finalStatus.contentHash !== finalStatus.contentHash) reasons.push("交接对象内保存的最终验收内容签名与当前正式分镜不一致。");
    if (handoff.finalStatus.storyboardVersion !== document.storyboardVersion) reasons.push("交接对象内保存的最终验收版本与当前正式分镜不一致。");
    if ((handoff.finalStatus.storyboardSnapshotId ?? "") !== (finalStatus.storyboardSnapshotId ?? "")) reasons.push("交接对象内保存的 formal 快照身份与当前正式分镜不一致。");
    if (handoff.finalStatus.counts.total !== finalStatus.counts.total) reasons.push("交接对象内保存的镜头总数与当前正式分镜不一致。");
    if (handoff.storyboardVersion !== document.storyboardVersion) {
        reasons.push(`交接对象绑定 v${handoff.storyboardVersion}，当前正式分镜为 v${document.storyboardVersion}。`);
    }
    if (handoff.contentHash !== finalStatus.contentHash) reasons.push("交接对象的内容签名与当前正式分镜不一致。");
    if (handoff.storyboardSnapshotId !== finalStatus.storyboardSnapshotId) reasons.push("交接对象绑定的 formal 快照与当前正式分镜不一致。");
    if ((handoff.reviewUpdatedAt ?? "") !== (finalStatus.reviewUpdatedAt ?? "")) reasons.push("审核记录在交接后已变化，必须重新确认交接。");
    if (handoff.finalStatus.status !== "ready") reasons.push("交接对象本身不是 ready 状态。");
    const documentShotIds = document.shots.map((shot) => shot.shotId);
    const handoffShotIds = handoff.shots.map((shot) => shot.shotId);
    if (documentShotIds.join("|") !== handoffShotIds.join("|")) reasons.push("交接镜头清单与当前正式分镜不一致（镜头 ID、顺序或数量已变化）。");
    const documentGroupIds = document.groups.map((group) => group.shotGroupId);
    const handoffGroupIds = handoff.groups.map((group) => group.shotGroupId);
    if (documentGroupIds.join("|") !== handoffGroupIds.join("|")) reasons.push("交接镜头组清单与当前正式分镜不一致。");
    const documentSceneIds = [...new Set(document.shots.map((shot) => shot.sceneId))];
    const handoffSceneIds = handoff.scenes.map((scene) => scene.sceneId);
    if (documentSceneIds.join("|") !== handoffSceneIds.join("|")) reasons.push("交接场景清单与当前正式分镜不一致。");
    if (handoff.shots.length !== document.shots.length) reasons.push(`交接镜头数 ${handoff.shots.length} 与当前正式分镜 ${document.shots.length} 不一致。`);
    if (handoff.finalStatus.counts.approved !== finalStatus.counts.approved) reasons.push("交接时的已通过镜头数与当前审核不一致。");
    reasons.push(...generationStaleReasons(input.project, input.episode, document, handoff));

    for (const asset of handoff.assets) {
        const current = (input.project.assets ?? []).find((item) => item.id === asset.assetId);
        if (!current) {
            reasons.push(`交接资产「${asset.assetId}」已被删除。`);
            continue;
        }
        if (current.kind !== asset.kind) reasons.push(`交接资产「${asset.assetId}」类型已变化。`);
        if (Boolean(current.archived) !== asset.archived && current.archived) reasons.push(`交接资产「${asset.assetId}」已归档。`);
        if ((current.officialRef ?? "") !== (asset.officialRef ?? "")) reasons.push(`交接资产「${asset.assetId}」正式参考图已变化。`);
        const currentOfficialVersion = current.officialRef
            ? (current.versions ?? []).find((version) => version.storageKey === current.officialRef)
            : undefined;
        if ((currentOfficialVersion?.id ?? "") !== (asset.officialVersionId ?? "")) {
            reasons.push(`交接资产「${asset.assetId}」的正式参考版本已变化（同一路径被替换或重新指定），必须重新交接。`);
        }
    }

    for (const shot of handoff.shots) {
        if (!shot.preview) continue;
        const preview = (production?.storyboardPreviews ?? []).find((record) => record.previewId === shot.preview?.previewId);
        if (!preview) {
            reasons.push(`镜头 ${shot.shotNumber} 的交接预览引用已不存在。`);
            continue;
        }
        const valid = latestPreviewForShot({
            previews: [preview],
            document,
            snapshots: production?.storyboardVersions ?? [],
            shotId: shot.shotId,
        });
        if (!valid) reasons.push(`镜头 ${shot.shotNumber} 的交接预览已失效。`);
    }

    if (reasons.length) return { status: "stale", reasons: [...new Set(reasons)], finalStatus, handoff };
    return { status: "ready", reasons: [], finalStatus, handoff };
}

/** 逐镜生成条件：交接 ready 后，第五步仍必须按当前正式首帧与提示词逐镜校验。 */
export function storyboardHandoffShotBlockers(handoff: StudioStoryboardHandoff | undefined, shotId: string, legacy: StudioEpisode["shots"][number] | undefined): string[] {
    const reasons: string[] = [];
    if (!handoff) return reasons;
    const shot = handoff.shots.find((item) => item.shotId === shotId);
    if (!shot) reasons.push("镜头不在交接对象中");
    if (!legacy?.imageRef) reasons.push("缺少正式首帧");
    if (!shot?.videoPrompt?.trim()) reasons.push("缺少视频提示词");
    if (!Number.isFinite(Number(shot?.duration)) || Number(shot?.duration) <= 0) reasons.push("镜头时长无效");
    const generation = handoff.generation?.shots?.[shotId];
    if (!generation) {
        reasons.push("交接缺少该镜头的生成输入快照");
        return reasons;
    }
    if (generation.firstFrameRef !== (legacy?.imageRef ?? "")) reasons.push("首帧在交接后已变化");
    if (generation.lastFrameRef !== (legacy?.videoLastFrameRef ?? "")) reasons.push("尾帧在交接后已变化");
    if (generation.duration !== Number(shot?.duration)) reasons.push("交接生成快照的时长与镜头不一致");
    return reasons;
}

