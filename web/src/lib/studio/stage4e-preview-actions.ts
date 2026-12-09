// Stage 4E 预览执行层：生成图片、上传本地资源，再以 IndexedDB 事务绑定正式版本。
// 生成耗时期间正式版本可能变化；成功记录必须在事务内再次核对版本 + 内容签名。

import { effectiveProjectConfig } from "./model-profile";
import { planStoryboardPreviewGeneration, createStoryboardPreviewRecord, type StudioStoryboardPreviewPlan } from "./storyboard-preview";
import { storyboardContentHash } from "./storyboard-snapshots";
import { createIndexedDbStudioStateStore, parseStudioEnvelope, serializeStudioEnvelope, StudioStateVerificationError, type StudioStateStore } from "@/lib/studio-store-persistence";
import { requestGeneration } from "@/services/api/image";
import { uploadMediaFile } from "@/services/file-storage";
import { useConfigStore } from "@/stores/use-config-store";
import { findEpisode, findProject, useStudioStore } from "@/stores/use-studio-store";
import type { StudioProject } from "@/types/studio";
import type {
    StudioProductionShot,
    StudioStoryboardPreviewKind,
    StudioStoryboardPreviewRecord,
    StudioStoryboardPreviewScope,
    StudioStoryboardPreviewStatus,
} from "@/types/studio-production";

const nowIso = () => new Date().toISOString();

function replaceProduction(projects: StudioProject[], projectId: string, episodeId: string, production: NonNullable<StudioProject["episodes"][number]["production"]>) {
    const at = nowIso();
    return projects.map((project) => project.id !== projectId ? project : {
        ...project,
        episodes: project.episodes.map((episode) => episode.id === episodeId ? { ...episode, production, updatedAt: at } : episode),
        updatedAt: at,
    });
}

export type StudioPreviewPersistResult = { ok: boolean; record?: StudioStoryboardPreviewRecord; error?: string; projects?: StudioProject[] };

/**
 * 预览记录写入使用独立事务；不改变正式分镜，但成功记录必须与当前版本完全一致。
 * 如果生成期间版本变化，记录会以 failed 落盘，绝不会冒充当前预览。
 */
export async function persistStoryboardPreviewRecord(input: {
    projectId: string;
    episodeId: string;
    record: StudioStoryboardPreviewRecord;
    store?: StudioStateStore;
}): Promise<StudioPreviewPersistResult> {
    const store = input.store ?? createIndexedDbStudioStateStore();
    try {
        return await store.transact<StudioPreviewPersistResult>((currentRaw) => {
            const envelope = parseStudioEnvelope(currentRaw);
            if (!envelope?.state?.projects) return { result: { ok: false, error: "本地工作区不可读，预览记录未保存" } };
            const projects = envelope.state.projects as StudioProject[];
            const episode = projects.find((project) => project.id === input.projectId)?.episodes.find((item) => item.id === input.episodeId);
            const production = episode?.production;
            if (!episode || !production) return { result: { ok: false, error: "分集生产数据不存在，预览记录未保存" } };
            const current = production.storyboard;
            if (!current) return { result: { ok: false, error: "正式分镜不存在，预览记录未保存" } };
            const currentHash = storyboardContentHash(current);
            let record = input.record;
            if (record.status === "succeeded") {
                if (record.storyboardVersion !== current.storyboardVersion || record.contentHash !== currentHash) {
                    record = {
                        ...record,
                        status: "failed",
                        error: `生成期间正式分镜已变为 v${current.storyboardVersion}；预览未绑定当前版本`,
                        updatedAt: nowIso(),
                    };
                }
            }
            const existing = production.storyboardPreviews ?? [];
            const nextProduction = {
                ...production,
                storyboardPreviews: [record, ...existing].slice(0, 120),
                updatedAt: nowIso(),
            };
            const nextProjects = replaceProduction(projects, input.projectId, input.episodeId, nextProduction);
            const nextEnvelope = { ...envelope, state: { ...(envelope.state ?? {}), projects: nextProjects } };
            const nextRaw = serializeStudioEnvelope(nextEnvelope);
            const expectedHash = storyboardContentHash(current);
            return {
                nextRaw,
                result: { ok: true, record, projects: nextProjects },
                verify: (readBack) => {
                    const savedEnvelope = parseStudioEnvelope(readBack);
                    const savedEpisode = (savedEnvelope?.state?.projects as StudioProject[] | undefined)
                        ?.find((project) => project.id === input.projectId)
                        ?.episodes.find((item) => item.id === input.episodeId);
                    const savedRecord = savedEpisode?.production?.storyboardPreviews?.find((item) => item.previewId === record.previewId);
                    if (!savedRecord) throw new StudioStateVerificationError("预览记录回读失败");
                    if (savedRecord.status !== record.status) throw new StudioStateVerificationError("预览记录状态回读不一致");
                    if (savedEpisode?.production?.storyboard && storyboardContentHash(savedEpisode.production.storyboard) !== expectedHash) {
                        throw new StudioStateVerificationError("预览写入误改正式分镜");
                    }
                },
            };
        });
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "预览记录保存失败" };
    }
}

export type StudioPreviewGenerationResult = {
    ok: boolean;
    error?: string;
    plan?: StudioStoryboardPreviewPlan;
    records: StudioStoryboardPreviewRecord[];
    succeeded: number;
    failed: number;
};

function previewPrompt(shot: StudioProductionShot) {
    return shot.imagePrompt?.trim() || [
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
    ].filter(Boolean).join("；");
}

function paramsSnapshot(config: ReturnType<typeof effectiveProjectConfig>, project: StudioProject) {
    return {
        model: config.model || config.imageModel || "",
        size: config.size || "自动",
        quality: config.quality || "自动",
        ratio: project.settings.imageRatio || "自动",
        source: "stage4e-preview",
    };
}

/**
 * 真实生成入口。只有用户从 UI 确认后才会调用；测试通过注入 store 只验证记录落盘，
 * 不应在无授权时触发真实模型请求。
 */
export async function generateStoryboardPreviews(input: {
    projectId: string;
    episodeId: string;
    scope: StudioStoryboardPreviewScope;
    kind: StudioStoryboardPreviewKind;
    shotIds?: string[];
    store?: StudioStateStore;
    /** 供确定性测试注入，不传时走真实图片模型。 */
    generateImage?: (args: { prompt: string; shot: StudioProductionShot; config: ReturnType<typeof effectiveProjectConfig> }) => Promise<string>;
}): Promise<StudioPreviewGenerationResult> {
    const project = findProject(input.projectId);
    const episode = findEpisode(input.projectId, input.episodeId);
    const production = episode?.production;
    const document = production?.storyboard;
    if (!project || !episode || !production || !document) return { ok: false, error: "当前正式分镜不存在", records: [], succeeded: 0, failed: 0 };
    const plan = planStoryboardPreviewGeneration({
        document,
        snapshots: production.storyboardVersions ?? [],
        scope: input.scope,
        kind: input.kind,
        shotIds: input.shotIds,
    });
    if (!plan.ok) return { ok: false, error: plan.error, plan, records: [], succeeded: 0, failed: 0 };

    const globalConfig = useConfigStore.getState().config;
    const config = effectiveProjectConfig(project, "image", globalConfig);
    const model = config.model || config.imageModel;
    if (!model && !input.generateImage) {
        return { ok: false, error: "当前项目没有配置图片模型，无法生成预览图", plan, records: [], succeeded: 0, failed: 0 };
    }
    const effective = {
        ...config,
        ...(project.settings.imageRatio && project.settings.imageRatio !== "自动" ? { size: project.settings.imageRatio } : {}),
        ...(project.settings.imageQuality && project.settings.imageQuality !== "自动" ? { quality: project.settings.imageQuality } : {}),
        model,
    };
    const params = paramsSnapshot(effective, project);
    const records: StudioStoryboardPreviewRecord[] = [];
    let succeeded = 0;
    let failed = 0;

    for (const planned of plan.shots) {
        const shot = document.shots.find((item) => item.shotId === planned.shotId);
        if (!shot) continue;
        const prompt = previewPrompt(shot);
        let status: StudioStoryboardPreviewStatus = "failed";
        let storageKey: string | undefined;
        let error: string | undefined;
        try {
            let dataUrl = "";
            if (input.generateImage) {
                dataUrl = await input.generateImage({ prompt, shot, config: effective });
            } else {
                const items = await requestGeneration(effective, prompt);
                dataUrl = items[0]?.dataUrl ?? "";
            }
            if (!dataUrl) throw new Error("图片模型没有返回图片");
            const blob = await (await fetch(dataUrl)).blob();
            const file = await uploadMediaFile(blob, "drama-preview");
            storageKey = file.storageKey;
            status = "succeeded";
        } catch (caught) {
            error = caught instanceof Error ? caught.message : "预览生成失败";
        }
        const record = createStoryboardPreviewRecord({
            plan,
            projectId: input.projectId,
            episodeId: input.episodeId,
            shotId: planned.shotId,
            shotGroupId: planned.shotGroupId,
            prompt,
            status,
            storageKey,
            error,
            model: model || "未记录",
            paramsSnapshot: params,
        });
        const persisted = await persistStoryboardPreviewRecord({
            projectId: input.projectId,
            episodeId: input.episodeId,
            record,
            store: input.store,
        });
        if (persisted.projects) useStudioStore.setState({ projects: persisted.projects });
        let effectiveRecord = persisted.record ?? record;
        if (!persisted.ok) {
            effectiveRecord = {
                ...record,
                status: "failed",
                error: persisted.error ?? "预览记录保存失败",
                updatedAt: nowIso(),
            };
        }
        records.push(effectiveRecord);
        if (effectiveRecord.status === "succeeded") succeeded += 1;
        else failed += 1;
        if (!persisted.ok) error = persisted.error;
    }
    return {
        ok: succeeded > 0,
        error: failed && !succeeded ? "全部预览生成失败" : failed ? `${failed} 个预览生成失败` : undefined,
        plan,
        records,
        succeeded,
        failed,
    };
}
