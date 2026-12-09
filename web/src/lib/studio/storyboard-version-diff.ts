// Stage 4E：正式分镜版本差异。
// 必须定位到具体镜头 / 镜头组 / 字段，不能只展示两段 JSON 的文本 diff。

import type {
    StudioProductionShot,
    StudioShotGroup,
    StudioStoryboardDocument,
    StudioStoryboardPreviewRecord,
    StudioStoryboardVersion,
} from "@/types/studio-production";

export type StudioStoryboardDiffField = {
    path: string;
    label: string;
    before: string;
    after: string;
};

export type StudioStoryboardShotDiff = {
    shotId: string;
    shotNumber: number;
    status: "added" | "removed" | "changed" | "unchanged";
    fields: StudioStoryboardDiffField[];
};

export type StudioStoryboardGroupDiff = {
    shotGroupId: string;
    sceneId: string;
    status: "added" | "removed" | "changed" | "unchanged";
    fields: StudioStoryboardDiffField[];
};

export type StudioStoryboardVersionDiff = {
    currentVersion: number;
    targetVersion: number;
    targetSnapshotId?: string;
    summary: {
        currentShots: number;
        targetShots: number;
        shotDelta: number;
        currentGroups: number;
        targetGroups: number;
        groupDelta: number;
        changedShots: number;
        changedGroups: number;
    };
    order: {
        before: string[];
        after: string[];
        changed: boolean;
    };
    documentFields: StudioStoryboardDiffField[];
    shots: StudioStoryboardShotDiff[];
    groups: StudioStoryboardGroupDiff[];
    hasChanges: boolean;
    notes: string[];
};

const same = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

function text(value: unknown): string {
    if (value === undefined || value === null) return "";
    if (typeof value === "string") return value.trim();
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
}

function list(lines: string[]) {
    return lines.filter(Boolean).join("\n");
}

function shotOrder(document: StudioStoryboardDocument) {
    return document.groups.flatMap((group) => group.shotIds.map((shotId) => `${group.shotGroupId}/${shotId}`));
}

function shotFieldReaders(shot: StudioProductionShot, group: StudioShotGroup | undefined, previews: StudioStoryboardPreviewRecord[] | undefined, version: number) {
    return {
        duration: `${shot.duration}s`,
        shotSize: shot.shotSize,
        cameraPosition: shot.cameraPosition,
        cameraAngle: shot.cameraAngle,
        lens: shot.lens,
        cameraMovement: shot.cameraMovement || "固定",
        composition: shot.composition,
        foreground: shot.foreground,
        midground: shot.midground,
        background: shot.background,
        characterBlocking: shot.characterBlocking,
        eyeline: shot.eyeline,
        action: shot.action,
        facialExpression: shot.facialExpression,
        emotion: shot.emotion,
        dialogue: list(shot.dialogue.map((line) => `${line.speaker}：${line.text}${line.delivery ? `（${line.delivery}）` : ""}`)),
        voiceOver: shot.voiceOver,
        soundEffects: shot.soundEffects,
        backgroundMusic: shot.backgroundMusic,
        lighting: shot.lighting,
        environment: shot.environment,
        characterBindings: list(shot.characterBindings.map((binding) => `${binding.name}(${binding.characterId})`)),
        outfitBindings: list((shot.outfitBindings ?? []).map((binding) => `${binding.characterId} → ${binding.outfitId}`)),
        sceneBindings: `${shot.sceneBindings?.locationId ?? ""} / ${shot.sceneBindings?.locationVariantId ?? ""}`,
        propBindings: list((shot.propBindings ?? []).map((binding) => `${binding.name}(${binding.propId}) ${binding.state}`)),
        continuity: JSON.stringify(shot.continuity ?? null),
        continuityRules: list(shot.continuityRules ?? []),
        shotGroup: shot.shotGroupId,
        sourceScriptSceneId: shot.sourceScriptSceneId,
        sourceReferences: JSON.stringify(shot.sourceReferences ?? null),
        imagePrompt: shot.imagePrompt ?? "",
        videoPrompt: shot.videoPrompt ?? "",
        keyframeRefs: list(shot.keyframeRefs ?? []),
        reviewStatus: shot.status,
        shotVersion: String(shot.version),
        locked: shot.locked ? "锁定" : "未锁定",
        manualEditedAt: shot.manualEditedAt ?? "",
        manualEditedFields: list(shot.manualEditedFields ?? []),
        previewRefs: previewRefsText(previews, version, shot.shotId, group?.shotGroupId),
    };
}

function previewRefsText(previews: StudioStoryboardPreviewRecord[] | undefined, version: number, shotId: string, groupId?: string) {
    const records = (previews ?? []).filter(
        (record) => record.storyboardVersion === version && (record.shotIds.includes(shotId) || (!record.shotIds.length && groupId && record.shotGroupIds.includes(groupId))),
    );
    if (!records.length) return "未生成/未绑定";
    return records
        .map((record) => `${record.kind}:${record.status}:${record.storageKey ? "有资源" : record.error ? `失败(${record.error})` : "无资源"}`)
        .join(" | ");
}

const SHOT_FIELD_LABELS: Record<string, string> = {
    duration: "镜头时长",
    shotSize: "景别",
    cameraPosition: "机位",
    cameraAngle: "机位角度",
    lens: "镜头焦距",
    cameraMovement: "运镜",
    composition: "构图",
    foreground: "前景",
    midground: "中景层",
    background: "背景",
    characterBlocking: "人物位置与调度",
    eyeline: "视线关系",
    action: "人物动作",
    facialExpression: "微表情",
    emotion: "情绪",
    dialogue: "对白",
    voiceOver: "旁白",
    soundEffects: "音效",
    backgroundMusic: "背景音乐",
    lighting: "光照",
    environment: "环境",
    characterBindings: "角色绑定",
    outfitBindings: "服装变体",
    sceneBindings: "场景与场景变体",
    propBindings: "道具绑定",
    continuity: "结构化连续性上下文",
    continuityRules: "连续性规则",
    shotGroup: "所属 ShotGroup",
    sourceScriptSceneId: "来源剧本场景",
    sourceReferences: "分镜来源引用",
    imagePrompt: "图像提示词",
    videoPrompt: "视频提示词",
    keyframeRefs: "关键帧引用",
    reviewStatus: "审核状态",
    shotVersion: "镜头版本",
    locked: "锁定状态",
    manualEditedAt: "人工编辑时间",
    manualEditedFields: "人工编辑字段",
    previewRefs: "预览图引用",
};

function groupFieldReaders(group: StudioShotGroup) {
    return {
        sceneId: group.sceneId,
        groupNumber: String(group.groupNumber),
        sceneTitle: group.sceneTitle,
        sharedLayout: group.sharedLayout,
        characterStartPositions: list(group.characterStartPositions.map((item) => `${item.characterId}:${item.position}/${item.orientation}/${item.eyeline}`)),
        cameraAxis: group.cameraAxis,
        propStates: group.propStates,
        timeOfDay: group.timeOfDay,
        lighting: group.lighting,
        weather: group.weather,
        continuity: JSON.stringify(group.continuity ?? null),
        continuityRules: list(group.continuityRules),
        reviewedByUser: group.reviewedByUser ? "已复核" : "未复核",
        shotIds: group.shotIds.join(","),
    };
}

const GROUP_FIELD_LABELS: Record<string, string> = {
    sceneId: "所属场景",
    groupNumber: "镜头组序号",
    sceneTitle: "场景标题",
    sharedLayout: "共享布局",
    characterStartPositions: "角色起始位置",
    cameraAxis: "摄影机轴线",
    propStates: "道具状态",
    timeOfDay: "时间",
    lighting: "光照",
    weather: "天气",
    continuity: "结构化连续性上下文",
    continuityRules: "连续性规则",
    reviewedByUser: "用户复核",
    shotIds: "镜头组成",
};

const DOCUMENT_FIELD_LABELS: Record<string, string> = {
    sourceScriptId: "来源剧本 ID",
    sourceScriptVersion: "来源剧本版本",
    sourceEpisodePlanId: "来源分集规划",
    sourceBlueprintVersion: "来源蓝图版本",
    sourceHandoffId: "来源 2B 交接",
    status: "分镜状态",
    stale: "剧本变更 stale 标记",
    restoredFromSnapshotId: "恢复来源快照",
    appliedDraftId: "应用来源草稿",
    sourceSceneVersions: "场景依赖版本",
    checksCount: "确定性检查条数",
};

function documentFieldReaders(document: StudioStoryboardDocument) {
    return {
        sourceScriptId: document.sourceScriptId,
        sourceScriptVersion: String(document.sourceScriptVersion),
        sourceEpisodePlanId: document.sourceEpisodePlanId,
        sourceBlueprintVersion: String(document.sourceBlueprintVersion),
        sourceHandoffId: document.sourceHandoffId,
        status: document.status,
        stale: JSON.stringify(document.stale ?? null),
        restoredFromSnapshotId: document.restoredFromSnapshotId ?? "",
        appliedDraftId: document.appliedDraftId ?? "",
        sourceSceneVersions: JSON.stringify(document.sourceSceneVersions ?? null),
        checksCount: String(document.checks?.length ?? 0),
    };
}

function fieldDiff(
    before: Record<string, string>,
    after: Record<string, string>,
    includeOrder = true,
): StudioStoryboardDiffField[] {
    const fields: StudioStoryboardDiffField[] = [];
    for (const key of Object.keys(after)) {
        if (!includeOrder && key === "order") continue;
        if (same(before[key], after[key])) continue;
        fields.push({
            path: key,
            label: SHOT_FIELD_LABELS[key] ?? GROUP_FIELD_LABELS[key] ?? DOCUMENT_FIELD_LABELS[key] ?? key,
            before: before[key] ?? "",
            after: after[key] ?? "",
        });
    }
    return fields;
}

/** 仅比较，不修改任何正式文档或预览记录。 */
export function diffStoryboardVersions(input: {
    current: StudioStoryboardDocument;
    target: StudioStoryboardDocument;
    targetSnapshotId?: string;
    currentPreviews?: StudioStoryboardPreviewRecord[];
    targetPreviews?: StudioStoryboardPreviewRecord[];
}): StudioStoryboardVersionDiff {
    const current = input.current;
    const target = input.target;
    const currentPreviews = input.currentPreviews ?? [];
    const targetPreviews = input.targetPreviews ?? currentPreviews;
    const currentGroups = new Map(current.groups.map((group) => [group.shotGroupId, group]));
    const targetGroups = new Map(target.groups.map((group) => [group.shotGroupId, group]));
    const currentShotById = new Map(current.shots.map((shot) => [shot.shotId, shot]));
    const targetShotById = new Map(target.shots.map((shot) => [shot.shotId, shot]));
    const currentOrder = shotOrder(current);
    const targetOrder = shotOrder(target);
    const runningOrder = currentOrder.toString();

    const shotIds = [...new Set([...currentOrder.flatMap((item) => item.split("/").slice(-1)), ...targetOrder.flatMap((item) => item.split("/").slice(-1)), ...currentShotById.keys(), ...targetShotById.keys()])];
    const shots: StudioStoryboardShotDiff[] = shotIds.map((shotId, index) => {
        const before = currentShotById.get(shotId);
        const after = targetShotById.get(shotId);
        if (!before) {
            return {
                shotId,
                shotNumber: after?.shotNumber ?? index + 1,
                status: "added",
                fields: [{ path: "shot", label: "镜头", before: "当前版本不存在", after: "目标版本存在" }],
            };
        }
        if (!after) {
            return {
                shotId,
                shotNumber: before.shotNumber,
                status: "removed",
                fields: [{ path: "shot", label: "镜头", before: "当前版本存在", after: "目标版本不存在" }],
            };
        }
        const beforeFields = {
            ...shotFieldReaders(before, currentGroups.get(before.shotGroupId), currentPreviews, current.storyboardVersion),
            order: `${currentOrder.findIndex((item) => item.endsWith(`/${shotId}`)) + 1}`,
        };
        const afterFields = {
            ...shotFieldReaders(after, targetGroups.get(after.shotGroupId), targetPreviews, target.storyboardVersion),
            order: `${targetOrder.findIndex((item) => item.endsWith(`/${shotId}`)) + 1}`,
        };
        const fields = fieldDiff(beforeFields, afterFields, false);
        if (!same(beforeFields.order, afterFields.order)) {
            fields.unshift({ path: "order", label: "镜头顺序", before: beforeFields.order, after: afterFields.order });
        }
        return { shotId, shotNumber: before.shotNumber, status: fields.length ? "changed" : "unchanged", fields };
    });

    const groupIds = [...new Set([...currentGroups.keys(), ...targetGroups.keys()])];
    const groups: StudioStoryboardGroupDiff[] = groupIds.map((shotGroupId) => {
        const before = currentGroups.get(shotGroupId);
        const after = targetGroups.get(shotGroupId);
        if (!before) {
            return {
                shotGroupId,
                sceneId: after?.sceneId ?? "",
                status: "added",
                fields: [{ path: "group", label: "镜头组", before: "当前版本不存在", after: "目标版本存在" }],
            };
        }
        if (!after) {
            return {
                shotGroupId,
                sceneId: before.sceneId,
                status: "removed",
                fields: [{ path: "group", label: "镜头组", before: "当前版本存在", after: "目标版本不存在" }],
            };
        }
        const fields = fieldDiff(groupFieldReaders(before), groupFieldReaders(after));
        return { shotGroupId, sceneId: before.sceneId, status: fields.length ? "changed" : "unchanged", fields };
    });

    const changedShots = shots.filter((shot) => shot.status !== "unchanged");
    const changedGroups = groups.filter((group) => group.status !== "unchanged");
    const documentFields = fieldDiff(documentFieldReaders(current), documentFieldReaders(target), false);
    const notes: string[] = [];
    if (runningOrder !== targetOrder.toString()) notes.push("镜头顺序或所属镜头组发生变化。");
    if (changedShots.some((shot) => shot.status === "added")) notes.push("目标版本包含当前版本没有的镜头；恢复会按目标版本重建镜头集合。");
    if (changedShots.some((shot) => shot.status === "removed")) notes.push("当前版本包含目标版本没有的镜头；恢复前必须确认这些镜头的删除影响。");
    if (!changedShots.length && !changedGroups.length && !documentFields.length) notes.push("两个版本的结构与已比较字段一致；仍建议查看预览图引用与审核状态。");

    return {
        currentVersion: current.storyboardVersion,
        targetVersion: target.storyboardVersion,
        targetSnapshotId: input.targetSnapshotId,
        summary: {
            currentShots: current.shots.length,
            targetShots: target.shots.length,
            shotDelta: target.shots.length - current.shots.length,
            currentGroups: current.groups.length,
            targetGroups: target.groups.length,
            groupDelta: target.groups.length - current.groups.length,
            changedShots: changedShots.length,
            changedGroups: changedGroups.length,
        },
        order: { before: currentOrder, after: targetOrder, changed: runningOrder !== targetOrder.toString() },
        documentFields,
        shots,
        groups,
        hasChanges: changedShots.length > 0 || changedGroups.length > 0 || documentFields.length > 0,
        notes,
    };
}

export function diffStoryboardSnapshot(input: {
    current: StudioStoryboardDocument;
    snapshot: StudioStoryboardVersion;
    currentPreviews?: StudioStoryboardPreviewRecord[];
    targetPreviews?: StudioStoryboardPreviewRecord[];
}): StudioStoryboardVersionDiff {
    return diffStoryboardVersions({
        current: input.current,
        target: input.snapshot.document,
        targetSnapshotId: input.snapshot.snapshotId,
        currentPreviews: input.currentPreviews,
        targetPreviews: input.targetPreviews,
    });
}
