// Stage 4E：预览图身份与版本绑定。
// 预览只读正式分镜，不修改 storyboardVersion，也不能把旧版本图片冒充当前正式预览。

import { nanoid } from "nanoid";

import { simpleHash } from "./novel-chapters";
import { storyboardContentHash } from "./storyboard-snapshots";
import type {
    StudioProductionShot,
    StudioStoryboardDocument,
    StudioStoryboardPreviewKind,
    StudioStoryboardPreviewRecord,
    StudioStoryboardPreviewScope,
    StudioStoryboardVersion,
} from "@/types/studio-production";

const nowIso = () => new Date().toISOString();

export const STORYBOARD_PREVIEW_KIND_LABEL: Record<StudioStoryboardPreviewKind, string> = {
    temporary: "临时预览",
    review: "审核参考预览",
    formal: "正式版本预览",
};

export const STORYBOARD_PREVIEW_SCOPE_LABEL: Record<StudioStoryboardPreviewScope, string> = {
    shot: "单镜预览",
    selection: "选中镜头批量预览",
    episode: "整集分镜预览",
    grid: "九宫格预览",
};

export const STORYBOARD_PREVIEW_STATUS_LABEL: Record<StudioStoryboardPreviewRecord["status"], string> = {
    queued: "等待生成",
    running: "生成中",
    succeeded: "已生成",
    failed: "生成失败",
};

function cloneDocument(document: StudioStoryboardDocument): StudioStoryboardDocument {
    return JSON.parse(JSON.stringify(document)) as StudioStoryboardDocument;
}

function formalSnapshotForVersion(snapshots: StudioStoryboardVersion[], version: number) {
    return snapshots.find((snapshot) => snapshot.snapshotType === "formal" && snapshot.version === version);
}

function uniqueShotIds(document: StudioStoryboardDocument, requested?: string[]) {
    if (!requested?.length) return document.shots.map((shot) => shot.shotId);
    return [...new Set(requested)].filter((shotId) => document.shots.some((shot) => shot.shotId === shotId));
}

export type StudioStoryboardPreviewPlan =
    | { ok: false; error: string; missingShotIds?: string[] }
    | {
          ok: true;
          previewId: string;
          kind: StudioStoryboardPreviewKind;
          scope: StudioStoryboardPreviewScope;
          scopeKey: string;
          storyboardVersion: number;
          storyboardSnapshotId?: string;
          contentHash: string;
          requestedShotCount: number;
          omittedShotIds: string[];
          shots: { shotId: string; shotGroupId: string; prompt: string }[];
          shotGroupIds: string[];
      };

function fallbackPreviewPrompt(shot: StudioProductionShot) {
    return [
        shot.shotSize,
        shot.cameraAngle,
        shot.cameraMovement,
        shot.composition,
        shot.foreground,
        shot.midground,
        shot.background,
        shot.characterBlocking,
        shot.action,
        shot.lighting,
        shot.environment,
    ]
        .filter((value) => value && String(value).trim())
        .join("；");
}

/** 只规划请求，不调用模型。声明的 scope 与实际 shots 必须一致。 */
export function planStoryboardPreviewGeneration(input: {
    document: StudioStoryboardDocument;
    snapshots: StudioStoryboardVersion[];
    scope: StudioStoryboardPreviewScope;
    kind: StudioStoryboardPreviewKind;
    shotIds?: string[];
    previewId?: string;
}): StudioStoryboardPreviewPlan {
    const document = input.document;
    const missing = (input.shotIds ?? []).filter((shotId) => !document.shots.some((shot) => shot.shotId === shotId));
    if (missing.length) return { ok: false, error: `预览目标镜头不存在：${missing.join("、")}`, missingShotIds: missing };
    const requested = uniqueShotIds(document, input.shotIds);
    if (!requested.length) return { ok: false, error: "没有可预览的镜头" };
    if (input.scope === "shot" && requested.length !== 1) {
        return { ok: false, error: "单镜预览只能指定一个镜头" };
    }
    if (input.scope === "grid") {
        const selected = requested.slice(0, 9);
        return buildPlan(document, input, selected, requested, requested.slice(9));
    }
    if (input.scope === "episode") return buildPlan(document, input, document.shots.map((shot) => shot.shotId), requested, []);
    return buildPlan(document, input, requested, requested, []);
}

function buildPlan(
    document: StudioStoryboardDocument,
    input: { snapshots: StudioStoryboardVersion[]; scope: StudioStoryboardPreviewScope; kind: StudioStoryboardPreviewKind; previewId?: string },
    shotIds: string[],
    requested: string[],
    omittedShotIds: string[],
): StudioStoryboardPreviewPlan {
    const missing = shotIds.filter((shotId) => !document.shots.some((shot) => shot.shotId === shotId));
    if (missing.length) return { ok: false, error: `预览目标镜头不存在：${missing.join("、")}`, missingShotIds: missing };
    const formal = formalSnapshotForVersion(input.snapshots, document.storyboardVersion);
    if (input.kind === "formal" && !formal) {
        return { ok: false, error: `正式分镜 v${document.storyboardVersion} 没有 formal 快照，不能生成“正式版本预览”；请先完成一次正式写入或生成审核参考预览` };
    }
    const contentHash = storyboardContentHash(document);
    const scopeKey = `${input.scope}:${shotIds.join(",")}`;
    const previewId = input.previewId ?? `sbp-${simpleHash(`${document.episodeId}:${document.storyboardVersion}:${input.kind}:${scopeKey}:${contentHash}:${nowIso()}:${nanoid(8)}`)}`;
    const shots = shotIds.map((shotId) => {
        const shot = document.shots.find((item) => item.shotId === shotId)!;
        return {
            shotId,
            shotGroupId: shot.shotGroupId,
            prompt: shot.imagePrompt?.trim() || fallbackPreviewPrompt(shot),
        };
    });
    return {
        ok: true,
        previewId,
        kind: input.kind,
        scope: input.scope,
        scopeKey,
        storyboardVersion: document.storyboardVersion,
        storyboardSnapshotId: formal?.snapshotId,
        contentHash,
        requestedShotCount: requested.length,
        omittedShotIds,
        shots,
        shotGroupIds: [...new Set(shots.map((shot) => shot.shotGroupId))],
    };
}

export function createStoryboardPreviewRecord(input: {
    plan: Extract<StudioStoryboardPreviewPlan, { ok: true }>;
    projectId?: string;
    episodeId: string;
    shotId: string;
    shotGroupId: string;
    prompt: string;
    status: StudioStoryboardPreviewRecord["status"];
    storageKey?: string;
    model?: string;
    paramsSnapshot?: Record<string, string>;
    error?: string;
    now?: string;
}): StudioStoryboardPreviewRecord {
    const now = input.now ?? nowIso();
    return {
        previewId: `${input.plan.previewId}-${simpleHash(input.shotId)}`,
        projectId: input.projectId,
        episodeId: input.episodeId,
        storyboardVersion: input.plan.storyboardVersion,
        storyboardSnapshotId: input.plan.storyboardSnapshotId,
        contentHash: input.plan.contentHash,
        kind: input.plan.kind,
        scope: input.plan.scope,
        scopeKey: input.plan.scopeKey,
        status: input.status,
        shotIds: [input.shotId],
        shotGroupIds: [input.shotGroupId],
        storageKey: input.storageKey,
        prompt: input.prompt,
        model: input.model,
        paramsSnapshot: input.paramsSnapshot,
        error: input.error,
        createdAt: now,
        updatedAt: now,
        generatedAt: input.status === "succeeded" ? now : undefined,
    };
}

export type StudioStoryboardPreviewValidation =
    | { ok: true; record: StudioStoryboardPreviewRecord }
    | { ok: false; reason: string };

/**
 * 预览只有在“版本 + 内容签名 + 快照身份 + 资源状态”全部匹配时才算当前预览。
 * formal 预览额外要求绑定 formal 快照。
 */
export function validateStoryboardPreviewReference(
    record: StudioStoryboardPreviewRecord,
    document: StudioStoryboardDocument | undefined,
    snapshots: StudioStoryboardVersion[],
): StudioStoryboardPreviewValidation {
    if (!document) return { ok: false, reason: "当前正式分镜不存在" };
    if (record.status !== "succeeded" || !record.storageKey) return { ok: false, reason: "预览图片尚未成功生成" };
    if (record.episodeId !== document.episodeId) return { ok: false, reason: "预览不属于当前分集" };
    if (record.storyboardVersion !== document.storyboardVersion) {
        return { ok: false, reason: `预览绑定 v${record.storyboardVersion}，当前正式已 v${document.storyboardVersion}` };
    }
    if (record.contentHash !== storyboardContentHash(document)) {
        return { ok: false, reason: "预览内容签名与当前正式分镜不一致" };
    }
    if (record.storyboardSnapshotId) {
        const snapshot = snapshots.find((item) => item.snapshotId === record.storyboardSnapshotId);
        if (!snapshot) return { ok: false, reason: "预览绑定的快照已不存在" };
        if (snapshot.version !== record.storyboardVersion) return { ok: false, reason: "预览绑定的快照版本与预览版本不一致" };
        if (record.kind === "formal" && snapshot.snapshotType !== "formal") {
            return { ok: false, reason: "正式版本预览绑定的不是 formal 快照" };
        }
    } else if (record.kind === "formal") {
        return { ok: false, reason: "正式版本预览缺少 formal 快照身份" };
    }
    return { ok: true, record };
}

function previewCandidatesForShot(input: {
    previews: StudioStoryboardPreviewRecord[] | undefined;
    shotId: string;
    kind?: StudioStoryboardPreviewKind;
}) {
    return (input.previews ?? [])
        .filter((record) => record.shotIds.includes(input.shotId) && (!input.kind || record.kind === input.kind))
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/** 同一 scope / kind 下只返回当前有效的最新一条，旧记录仍留在历史数组，不删除。 */
export function latestPreviewForShot(input: {
    previews: StudioStoryboardPreviewRecord[] | undefined;
    document: StudioStoryboardDocument | undefined;
    snapshots: StudioStoryboardVersion[];
    shotId: string;
    kind?: StudioStoryboardPreviewKind;
}): StudioStoryboardPreviewRecord | undefined {
    return previewCandidatesForShot(input).find((record) => validateStoryboardPreviewReference(record, input.document, input.snapshots).ok);
}

/** UI 展示用：返回最新一次尝试，失败 / 旧版本记录也必须可见，不能伪装成“未生成”。 */
export function latestPreviewAttemptForShot(input: {
    previews: StudioStoryboardPreviewRecord[] | undefined;
    shotId: string;
    kind?: StudioStoryboardPreviewKind;
}): StudioStoryboardPreviewRecord | undefined {
    return previewCandidatesForShot(input)[0];
}

export function normalizeStoryboardPreviews(value: StudioStoryboardPreviewRecord[] | undefined): StudioStoryboardPreviewRecord[] {
    if (!Array.isArray(value)) return [];
    const used = new Set<string>();
    return value
        .filter((record) => record && typeof record.previewId === "string" && typeof record.episodeId === "string")
        .map((record) => {
            const previewId = used.has(record.previewId) ? `${record.previewId}-${simpleHash(`${record.shotIds.join(",")}:${record.createdAt}`)}` : record.previewId;
            used.add(previewId);
            return {
                ...record,
                previewId,
                storyboardVersion: Number(record.storyboardVersion) || 0,
                contentHash: typeof record.contentHash === "string" ? record.contentHash : "",
                scope: ["shot", "selection", "episode", "grid"].includes(record.scope) ? record.scope : "shot",
                kind: ["temporary", "review", "formal"].includes(record.kind) ? record.kind : "temporary",
                status: ["queued", "running", "succeeded", "failed"].includes(record.status) ? record.status : "failed",
                shotIds: Array.isArray(record.shotIds) ? record.shotIds : [],
                shotGroupIds: Array.isArray(record.shotGroupIds) ? record.shotGroupIds : [],
                createdAt: typeof record.createdAt === "string" ? record.createdAt : nowIso(),
                updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : nowIso(),
            };
        })
        .slice(0, 120);
}

export function previewVersionSummary(previews: StudioStoryboardPreviewRecord[] | undefined, version: number) {
    const records = (previews ?? []).filter((record) => record.storyboardVersion === version);
    return {
        total: records.length,
        succeeded: records.filter((record) => record.status === "succeeded").length,
        failed: records.filter((record) => record.status === "failed").length,
        formal: records.filter((record) => record.kind === "formal" && record.status === "succeeded").length,
    };
}

export function previewKindLabel(kind: StudioStoryboardPreviewKind | undefined) {
    return kind ? STORYBOARD_PREVIEW_KIND_LABEL[kind] : "未记录";
}
