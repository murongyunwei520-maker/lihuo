import { nanoid } from "nanoid";

import { builtinProviderName, builtinProviderOf, isDoubaoBuiltinModel } from "@/constants/doubao-builtin";
import { buildGenerationConfig } from "@/lib/canvas/canvas-generation-helpers";
import { normalizeAudioFormatValue, normalizeAudioSpeedValue } from "@/lib/audio-generation";
import { dramaModelParams, projectModelOption, projectModelSelection } from "@/lib/studio/model-profile";
import { stage5AudioAdapterSupportsProjectAccount, runStage5VideoPreflight, stage5HandoffForEpisode, stage5ScopeEpisodes, stage5VideoEffectiveParamValues, stage5VideoParamFields, stage5VideoPreviewPlan, stage5VideoRequestOptions, STAGE5_FORMAL_GENERATION_ENABLED, type Stage5Scope } from "@/lib/studio/stage5-workbench";
import { buildStage5VideoProductionPlan, stage5ProductionHandoffBlockers, type Stage5VideoProductionPlan } from "@/lib/studio/stage5-production";
import { checkStage5VideoCaps } from "@/lib/studio/stage5-video-caps";
import { mapRemoteJobToOutcome, queryFailedOutcome, remoteCheckBlocker, remoteCheckPatch, remoteResultImportDecision } from "@/lib/studio/task-remote";
import { assertStage5RemoteJobIdentity, isStage5ResultInvalidError, stage5VideoExpectation, stage5VideoExpectationFromTask, stage5VideoMetadataMismatch, Stage5ResultInvalidError } from "@/lib/studio/stage5-video-identity";
import { requestAudioGeneration, storeGeneratedAudio } from "@/services/api/audio";
import { DOUBAO_BRIDGE_URL, getJob, listAccounts, fetchVideoCaps, type DoubaoJob, type DoubaoVideoCapsSnapshot } from "@/services/api/doubao-bridge";
import { requestEdit, requestGeneration } from "@/services/api/image";
import { createVideoGenerationTask, storeGeneratedVideo, waitForVideoGenerationTask, type VideoGenerationTask } from "@/services/api/video";
import { getMediaBlob, resolveMediaUrl, uploadMediaFile } from "@/services/file-storage";
import { resolveImageUrl } from "@/services/image-storage";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { findEpisode, findProject, findShot, useStudioStore } from "@/stores/use-studio-store";
import { persistStudioTasksNow, useStudioTasks, type StudioTaskOutcome } from "@/stores/use-studio-tasks";
import type { StudioEpisode, StudioProject, StudioShot, StudioTask, StudioTaskInput, StudioTaskRemote, StudioTaskReservationRelease, StudioTaskStatus, StudioCharacterForm } from "@/types/studio";
import type { StudioStoryboardHandoff } from "@/types/studio-production";
import type { ReferenceImage } from "@/types/image";

import { aiContinuityReview, aiEpisodePlan, aiFillShot, aiOutline, aiScript, aiSplitEpisode } from "./ai";
import { assetRatioOf, assetVersionSnapshot, buildAssetPrompt, buildShotImagePrompt, buildShotVideoPrompt, referenceKeysForShot, resolveVoice } from "./prompt";
import { planAssetBatch } from "./asset-batch";
import { ownerReferenceKey, productionGateReason } from "./flow";
import { buildStoryboardHandoffGate, storyboardHandoffShotBlockers } from "./stage4f-handoff";
import { isLegacyStudioEpisode } from "./legacy-content";
import { createAsset, defaultShot, nowIso } from "./factory";
import { classifyStage5SubmitError } from "./stage5-submit-error";
import { claimStage5ResumeLease, getStage5Reservation, indexedDbStage5ReservationPort, releaseStage5ResumeLease, releaseStage5UnknownReservation, renewStage5ResumeLease, stage5ReservationKey, stage5ReservationTtlForStatus, type Stage5ReservationStatus, type Stage5TaskReservationPort } from "./stage5-task-reservation";
import { probeStage5VideoInBrowser, validateStage5VideoFile, type Stage5VideoProbe } from "./stage5-video-file";

// 短剧工坊的真实业务动作层：页面只调这些函数，任务中心重试也复用同一套动作。
// 所有生成都经过 useStudioTasks 排队；所有结果都写回 useStudioStore。

export type StudioActionResult = {
    ok: boolean;
    error?: string;
    blocked?: boolean;
    taskId?: string;
    /** R1 / R4：区分“已有任务占位”与普通本地失败，批量统计时不能算作新创建。 */
    blockedReason?: "existing_task";
};

/** 资产出图的“已提交”回执：任务已进队列，promise 等待最终结果。 */
export type AssetImageStart =
    | { ok: true; taskId: string; promise: Promise<StudioTaskOutcome> }
    | { ok: false; error: string };

export type StudioAssetBatchResult = {
    ok: boolean;
    error?: string;
    /** 本次真正创建任务并进入并发队列的资产。 */
    started: Array<{ assetId: string; name: string; taskId: string }>;
    /** 未提交的资产与原因（未选形式、缺本体参考图、已归档、资产不存在、模型未配置等）。 */
    blocked: Array<{ assetId: string; name: string; reason: string }>;
    /** 每个已提交资产的最终结果，按 assetId 对应，不按提交顺序假设。 */
    results: Array<{ assetId: string; name: string; taskId: string; ok: boolean; error?: string }>;
};

function fail(error: unknown, fallback = "执行失败") {
    return { ok: false, error: error instanceof Error ? error.message : fallback };
}

/**
 * 远端创建请求是否可能已被接受但没有拿到 ID。
 * 只有“能证明未创建”的错误才不是 unknown；未识别错误一律按 unknown 处理（fail-safe）。
 */
function isUncertainRemoteSubmit(error: unknown) {
    return classifyStage5SubmitError(error).verdict === "unknown";
}

/**
 * 远端结果必须真正落盘才能写镜头版本：storageKey 必填，bytes 必须是有限正数。
 * 缺失 / NaN / Infinity / 0 / 负数全部 fail-closed；容器与解码校验由 validateVideoResult 继续执行。
 */
function requireStoredVideo(file: { storageKey?: string; bytes?: number; mimeType?: string }, stage: string) {
    const storageKey = (file?.storageKey ?? "").trim();
    if (!storageKey) throw new Error(`${stage}：视频已返回但未能写入本地存储（下载失败或文件不可读），不会写入镜头正式版`);
    if (typeof file.bytes !== "number" || !Number.isFinite(file.bytes) || file.bytes <= 0) {
        throw new Error(`${stage}：视频字节数无效（${String(file.bytes)}），不会写入镜头正式版或候选版`);
    }
    return { storageKey, bytes: file.bytes, mimeType: file.mimeType };
}

/** R3：回读真实文件，校验 MIME / 容器 / 解码元数据；失败保留远端任务信息，不写任何版本。 */
async function validateVideoResult(
    file: { storageKey?: string; bytes?: number; mimeType?: string },
    stage: string,
    runtime: Pick<Stage5VideoRuntime, "readVideoBlob" | "probeVideoMetadata">,
    remoteTaskId?: string,
    expected?: ReturnType<typeof stage5VideoExpectation>,
) {
    const basics = requireStoredVideo(file, stage);
    const result = await validateStage5VideoFile(basics, {
        readBlob: runtime.readVideoBlob,
        probe: runtime.probeVideoMetadata,
    });
    if (!result.ok) {
        const remote = remoteTaskId ? `；远端任务 ${remoteTaskId} 的记录已保留，请到任务中心核对` : "";
        throw new Error(`${stage}：${result.reason}${remote}；不会写入正式版或候选版，也不会自动重新生成`);
    }
    const mismatch = expected ? stage5VideoMetadataMismatch(result, expected) : "";
    if (mismatch) {
        const remote = remoteTaskId ? `；远端任务 ${remoteTaskId} 的记录已保留` : "";
        throw new Stage5ResultInvalidError(`${stage}：结果与请求不一致：${mismatch}${remote}；不会写入正式版或候选版，也不会自动重新生成`);
    }
    return result;
}

/** 占位状态与任务结局对齐；失败只更新记录，不触发任何重试。 */
async function settleVideoReservation(
    reservation: Pick<Stage5TaskReservationPort, "update" | "release"> | undefined,
    key: string,
    taskIds: string[],
    status: Stage5ReservationStatus,
    now = Date.now(),
    options?: { releaseReservedWithoutRemote?: boolean },
) {
    if (!reservation || !key) return;
    try {
        if (status === "cancelled") {
            // Stage 5.3.3 P0：cancelled 默认只能释放“仍是 held 且没有远端 taskId”的原占位。
            // 一旦进入 submitted / unknown，即使本地取消、停止轮询或发起远端 cancel，也不得删除；
            // 远端 ID 存在时本地取消不代表远端已终止。
            // 唯一例外是 failed_before_remote：分类器已证明请求没有创建任务，此时占位虽被提前
            // 标成 submitted 但 remoteTaskId 仍为空，可以按“未进入远端”安全释放（保留 5.3.1 回归）。
            const statuses: Stage5ReservationStatus[] = options?.releaseReservedWithoutRemote
                ? ["held", "submitted"]
                : ["held"];
            for (const taskId of taskIds) {
                if (await reservation.release(key, taskId, { statuses, remoteTaskId: null })) return;
            }
            return;
        }
        const ttl = stage5ReservationTtlForStatus(status);
        for (const taskId of taskIds) {
            if (await reservation.update(key, { status, expiresAt: now + ttl }, taskId)) return;
        }
    } catch {
        // 占位清理失败不影响任务结论。submitted / unknown 不能靠 TTL 自动释放，
        // 必须保留原 taskId 关联，等待核对或人工释放；这里绝不降级为“可重复提交”。
    }
}

/** 核对 / 续查命中已有任务时，用原任务参数找到同一个占位并更新。 */
function reservationRefForTask(task: Pick<StudioTask, "projectId" | "shotId" | "params">) {
    const signature = String(task.params?.idempotencyKey ?? task.params?.reservationSignature ?? "");
    const projectId = task.projectId ?? "";
    const shotId = task.shotId ?? "";
    if (!signature || !projectId || !shotId) return undefined;
    return { key: stage5ReservationKey(projectId, shotId, signature), signature, projectId, shotId };
}

async function settleVideoReservationForTask(task: Pick<StudioTask, "projectId" | "shotId" | "params">, taskId: string, status: Stage5ReservationStatus) {
    const ref = reservationRefForTask(task);
    if (!ref) return;
    await settleVideoReservation(indexedDbStage5ReservationPort, ref.key, [taskId], status);
}

/**
 * 续查期间只由原 taskId 续租，并同时持有跨标签页续查租约。
 * 租约用于避免多个标签页无意义重复轮询；TTL / heartbeat 不参与“远端是否存在”的判断。
 */
function startResumeHeartbeat(
    ref: { key: string },
    taskId: string,
    ownerId: string,
) {
    const beat = () => {
        const now = Date.now();
        // submitted / unknown 不再依赖 TTL 接管；心跳只记录“原 taskId 仍在续查”，不缩短其他终态的保留期。
        void indexedDbStage5ReservationPort.update(ref.key, { lastHeartbeatAt: now }, taskId).catch(() => false);
        void renewStage5ResumeLease(ref.key, taskId, ownerId).catch(() => false);
    };
    beat();
    const timer = setInterval(beat, 10 * 1000);
    (timer as unknown as { unref?: () => void }).unref?.();
    return () => {
        clearInterval(timer);
        void releaseStage5ResumeLease(ref.key, taskId, ownerId).catch(() => false);
    };
}

function latestShot(projectId: string, episodeId: string, shotId: string) {
    return findShot(projectId, episodeId, shotId);
}

async function resolveStudioMediaUrl(key: string) {
    return (await resolveImageUrl(key, "")) || (await resolveMediaUrl(key, ""));
}

export async function toReferenceImages(keys: string[]): Promise<ReferenceImage[]> {
    const images = await Promise.all(
        keys.map(async (key, index) => {
            const url = await resolveStudioMediaUrl(key).catch(() => "");
            if (!url || (!url.startsWith("data:") && !/^https?:/i.test(url) && !url.startsWith("blob:"))) return null;
            return { id: `ref-${index}`, name: `ref-${index}.png`, type: "image/png", dataUrl: url } satisfies ReferenceImage;
        }),
    );
    return images.filter((image): image is ReferenceImage => Boolean(image));
}

function imageConfig(project: StudioProject, shot?: StudioShot) {
    const base = buildGenerationConfig(useConfigStore.getState().config, undefined, "image");
    const model = (shot?.imageModel || project.settings.imageModel || base.model || "").trim();
    const ratio = (shot?.imageRatio || project.settings.imageRatio || "自动").trim();
    const quality = (project.settings.imageQuality || "自动").trim();
    return {
        ...base,
        model,
        ...(model ? { imageModel: model } : {}),
        ...(ratio !== "自动" ? { size: ratio } : {}),
        ...(quality !== "自动" ? { quality } : {}),
    };
}

function videoConfig(project: StudioProject, plan: { model: string; ratio: string; quality: string; seconds: number }, accountId?: string, requestOptions?: { videoGenerateAudio?: string; videoWatermark?: string }) {
    const base = buildGenerationConfig(useConfigStore.getState().config, undefined, "video");
    return {
        ...base,
        model: plan.model,
        videoModel: plan.model,
        videoSeconds: String(plan.seconds),
        ...(plan.ratio !== "自动" ? { size: plan.ratio } : {}),
        ...(plan.quality !== "自动" ? { vquality: plan.quality } : isDoubaoBuiltinModel(plan.model) ? { vquality: "自动" } : {}),
        ...(accountId ? { doubaoAccountId: accountId } : {}),
        ...(requestOptions?.videoGenerateAudio !== undefined ? { videoGenerateAudio: requestOptions.videoGenerateAudio } : {}),
        ...(requestOptions?.videoWatermark !== undefined ? { videoWatermark: requestOptions.videoWatermark } : {}),
    };
}

function audioConfig(project: StudioProject, shot: StudioShot, voice: string) {
    const base = buildGenerationConfig(useConfigStore.getState().config, undefined, "audio");
    // 声音请求以项目 profile 的选择为准，不让旧的 shot.audioModel 覆盖第五步展示的模型。
    const model = (projectModelOption(project, "audio", base) || shot.audioModel || project.settings.audioModel || base.audioModel || base.model || "").trim();
    const selection = projectModelSelection(project, "audio");
    const params = selection ? dramaModelParams(project.modelProfiles, "audio", selection) : {};
    return {
        ...base,
        model,
        audioModel: model,
        audioVoice: voice,
        audioFormat: normalizeAudioFormatValue(String(params.audioFormat ?? "mp3")),
        audioSpeed: normalizeAudioSpeedValue(String(params.audioSpeed ?? "1")),
        audioInstructions: String(params.audioInstructions ?? ""),
    };
}

type Runner = (ctx: {
    taskId: string;
    signal: AbortSignal;
    setProgress: (progress: number) => void;
    log: (message: string) => void;
    update: (patch: Partial<StudioTask>) => void;
    beginRemoteSubmit: () => Promise<void>;
    markRemoteUnknown: (message: string) => void;
}) => Promise<{ outputKey?: string; note?: string } | void>;

export type Stage5VideoUserOptions = {
    confirmed?: boolean;
    idempotencyKey?: string;
    productionSignature?: string;
    scope?: string;
    /** 批量正式生产时同账号并发，不再排队；单镜仍沿用画布里的执行方式设置。 */
    executionMode?: "serial" | "parallel";
};

/** 只有测试需要替换的外部边界；生产入口固定绑定真实实现。 */
export type Stage5VideoRuntime = {
    formalGenerationEnabled: boolean;
    fetchVideoCaps: typeof fetchVideoCaps;
    listAccounts: typeof listAccounts;
    checkVideoCaps: typeof checkStage5VideoCaps;
    createTask: typeof createVideoGenerationTask;
    waitTask: typeof waitForVideoGenerationTask;
    /** 生产固定 getJob：结果导入前核对 Bridge job 与本次请求的身份。测试可不注入。 */
    getRemoteJob?: typeof getJob;
    storeVideo: typeof storeGeneratedVideo;
    resolveReferences: typeof toReferenceImages;
    /** R1：跨标签页原子占位；生产固定 IndexedDB，测试可换内存实现。 */
    reservation: Stage5TaskReservationPort;
    /** R3：回读真实落盘文件；生产固定 getMediaBlob。 */
    readVideoBlob: (storageKey: string) => Promise<Blob | null | undefined>;
    /** R3：浏览器解码元数据探测；生产固定 DOM video，测试可替换环境边界。 */
    probeVideoMetadata: (blob: Blob) => Promise<Stage5VideoProbe>;
};

function stage5VideoRuntime(overrides?: Partial<Stage5VideoRuntime>): Stage5VideoRuntime {
    return {
        formalGenerationEnabled: STAGE5_FORMAL_GENERATION_ENABLED,
        fetchVideoCaps,
        listAccounts,
        checkVideoCaps: checkStage5VideoCaps,
        createTask: createVideoGenerationTask,
        waitTask: waitForVideoGenerationTask,
        getRemoteJob: getJob,
        storeVideo: storeGeneratedVideo,
        resolveReferences: toReferenceImages,
        reservation: indexedDbStage5ReservationPort,
        readVideoBlob: getMediaBlob,
        probeVideoMetadata: probeStage5VideoInBrowser,
        ...overrides,
    };
}

export type Stage5VideoBatchRuntime = Stage5VideoRuntime & {
    runPreflight: typeof runStage5VideoPreflight;
};

function stage5VideoBatchRuntime(overrides?: Partial<Stage5VideoBatchRuntime>): Stage5VideoBatchRuntime {
    return {
        ...stage5VideoRuntime(overrides),
        runPreflight: runStage5VideoPreflight,
        ...overrides,
    };
}

const STAGE5_TEST_INJECTION_KEYS = [
    "runtime",
    "capsSnapshot",
    "runShotVideo",
    "formalGenerationEnabled",
    "fetchVideoCaps",
    "createTask",
    "checkVideoCaps",
];

/** 正式入口只接受业务参数；测试注入参数必须在运行时直接拒绝，不能靠类型或注释。 */
function rejectStage5TestInjection(value: unknown, entry: string) {
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const key = STAGE5_TEST_INJECTION_KEYS.find((item) => item in record);
    if (key) throw new Error(`${entry} 正式入口不接受测试注入参数「${key}」`);
}

function ensureTaskStarted(input: StudioTaskInput, runner: Runner) {
    return useStudioTasks.getState().start(input, runner);
}

/**
 * 资产参考图：创建本地任务后就返回任务 ID，不等着出图。
 * 单张生成与批量生成共用这一层，批量才能把所有任务一次性提交进队列并发执行。
 */
export async function startAssetImageTask(projectId: string, assetId: string, options?: { model?: string; executionMode?: "serial" | "parallel" }): Promise<AssetImageStart> {
    const project = findProject(projectId);
    const asset = project?.assets.find((item) => item.id === assetId);
    if (!project || !asset) return { ok: false, error: "资产不存在" };
    const config = imageConfig(project);
    if (options?.model) {
        config.model = options.model;
        config.imageModel = options.model;
    }
    if (!config.model) return { ok: false, error: "还没有配置图片模型：先在左侧模型设置里选择" };
    // 新流程必须先选生成形式；旧项目（已豁免新门禁）沿用原有立绘行为，不被卡住。
    const legacyFlow = Boolean(project.flowConfirmations?.legacyBypassAt) || Boolean(project.legacySequenceId);
    const form = asset.generationForm ?? (legacyFlow ? "portrait" : undefined);
    if (asset.kind === "character" && !form) return { ok: false, error: "先选择人物生成形式（人物立绘 / 基础角色版 / 脸身分离角色版）" };
    const prompt = buildAssetPrompt(project, asset);
    // 资产出图严格按用户为该资产选择的比例；提示词构图与请求参数用同一个值。选「自动」时不传尺寸。
    const assetRatio = assetRatioOf(project, asset);
    config.size = assetRatio === "自动" ? "" : assetRatio;
    // 造型 / 状态资产必须继承人物本体参考图，否则换装会换脸。
    const ownerKey = ownerReferenceKey(project, asset);
    const references = ownerKey ? await toReferenceImages([ownerKey]) : [];
    const params: Record<string, string> = { kind: asset.kind };
    if (asset.kind === "character") params.form = form ?? "portrait";
    if (asset.layer) params.layer = asset.layer;
    if (references.length) params.references = String(references.length);
    params.ratio = assetRatio;
    if (config.quality) params.quality = String(config.quality);
    const { id, promise } = ensureTaskStarted(
        { kind: "image", label: `资产 · ${asset.name}`, projectId, assetId, model: config.model, prompt, params },
        async (ctx) => {
            ctx.setProgress(20);
            const requestOptions = { signal: ctx.signal, ...(options?.executionMode ? { executionMode: options.executionMode } : {}) };
            const items = references.length ? await requestEdit(config, prompt, references, requestOptions) : await requestGeneration(config, prompt, requestOptions);
            const dataUrl = items[0]?.dataUrl;
            if (!dataUrl) throw new Error("模型没有返回图片");
            ctx.update({ note: "已生成，正在写入素材库" });
            const file = await uploadMediaFile(await (await fetch(dataUrl)).blob(), "studio-asset");
            const version = useStudioStore.getState().addAssetVersion(projectId, assetId, {
                storageKey: file.storageKey,
                model: config.model,
                prompt,
                params,
                source: "studio",
                generationId: ctx.taskId,
            });
            const latestAsset = findProject(projectId)?.assets.find((item) => item.id === assetId);
            if (version && !latestAsset?.officialRef) useStudioStore.getState().chooseAssetVersion(projectId, assetId, version);
            ctx.setProgress(100);
            return { outputKey: file.storageKey };
        },
    );
    return { ok: true, taskId: id, promise };
}

/** 单张资产参考图：第一次生成自动设为正式，之后只进候选版，由用户手动「设为正式」。 */
export async function runAssetImage(projectId: string, assetId: string, options?: { model?: string; executionMode?: "serial" | "parallel" }): Promise<StudioActionResult> {
    const started = await startAssetImageTask(projectId, assetId, options);
    if (!started.ok) return { ok: false, error: started.error };
    const outcome = await started.promise;
    return { ok: outcome.status === "succeeded", error: outcome.error, taskId: started.taskId };
}

/**
 * 资产批量出图：先把所有选中资产的任务一次性提交，再并发等结果。
 * 每个任务的产物由它自己的 assetId 写回对应资产（版本、正式图、受影响镜头），不会串位置。
 */
export async function runAssetImageBatch(
    projectId: string,
    assetIds: string[],
    options?: { forms?: Record<string, StudioCharacterForm>; executionMode?: "serial" | "parallel"; start?: typeof startAssetImageTask },
): Promise<StudioAssetBatchResult> {
    const empty: StudioAssetBatchResult = { ok: false, started: [], blocked: [], results: [] };
    const project = findProject(projectId);
    if (!project) return { ...empty, error: "项目不存在" };
    // 先把批量选定的生成形式写回资产：提示词、比例、参数都读同一份资产数据。
    if (options?.forms) {
        for (const [assetId, form] of Object.entries(options.forms)) {
            const target = findProject(projectId)?.assets.find((item) => item.id === assetId);
            if (target?.kind === "character") useStudioStore.getState().updateAsset(projectId, assetId, { generationForm: form });
        }
    }
    const live = findProject(projectId) ?? project;
    const plan = planAssetBatch(live, assetIds, options);
    const start = options?.start ?? startAssetImageTask;
    const started: StudioAssetBatchResult["started"] = [];
    const blocked: StudioAssetBatchResult["blocked"] = [...plan.blocked];
    const pending: Array<{ assetId: string; name: string; taskId: string; promise: Promise<StudioTaskOutcome> }> = [];
    // 批量默认同账号并发（每个任务独立标签页），不再一 submit 就排到同账号队列后面。
    const executionMode = options?.executionMode ?? "parallel";
    for (const item of plan.items) {
        const result = await start(projectId, item.assetId, { executionMode });
        if (!result.ok) {
            blocked.push({ assetId: item.assetId, name: item.name, reason: result.error });
            continue;
        }
        started.push({ assetId: item.assetId, name: item.name, taskId: result.taskId });
        pending.push({ assetId: item.assetId, name: item.name, taskId: result.taskId, promise: result.promise });
    }
    const results = await Promise.all(
        pending.map(async (entry) => {
            const outcome = await entry.promise;
            return { assetId: entry.assetId, name: entry.name, taskId: entry.taskId, ok: outcome.status === "succeeded", error: outcome.error };
        }),
    );
    const failed = results.filter((item) => !item.ok);
    if (!started.length) return { ...empty, blocked, error: blocked[0]?.reason ?? "没有可生成的资产" };
    return { ok: failed.length === 0, error: failed[0]?.error, started, blocked, results };
}

/** 镜头首帧：首次生成自动落正式版；已有正式版或镜头已确认时，新结果只进候选。 */
export async function runShotImage(projectId: string, episodeId: string, shotId: string): Promise<StudioActionResult> {
    const project = findProject(projectId);
    const episode = findEpisode(projectId, episodeId);
    const shot = episode?.shots.find((item) => item.id === shotId);
    if (!project || !episode || !shot) return { ok: false, error: "镜头不存在" };
    const assetGate = productionGateReason(project);
    if (assetGate) return { ok: false, error: assetGate, blocked: true };
    const config = imageConfig(project, shot);
    if (!config.model) return { ok: false, error: "还没有配置图片模型：先在项目设置里选择" };
    const prompt = buildShotImagePrompt(project, episode, shot);
    const references = await toReferenceImages(referenceKeysForShot(project, shot, episode));
    const params: Record<string, string> = { references: String(references.length) };
    if (config.size) params.ratio = String(config.size);
    if (config.quality) params.quality = String(config.quality);
    const makeOfficial = !shot.imageRef && !shot.approved;
    const { id, promise } = ensureTaskStarted(
        { kind: "image", label: `镜 ${shot.no} · 首帧`, projectId, episodeId, shotId, model: config.model, prompt, params },
        async (ctx) => {
            useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "image", "running");
            ctx.setProgress(20);
            const items = references.length ? await requestEdit(config, prompt, references, { signal: ctx.signal }) : await requestGeneration(config, prompt, { signal: ctx.signal });
            const dataUrl = items[0]?.dataUrl;
            if (!dataUrl) throw new Error("模型没有返回图片");
            const file = await uploadMediaFile(await (await fetch(dataUrl)).blob(), "studio-shot");
            useStudioStore.getState().recordShotVersion(
                projectId,
                episodeId,
                shotId,
                "image",
                {
                    storageKey: file.storageKey,
                    model: config.model,
                    prompt,
                    params,
                    source: "studio",
                    generationId: ctx.taskId,
                    assetVersionIds: assetVersionSnapshot(project, shot, episode),
                },
                { makeOfficial, status: "succeeded" },
            );
            ctx.setProgress(100);
            return { outputKey: file.storageKey, note: makeOfficial ? "已设为正式首帧" : "已有正式首帧，新图作为候选版" };
        },
    );
    const outcome = await promise;
    const latest = latestShot(projectId, episodeId, shotId);
    if (outcome.status === "succeeded") {
        return { ok: true, taskId: id };
    }
    if (outcome.status === "canceled" || outcome.status === "cancelled" || outcome.status === "cancelling") {
        useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "image", latest?.imageRef ? "succeeded" : "idle");
        return { ok: false, error: outcome.status === "cancelling" ? "取消请求已发出，远端尚未确认停止" : "已停止等待", taskId: id };
    }
    useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "image", latest?.imageRef ? "succeeded" : "failed", outcome.error);
    return { ok: false, error: outcome.error, taskId: id };
}

/** 第五步所有视频入口（单镜 / 批量 / 任务中心）共用的门禁，不允许 UI 绕过。legacy 也只读，绝不能新建任务。 */
export function videoHandoffGate(project: StudioProject, episode: StudioEpisode, shot: StudioShot) {
    const gate = buildStoryboardHandoffGate({ project, episode });
    if (gate.status !== "ready") {
        const label = gate.status === "legacy_readonly" ? "旧项目只读" : gate.status === "stale" ? "正式交接已过期" : "第四步交接门禁未通过";
        return { gate, blockers: [`${label}：${gate.reasons.slice(0, 2).join("；") || "未确认交接"}`] };
    }
    return { gate, blockers: storyboardHandoffShotBlockers(gate.handoff, shot.id, shot) };
}

/** 续查只复用创建时保存的身份；只有和当前 ready handoff 完全一致才允许写正式版，其余一律只写候选。 */
export function resolveVideoResumeIdentity(project: StudioProject, episode: StudioEpisode, shot: StudioShot):
    | { ok: false; error: string; blocked: true }
    | { ok: true; mode: "current_handoff" | "legacy_readonly"; activeHandoffId?: string; sourceHandoffId?: string; sourceStoryboardVersion?: number } {
    const remote = shot.videoRemote;
    if (!remote?.taskId || !remote.provider || !remote.model) {
        return { ok: false, error: "没有完整的远程任务身份，不能续查", blocked: true };
    }
    const gate = buildStoryboardHandoffGate({ project, episode });
    const active = gate.handoff;
    const boundToCurrent = gate.status === "ready"
        && Boolean(active)
        && remote.handoffId === active?.handoffId
        && Number(remote.storyboardVersion) === active?.storyboardVersion;
    if (boundToCurrent) {
        return { ok: true, mode: "current_handoff", activeHandoffId: active?.handoffId, sourceHandoffId: remote.handoffId, sourceStoryboardVersion: remote.storyboardVersion };
    }
    return {
        ok: true,
        mode: "legacy_readonly",
        sourceHandoffId: remote.handoffId,
        sourceStoryboardVersion: remote.storyboardVersion,
    };
}

/** 所有第五步任务必须写入同一组交接身份；缺少任一字段都不能创建任务。 */
export function handoffTaskBinding(handoff: StudioStoryboardHandoff, shotId: string) {
    return {
        handoffId: handoff.handoffId,
        storyboardVersion: String(handoff.storyboardVersion),
        storyboardSnapshotId: handoff.storyboardSnapshotId,
        promptVersion: handoff.generation?.shots?.[shotId]?.promptVersion ?? "",
    };
}

/** 视频：先校验模型能力与账号，再提交；远端凭据尽早落进镜头，刷新后可续查。 */
/**
 * Stage 5.2：同一镜头、同一 handoff / 参数签名只允许存在一个未结束任务。
 * unknown / interrupted / cancelling 也算占用，必须人工核对后才能重试。
 */
export function stage5VideoDuplicateTask(
    tasks: Array<Pick<StudioTask, "id" | "projectId" | "kind" | "shotId" | "status" | "params">>,
    input: { projectId: string; shotId: string; idempotencyKey: string },
) {
    if (!input.idempotencyKey) return undefined;
    return tasks.find((task) => task.projectId === input.projectId
        && task.kind === "video"
        && task.shotId === input.shotId
        && task.params?.idempotencyKey === input.idempotencyKey
        && ["pending", "submitting", "queued", "running", "unknown", "result_invalid", "interrupted", "cancelling"].includes(task.status));
}

/** 同一 handoff / 参数 / 镜头已经成功提交过：再次提交会重复扣费，必须走显式“重新生成”。 */
export function stage5VideoSettledTask(
    tasks: Array<Pick<StudioTask, "id" | "projectId" | "kind" | "shotId" | "status" | "params">>,
    input: { projectId: string; shotId: string; idempotencyKey: string },
) {
    if (!input.idempotencyKey) return undefined;
    return tasks.find((task) => task.projectId === input.projectId
        && task.kind === "video"
        && task.shotId === input.shotId
        && task.params?.idempotencyKey === input.idempotencyKey
        && task.status === "succeeded");
}

/** 同一任务的远端结果只能导入一次；重复核对不得再追加候选版本。 */
export function stage5VideoImportedVersion(shot: Pick<StudioShot, "videoVersions">, taskId: string) {
    return (shot.videoVersions ?? []).find((version) => version.generationId === taskId);
}

/** 结果落正式版前重新核对当前 handoff 与提交时是否仍是同一项目 / 分镜版本。 */
export function stage5VideoResultStillCurrent(input: {
    liveHandoffId?: string;
    liveStoryboardVersion?: number;
    sourceHandoffId: string;
    sourceStoryboardVersion: number;
}) {
    return Boolean(input.liveHandoffId)
        && input.liveHandoffId === input.sourceHandoffId
        && input.liveStoryboardVersion === input.sourceStoryboardVersion;
}

export async function runShotVideo(projectId: string, episodeId: string, shotId: string, options?: Stage5VideoUserOptions): Promise<StudioActionResult> {
    rejectStage5TestInjection(options, "runShotVideo");
    return runShotVideoInternal(projectId, episodeId, shotId, options, stage5VideoRuntime());
}

/**
 * 批量提交用的内部开关：`deferResult` 时提交完立刻返回 taskId，
 * 由 settle 在后台继续等远端结果、结算占位并回写镜头状态。
 * 正式入口（runShotVideo）不传这个参数，行为不变。
 */
export type Stage5ShotControl = { deferResult?: boolean };

export type Stage5ShotActionResult = StudioActionResult & { settle?: Promise<StudioActionResult> };

export async function runShotVideoInternal(projectId: string, episodeId: string, shotId: string, options: Stage5VideoUserOptions | undefined, runtime: Stage5VideoRuntime, control?: Stage5ShotControl): Promise<Stage5ShotActionResult> {
    const project = findProject(projectId);
    const episode = findEpisode(projectId, episodeId);
    const shot = episode?.shots.find((item) => item.id === shotId);
    if (!project || !episode || !shot) return { ok: false, error: "镜头不存在" };
    const assetGate = productionGateReason(project);
    if (assetGate) return { ok: false, error: assetGate, blocked: true };
    const handoffCheck = videoHandoffGate(project, episode, shot);
    if (handoffCheck.blockers.length) {
        return { ok: false, error: handoffCheck.blockers.join(" / "), blocked: true };
    }
    const activeHandoff = handoffCheck.gate.status === "ready" ? handoffCheck.gate.handoff : undefined;
    const approvedShot = activeHandoff?.shots.find((item) => item.shotId === shot.id);
    const approvedGeneration = activeHandoff?.generation?.shots?.[shot.id];
    if (!activeHandoff || !approvedShot || !approvedGeneration) {
        return { ok: false, error: "交接缺少当前镜头的生成快照，不能创建新任务", blocked: true };
    }
    // 与正式生产计划同一套交接结构校验：镜头组、场景变体、人物 / 服装 / 道具绑定、连续性版本
    // 任一缺失都不能提交；任务中心“重新生成”也必须经过这道门禁。
    const handoffBlockers = stage5ProductionHandoffBlockers(project, activeHandoff, episode, shot.id);
    if (handoffBlockers.length) {
        return { ok: false, error: `正式交接不完整：${handoffBlockers.join(" / ")}`, blocked: true };
    }
    if (options?.confirmed !== true) {
        return { ok: false, error: "正式视频任务需要用户确认后才能提交：请先在第五步确认模型、账号、镜头和参数。", blocked: true };
    }
    // 第五步只使用交接冻结的提示词、时长与首尾帧；当前可编辑 StudioShot 仅提供模型/画幅等请求参数。
    const frozenShot: StudioShot = {
        ...shot,
        seconds: approvedShot.duration,
        videoSeconds: String(approvedShot.duration),
        videoPrompt: approvedGeneration.prompt,
        imageRef: approvedGeneration.firstFrameRef,
        videoLastFrameRef: approvedGeneration.lastFrameRef || undefined,
    };
    const option = projectModelOption(project, "video", useConfigStore.getState().config);
    const fields = stage5VideoParamFields(option);
    const values = stage5VideoEffectiveParamValues({ project, option, fields, shot, handoff: activeHandoff });
    // 与第五步预检 / 页面预览使用同一个计划函数，避免界面显示一套参数而实际请求另一套。
    const plan = stage5VideoPreviewPlan({
        project,
        episode,
        shot: frozenShot,
        model: option,
        values,
        fields,
        handoff: activeHandoff,
    });
    if (plan.blocked) return { ok: false, error: plan.blocked, blocked: true };
    if (!runtime.formalGenerationEnabled) {
        return { ok: false, error: "Stage 5.1 正式生成开关保持关闭：不会创建新的视频任务。", blocked: true };
    }
    const idempotencyKey = options?.idempotencyKey || "";
    const duplicate = stage5VideoDuplicateTask(useStudioTasks.getState().tasks, { projectId, shotId, idempotencyKey });
    if (duplicate) {
        return { ok: false, error: "当前镜头已有相同 handoff / 参数的视频任务在排队或待核对；不会重复提交。", blocked: true, taskId: duplicate.id };
    }
    // 同一签名已经成功过：再提交就是第二次付费请求；只有任务中心“重新生成”（新幂等键）才算用户明确重做。
    const settled = stage5VideoSettledTask(useStudioTasks.getState().tasks, { projectId, shotId, idempotencyKey });
    if (settled) {
        return {
            ok: false,
            error: "当前镜头在相同 handoff / 参数下已经提交成功：不会重复提交，如需再次生成请在任务中心显式重新生成。",
            blocked: true,
            taskId: settled.id,
        };
    }

    // 账号继承：第五步只允许项目绑定账号；镜头级覆盖必须与项目一致，否则拦下，不静默换号。
    const projectAccountId = project.settings.videoAccountId || "";
    const shotAccountId = shot.videoAccountId || "";
    if (shotAccountId && shotAccountId !== projectAccountId) {
        return { ok: false, error: "镜头存在独立的账号覆盖，与项目绑定账号不一致；请先清理镜头级覆盖", blocked: true };
    }
    const accountId = projectAccountId;
    let accountName = "号池自动";
    if (isDoubaoBuiltinModel(plan.model) && !accountId) {
        return { ok: false, error: "项目还没有绑定豆包 / Dola 视频账号：本次不会继承全局账号或自动换号", blocked: true };
    }
    if (isDoubaoBuiltinModel(plan.model) && accountId) {
        const provider = builtinProviderOf(plan.model) ?? "doubao";
        const accounts = await runtime.listAccounts(provider).catch(() => []);
        const account = accounts.find((item) => item.id === accountId);
        if (!account) return { ok: false, error: "所选豆包账号已不存在：请重新选择账号，本次不会自动切换", blocked: true };
        if (!account.provider) {
            return { ok: false, error: `所选账号「${account.name}」缺少站点归属，无法确认属于${builtinProviderName(provider)}账号池；本次不会自动切换`, blocked: true };
        }
        if (account.provider !== provider) {
            return { ok: false, error: `所选账号不属于 ${builtinProviderName(provider)} 账号池：本次不会自动切换`, blocked: true };
        }
        if (account.state.loggedIn !== true) {
            return { ok: false, error: `所选账号「${account.name}」未登录或登录状态未知：请先登录，本次不会自动切换`, blocked: true };
        }
        const quotaBlocks = [...(account.state.quotaBlocks ?? []), ...(account.state.quotaBlock ? [account.state.quotaBlock] : [])];
        const videoQuota = quotaBlocks.find((item) => /video|视频/i.test(item.capability ?? ""));
        if (videoQuota) {
            return { ok: false, error: `所选账号「${account.name}」额度受限：${videoQuota.message}`, blocked: true };
        }
        accountName = account.name;
    }
    // 单镜头 / 任务中心重新生成每次都重新读取网页端实时能力；不接受外部快照复用。
    if (isDoubaoBuiltinModel(plan.model)) {
        let snapshot: DoubaoVideoCapsSnapshot | undefined;
        let capsError = "";
        try {
            snapshot = await runtime.fetchVideoCaps(accountId, true);
        } catch (error) {
            capsError = error instanceof Error ? error.message : "能力刷新失败";
        }
        const capsCheck = runtime.checkVideoCaps({
            snapshot,
            requireLive: true,
            targets: [{ model: plan.model, ratio: plan.ratio, seconds: plan.seconds, quality: plan.quality }],
        });
        if (!capsCheck.ok) {
            return { ok: false, error: `提交前能力刷新未通过：${capsCheck.message}${capsError ? `（${capsError}）` : ""}`, blocked: true };
        }
    }
    const requestOptions = stage5VideoRequestOptions(fields, values);
    const config = videoConfig(project, plan, accountId, requestOptions);
    const references = await runtime.resolveReferences(plan.references);
    if (!references.length) return { ok: false, error: "首帧读取失败，请重新选择正式首帧", blocked: true };
    // R1：在本地校验全部通过、真正创建本地任务之前，先抢跨标签页占位。
    // 两个标签页同时通过内存检查时，只有 IndexedDB 事务胜利的一方可以继续。
    const reservationSignature = idempotencyKey || [
        activeHandoff.handoffId,
        String(activeHandoff.storyboardVersion),
        plan.model,
        String(plan.seconds),
        plan.ratio,
        plan.quality,
    ].join("::");
    // Bridge job 的 requestId：有幂等键用幂等键，没有则用同一份占位签名，保证任务与结果可相互验证。
    const requestIdentity = idempotencyKey || reservationSignature;
    const reservationKey = stage5ReservationKey(projectId, shotId, reservationSignature);
    const reservationOwner = `stage5-${nanoid()}`;
    const placeholderTaskId = `reserving-${reservationOwner}`;
    let reservationHeld = false;
    try {
        const acquired = await runtime.reservation.acquire({
            projectId,
            shotId,
            signature: reservationSignature,
            taskId: placeholderTaskId,
            ownerId: reservationOwner,
        });
        if (!acquired.ok) {
            return {
                ok: false,
                blocked: true,
                blockedReason: "existing_task",
                taskId: acquired.holder.taskId,
                error: "当前镜头已有相同 handoff / 参数的任务占位（可能来自另一个标签页）：不会重复提交；请先到任务中心核对已有任务。",
            };
        }
        reservationHeld = true;
    } catch (error) {
        return {
            ok: false,
            blocked: true,
            error: `无法建立跨标签页任务占位，按安全策略阻断提交：${error instanceof Error ? error.message : "IndexedDB 不可用"}`,
        };
    }
    const handoffParams = handoffTaskBinding(activeHandoff, shot.id);
    const makeOfficial = !shot.videoRef && !shot.approved;
    let remoteCreatedId: string | undefined;
    // 批量提交的“已发出远端请求”信号：只用于决定何时提交下一镜，不代表任务完成。
    let markRemoteReady: () => void = () => undefined;
    const remoteReady = new Promise<void>((resolve) => {
        markRemoteReady = resolve;
    });
    let started: ReturnType<typeof ensureTaskStarted>;
    try {
        started = ensureTaskStarted(
            {
                kind: "video",
                label: `镜 ${shot.no} · 视频`,
                projectId,
                episodeId,
                shotId,
                model: plan.model,
                accountId,
                accountName,
                prompt: plan.prompt,
                params: {
                    ...plan.params,
                    ...(accountId ? { accountId } : {}),
                    ...handoffParams,
                    ...(idempotencyKey ? { idempotencyKey } : {}),
                    ...(options?.productionSignature ? { productionSignature: options.productionSignature } : {}),
                    ...(options?.scope ? { productionScope: options.scope } : {}),
                    // 没有显式幂等键时也把占位签名落盘，核对 / 续查才能找回同一个占位。
                    ...(!idempotencyKey ? { reservationSignature } : {}),
                },
            },
            async (ctx) => {
                // 占位必须先换成真实任务 ID，再允许进入远端提交；换不到就说明占位已失效，直接失败。
                const claimed = await runtime.reservation.update(
                    reservationKey,
                    { taskId: ctx.taskId, status: "submitted", ownerId: reservationOwner, lastHeartbeatAt: Date.now() },
                    placeholderTaskId,
                );
                if (!claimed) {
                    throw new Error("任务占位已失效（可能已过期并被其他标签页接管）：未提交远端任务，请重新预检后提交");
                }
                useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "video", "running");
                ctx.setProgress(15);
                await ctx.beginRemoteSubmit();
                let created;
                try {
                    created = await runtime.createTask(config, plan.prompt, references, { signal: ctx.signal, idempotencyKey: requestIdentity, ...(options?.executionMode ? { executionMode: options.executionMode } : {}) });
                } catch (error) {
                    const submitVerdict = classifyStage5SubmitError(error).verdict;
                    if (isUncertainRemoteSubmit(error) || submitVerdict === "aborted") {
                        // 已进入远端提交：即使是用户取消，也无法证明远端没有创建任务；保持 unknown，等待核对。
                        ctx.markRemoteUnknown(submitVerdict === "aborted"
                            ? "用户在远端提交阶段取消：请求可能已到达远端；保持 unknown，请先核对远端，不会自动重试。"
                            : "远端提交请求超时或连接中断：无法确认是否已创建任务；保持 unknown，请先核对远端。");
                    }
                    throw error;
                }
                const remote: StudioShot["videoRemote"] = {
                    taskId: created.id,
                    provider: created.provider,
                    model: created.model,
                    prompt: plan.prompt,
                    params: { ...plan.params, ...(accountId ? { accountId } : {}), ...handoffParams },
                    createdAt: nowIso(),
                    handoffId: activeHandoff.handoffId,
                    storyboardVersion: activeHandoff.storyboardVersion,
                };
                remoteCreatedId = created.id;
                ctx.update({ remote: { provider: created.provider, taskId: created.id, model: created.model }, note: "已提交远程任务，等待结果" });
                // 批量提交要知道“这一镜的远端请求已经发出”，才继续提交下一镜；不等生成结果。
                markRemoteReady();
                // 远端 ID 已返回：先回写占位关联，再把「submitted + remote」落盘，刷新后才能核对原任务。
                await runtime.reservation.update(
                    reservationKey,
                    { remoteTaskId: created.id, status: "submitted", lastHeartbeatAt: Date.now() },
                    ctx.taskId,
                ).catch(() => false);
                try {
                    await persistStudioTasksNow();
                } catch (error) {
                    ctx.markRemoteUnknown(`远端任务 ${created.id} 已创建，但本地任务记录未能落盘：刷新前不要关闭页面，请先核对远端。${error instanceof Error ? error.message : ""}`);
                    throw error;
                }
                useStudioStore.getState().setVideoRemote(projectId, episodeId, shotId, remote);
                ctx.setProgress(30);
                const expected = stage5VideoExpectation({ ratio: plan.ratio, seconds: plan.seconds, requestId: requestIdentity, prompt: plan.prompt, accountId, model: plan.model });
                const result = await runtime.waitTask(config, created, { signal: ctx.signal });
                // 结果必须属于本次请求：Bridge job 的 requestId / 账号 / 提示词 / 请求参数逐项核对。
                if (created.provider === "doubao" && runtime.getRemoteJob) {
                    const job = await runtime.getRemoteJob(created.id);
                    if (!job) throw new Stage5ResultInvalidError(`无法读取远端任务 ${created.id} 的最终身份；不会写入正式版或候选版`);
                    assertStage5RemoteJobIdentity(job, expected, created.id);
                }
                ctx.setProgress(80);
                const liveProject = findProject(projectId);
                const liveEpisode = findEpisode(projectId, episodeId);
                const liveShot = liveEpisode?.shots.find((item) => item.id === shotId);
                const liveGate = liveProject && liveEpisode && liveShot ? videoHandoffGate(liveProject, liveEpisode, liveShot) : undefined;
                const stillCurrentHandoff = stage5VideoResultStillCurrent({
                    liveHandoffId: liveGate?.gate.status === "ready" ? liveGate.gate.handoff?.handoffId : undefined,
                    liveStoryboardVersion: liveGate?.gate.status === "ready" ? liveGate.gate.handoff?.storyboardVersion : undefined,
                    sourceHandoffId: activeHandoff.handoffId,
                    sourceStoryboardVersion: activeHandoff.storyboardVersion,
                });
                const official = makeOfficial && stillCurrentHandoff;
                if (!stillCurrentHandoff) ctx.update({ note: "生成期间 handoff 已变化；结果只保留为候选，不写入新版本" });
                const file = await runtime.storeVideo(result);
                const validated = await validateVideoResult(file, "视频生成结果", runtime, created.id, expected);
                useStudioStore.getState().recordShotVersion(
                    projectId,
                    episodeId,
                    shotId,
                    "video",
                    {
                        storageKey: validated.storageKey,
                        model: plan.model,
                        accountId,
                        accountName,
                        prompt: plan.prompt,
                        params: plan.params,
                        source: "studio",
                        generationId: ctx.taskId,
                        handoffId: activeHandoff.handoffId,
                        storyboardVersion: activeHandoff.storyboardVersion,
                        assetVersionIds: assetVersionSnapshot(project, shot, episode),
                    },
                    { makeOfficial: official, status: "succeeded" },
                );
                useStudioStore.getState().setVideoRemote(projectId, episodeId, shotId, undefined);
                ctx.setProgress(100);
                return { outputKey: validated.storageKey, note: official ? "已设为正式视频" : stillCurrentHandoff ? "已有正式视频，新视频作为候选版" : "交接已变化，结果仅保留为候选版" };
            },
        );
    } catch (error) {
        // acquire 成功但 start 同步抛错：此时还没有进入 runner，必须立即释放 held 占位；
        // 否则只能等 TTL，期间会错误阻断用户重新提交。
        if (reservationHeld) {
            await runtime.reservation.release(reservationKey, placeholderTaskId).catch(() => false);
        }
        return {
            ok: false,
            error: `无法创建本地视频任务，已释放占位：${error instanceof Error ? error.message : "任务创建失败"}`,
        };
    }
    const { id, promise } = started;
    // 视频排队 + 生成可能超过默认 TTL；等待期间续租。心跳只延长原 taskId 的租约，
    // 绝不会把 submitted 变成“可被新 taskId 接管”；心跳停止也不代表任务失败。
    const heartbeatTimer = reservationHeld
        ? setInterval(() => {
              void runtime.reservation
                  .update(reservationKey, { lastHeartbeatAt: Date.now() }, id)
                  .catch(() => undefined);
          }, 5 * 60 * 1000)
        : undefined;
    const settle = async (): Promise<StudioActionResult> => {
        let outcome: Awaited<typeof promise>;
        try {
            outcome = await promise;
        } finally {
            if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
        }
        if (reservationHeld) {
            const status: Stage5ReservationStatus = outcome.status === "succeeded"
                ? "succeeded"
                : outcome.status === "failed_before_remote"
                    ? "cancelled"
                    : outcome.status === "unknown" || outcome.status === "cancelling" || outcome.status === "result_invalid"
                        ? "unknown"
                        : outcome.status === "canceled" || outcome.status === "cancelled"
                            // 已经拿到远端 taskId 后取消：远端可能仍在运行，不能释放占位。
                            ? (remoteCreatedId ? "unknown" : "cancelled")
                            : "failed";
            await settleVideoReservation(runtime.reservation, reservationKey, [id, placeholderTaskId], status, Date.now(), {
                releaseReservedWithoutRemote: outcome.status === "failed_before_remote",
            });
        }
        const latest = latestShot(projectId, episodeId, shotId);
        if (outcome.status === "succeeded") {
            return { ok: true, taskId: id };
        }
        if (outcome.status === "canceled" || outcome.status === "cancelled" || outcome.status === "cancelling") {
            useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "video", latest?.videoRef ? "succeeded" : "idle", "已停止等待，远程任务可能仍在运行，可续查");
            return { ok: false, error: outcome.status === "cancelling" ? "取消请求已发出，远端尚未确认停止" : "已停止等待，可稍后到任务中心续查", taskId: id };
        }
        if (outcome.status === "failed_before_remote") {
            useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "video", latest?.videoRef ? "succeeded" : "idle", `本地提交前失败，未创建远端任务：${outcome.error ?? "未知原因"}`);
            return { ok: false, error: outcome.error, taskId: id, blocked: true };
        }
        if (outcome.status === "result_invalid") {
            useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "video", latest?.videoRef ? "succeeded" : "stale", `结果无效：${outcome.error ?? "与请求不一致"}；未写入正式分镜`);
            return { ok: false, error: outcome.error, taskId: id };
        }
        if (outcome.status === "unknown") {
            useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "video", latest?.videoRef ? "succeeded" : "stale", `远端结果未知：${outcome.error ?? "需要核对远端"}`);
            return { ok: false, error: outcome.error, taskId: id };
        }
        useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "video", latest?.videoRef ? "succeeded" : "failed", outcome.error);
        return { ok: false, error: outcome.error, taskId: id };
    };
    if (control?.deferResult) {
        // 批量提交：等到这一镜“远端请求已发出”就返回，让后续镜头立刻提交。
        // 如果远端还没创建就失败，直接把失败返回，不再把任务算进本批并发。
        const settled = settle();
        const early = await Promise.race([remoteReady.then(() => "remote" as const), settled]);
        if (early !== "remote") {
            void settled.catch(() => undefined);
            return { ...early, taskId: id };
        }
        // 调用方会统一 await 所有 settle；这里挂一个兜底，避免早期返回时产生未处理的 rejection。
        void settled.catch(() => undefined);
        return { ok: true, taskId: id, settle: settled };
    }
    return settle();
}

/** 第五步正式生产入口：预检 -> 计划 -> 用户确认签名 -> 逐镜创建本地任务。 */
export type Stage5VideoBatchInput = {
    projectId: string;
    currentEpisodeId: string;
    config: AiConfig;
    scope: Stage5Scope;
    selectedEpisodeIds?: string[];
    selectedShotIds?: string[];
    currentShotId?: string;
    unsavedReason?: string;
    confirmed: boolean;
    confirmationSignature: string;
    plan: Stage5VideoProductionPlan;
};

export type Stage5VideoBatchCounts = {
    /** 本次真正新建并拿到本地任务 ID 的镜头数（不含复用 / 跳过）。 */
    created: number;
    /** 同签名已经成功、直接跳过、没有再次提交的镜头数。 */
    skippedSucceeded: number;
    /** 已有相同签名任务占位（可能在另一个标签页提交中），本次未提交的镜头数。 */
    existing: number;
    /** 本次失败、未完成提交的镜头数。 */
    failed: number;
};

export type Stage5VideoBatchResult = {
    ok: boolean;
    error?: string;
    blocked?: boolean;
    /** 本次涉及的本地任务 ID（新建 + 跳过的已成功任务），保留旧字段兼容。 */
    taskIds?: string[];
    /** 只包含本次新建的任务 ID；不能让已有任务 ID 冒充新创建。 */
    createdTaskIds?: string[];
    /** 复用的已有任务 ID（已成功跳过 / 已有占位），单独统计。 */
    reusedTaskIds?: string[];
    skipped?: Array<{ shotId: string; taskId: string }>;
    existing?: Array<{ shotId: string; taskId?: string }>;
    failedShotIds?: string[];
    counts?: Stage5VideoBatchCounts;
    plan?: Stage5VideoProductionPlan;
};

export async function runStage5VideoBatch(input: Stage5VideoBatchInput): Promise<Stage5VideoBatchResult> {
    rejectStage5TestInjection(input, "runStage5VideoBatch");
    return runStage5VideoBatchInternal(input, stage5VideoBatchRuntime());
}

export async function runStage5VideoBatchInternal(input: Stage5VideoBatchInput, runtime: Stage5VideoBatchRuntime): Promise<Stage5VideoBatchResult> {
    if (!input.confirmed) return { ok: false, blocked: true, error: "用户取消确认：未创建任何远端视频任务。" };
    if (!runtime.formalGenerationEnabled) return { ok: false, blocked: true, error: "正式视频生产开关保持关闭：不能从页面提交真实视频任务。" };
    if (!input.plan.ready) return { ok: false, blocked: true, error: `生产计划未通过：${input.plan.blockers.join(" / ")}` };
    if (input.confirmationSignature !== input.plan.signature) {
        return { ok: false, blocked: true, error: "确认后模型、账号、参数或 handoff 已变化：请重新预检并确认。" };
    }
    const project = findProject(input.projectId);
    const episode = findEpisode(input.projectId, input.currentEpisodeId);
    if (!project || !episode) return { ok: false, error: "项目或分集不存在", blocked: true };
    const assetGate = productionGateReason(project);
    if (assetGate) return { ok: false, error: assetGate, blocked: true };
    const option = projectModelOption(project, "video", input.config);
    const builtinProvider = isDoubaoBuiltinModel(option) ? builtinProviderOf(option) : null;
    const accounts = builtinProvider ? await runtime.listAccounts(builtinProvider).catch(() => []) : [];
    const preflight = await runtime.runPreflight({
        project,
        currentEpisode: episode,
        config: input.config,
        scope: input.scope,
        selectedEpisodeIds: input.selectedEpisodeIds,
        selectedShotIds: input.selectedShotIds,
        currentShotId: input.currentShotId,
        accounts,
        unsavedReason: input.unsavedReason,
        resolveMedia: (key) => resolveStudioMediaUrl(key),
    });
    const plan = buildStage5VideoProductionPlan({
        project,
        currentEpisode: episode,
        config: input.config,
        scope: input.scope,
        selectedEpisodeIds: input.selectedEpisodeIds,
        selectedShotIds: input.selectedShotIds,
        currentShotId: input.currentShotId,
        preflight,
        accounts,
        handoffs: Object.fromEntries(stage5ScopeEpisodes({
            project,
            currentEpisode: episode,
            scope: input.scope,
            selectedEpisodeIds: input.selectedEpisodeIds,
        }).flatMap((item) => {
            const itemGate = stage5HandoffForEpisode(project, item, input.unsavedReason);
            return itemGate.status === "ready" && itemGate.handoff ? [[item.id, itemGate.handoff]] : [];
        })),
        unsavedReason: input.unsavedReason,
    });
    if (!plan.ready) return { ok: false, blocked: true, error: `提交前复核未通过：${plan.blockers.join(" / ")}`, plan };
    if (plan.signature !== input.plan.signature) {
        return { ok: false, blocked: true, error: "确认后 handoff、模型或参数发生变化：请重新确认。", plan };
    }
    // 批量开始前先刷新一次，确认整批计划可用；逐镜提交前仍会独立刷新，不复用这里的快照。
    if (plan.provider === "builtin") {
        let initialSnapshot: DoubaoVideoCapsSnapshot | undefined;
        let capsError = "";
        try {
            initialSnapshot = await runtime.fetchVideoCaps(plan.accountId, true);
        } catch (error) {
            capsError = error instanceof Error ? error.message : "能力刷新失败";
        }
        const capsCheck = runtime.checkVideoCaps({
            snapshot: initialSnapshot,
            requireLive: true,
            targets: plan.targets.map((target) => ({ model: target.model, ratio: target.ratio, seconds: target.seconds, quality: target.quality })),
        });
        if (!capsCheck.ok) {
            return {
                ok: false,
                blocked: true,
                error: `提交前能力刷新未通过：${capsCheck.message}${capsError ? `（${capsError}）` : ""}`,
                plan,
            };
        }
    }
    const taskIds: string[] = [];
    const createdTaskIds: string[] = [];
    const reusedTaskIds: string[] = [];
    const skipped: Array<{ shotId: string; taskId: string }> = [];
    const existing: Array<{ shotId: string; taskId?: string }> = [];
    const failedShotIds: string[] = [];
    // 提交阶段逐镜串行（能力刷新 / 占位 / 去重都要按顺序判定，失败立即停），
    // 但只要任务进了队列就不再等它出结果：整批镜头会同时跑，而不是一镜一镜排队。
    const pending: Array<{ shotId: string; shotNumber: string; settle: Promise<StudioActionResult> }> = [];
    const drainPending = async () => {
        const settled = await Promise.all(pending.map(async (entry) => ({ ...entry, result: await entry.settle })));
        return settled;
    };
    for (const target of plan.targets) {
        // 同一签名已经成功的镜头不再提交：批量失败后重试只补未完成的镜头，已完成的镜头不重复扣费。
        const settled = stage5VideoSettledTask(useStudioTasks.getState().tasks, { projectId: project.id, shotId: target.shotId, idempotencyKey: target.signature });
        if (settled) {
            taskIds.push(settled.id);
            reusedTaskIds.push(settled.id);
            skipped.push({ shotId: target.shotId, taskId: settled.id });
            continue;
        }
        const result = await runShotVideoInternal(project.id, target.episodeId, target.shotId, {
            confirmed: true,
            idempotencyKey: target.signature,
            productionSignature: plan.signature,
            scope: plan.scopeLabel,
            // 批量：所有镜头一次性提交、同账号并发执行，不再一镜一镜排队。
            executionMode: "parallel",
        }, runtime, { deferResult: true });
        if (result.taskId) taskIds.push(result.taskId);
        if (result.taskId && result.ok) createdTaskIds.push(result.taskId);
        if (result.settle) pending.push({ shotId: target.shotId, shotNumber: target.shotNumber, settle: result.settle });
        if (result.blockedReason === "existing_task") {
            // 已有占位不是失败：不提交、不重试，继续处理后续镜头，最后统一提示用户核对。
            if (result.taskId) reusedTaskIds.push(result.taskId);
            existing.push({ shotId: target.shotId, ...(result.taskId ? { taskId: result.taskId } : {}) });
            continue;
        }
        if (!result.ok) {
            failedShotIds.push(target.shotId);
            // 已提交的镜头继续在后台跑完；这里只停止继续提交，并把已提交结果一并结算。
            void drainPending().catch(() => undefined);
            return {
                ok: false,
                blocked: result.blocked,
                error: `镜 ${target.shotNumber}：${result.error}`,
                taskIds,
                createdTaskIds,
                reusedTaskIds,
                failedShotIds,
                counts: {
                    created: createdTaskIds.length,
                    skippedSucceeded: skipped.length,
                    existing: existing.length,
                    failed: failedShotIds.length,
                },
                plan,
                ...(skipped.length ? { skipped } : {}),
                ...(existing.length ? { existing } : {}),
            };
        }
    }
    // 全部提交完成后并发等待所有镜头出结果，不再按镜头顺序逐个等待。
    const settled = await drainPending();
    const failedResults = settled.filter((entry) => !entry.result.ok);
    if (failedResults.length) {
        for (const entry of failedResults) failedShotIds.push(entry.shotId);
        const first = failedResults[0];
        return {
            ok: false,
            error: `镜 ${first.shotNumber}：${first.result.error ?? "生成失败"}${failedResults.length > 1 ? `（共 ${failedResults.length} 镜失败）` : ""}`,
            taskIds,
            createdTaskIds,
            reusedTaskIds,
            failedShotIds,
            counts: {
                created: createdTaskIds.length,
                skippedSucceeded: skipped.length,
                existing: existing.length,
                failed: failedShotIds.length,
            },
            plan,
            ...(skipped.length ? { skipped } : {}),
            ...(existing.length ? { existing } : {}),
        };
    }
    const counts: Stage5VideoBatchCounts = {
        created: createdTaskIds.length,
        skippedSucceeded: skipped.length,
        existing: existing.length,
        failed: failedShotIds.length,
    };
    if (!createdTaskIds.length && existing.length) {
        return {
            ok: false,
            blocked: true,
            error: `本次没有创建新任务：${existing.length} 个镜头已有相同 handoff / 参数的任务占位，请先到任务中心核对已有任务。`,
            taskIds,
            createdTaskIds,
            reusedTaskIds,
            existing,
            failedShotIds,
            counts,
            plan,
            ...(skipped.length ? { skipped } : {}),
        };
    }
    return {
        ok: true,
        taskIds,
        createdTaskIds,
        reusedTaskIds,
        counts,
        plan,
        ...(skipped.length ? { skipped } : {}),
        ...(existing.length ? { existing } : {}),
    };
}

/** 续查已提交的远端视频任务：不重新提交；旧任务只写候选，不写当前 handoff。 */
export async function resumeShotVideo(projectId: string, episodeId: string, shotId: string): Promise<StudioActionResult> {
    const project = findProject(projectId);
    const episode = findEpisode(projectId, episodeId);
    const shot = episode?.shots.find((item) => item.id === shotId);
    if (!project || !episode || !shot?.videoRemote) return { ok: false, error: "没有可续查的远程视频任务" };
    const identity = resolveVideoResumeIdentity(project, episode, shot);
    if (!identity.ok) return identity;
    const remote = shot.videoRemote;
    const originTask = useStudioTasks.getState().tasks.find((item) => item.remote?.taskId === remote.taskId && item.id !== undefined);
    const expected = stage5VideoExpectation({
        ratio: remote.params?.ratio,
        seconds: remote.params?.seconds,
        requestId: originTask?.params?.idempotencyKey ?? originTask?.params?.reservationSignature,
        prompt: remote.prompt,
        accountId: remote.params?.accountId,
        model: remote.model,
    });
    const reservationRef = originTask ? reservationRefForTask(originTask) : undefined;
    const resumeOwnerId = `resume-${nanoid()}`;
    let stopResumeHeartbeat: (() => void) | undefined;
    if (reservationRef && originTask) {
        const claim = await claimStage5ResumeLease(reservationRef.key, originTask.id, resumeOwnerId).catch(() => "missing" as const);
        if (claim === "busy") {
            return { ok: false, blocked: true, error: "另一个标签页正在续查同一个远端任务；本页未重复轮询。" };
        }
        if (claim === "acquired") {
            stopResumeHeartbeat = startResumeHeartbeat(reservationRef, originTask.id, resumeOwnerId);
        }
    }
    const quality = remote.params?.quality ?? project.settings.videoQuality;
    const config = videoConfig(project, { model: remote.model, ratio: remote.params?.ratio ?? "自动", quality, seconds: Number(remote.params?.seconds ?? shot.seconds) }, remote.params?.accountId);
    const makeOfficial = identity.mode === "current_handoff" && !shot.videoRef;
    const resumeTrace = {
        resumeMode: identity.mode,
        sourceHandoffId: identity.sourceHandoffId ?? "",
        sourceStoryboardVersion: identity.sourceStoryboardVersion == null ? "" : String(identity.sourceStoryboardVersion),
        activeHandoffId: identity.activeHandoffId ?? "",
    };
    const { id, promise } = ensureTaskStarted(
        {
            kind: "video",
            label: `续查 · 镜 ${shot.no}`,
            projectId,
            episodeId,
            shotId,
            model: remote.model,
            accountId: remote.params?.accountId,
            prompt: remote.prompt,
            params: { ...remote.params, ...resumeTrace },
        },
        async (ctx) => {
            useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "video", "running");
            const result = await waitForVideoGenerationTask(config, { id: remote.taskId, provider: remote.provider, model: remote.model } as VideoGenerationTask, { signal: ctx.signal });
            // 续查也必须核对原 Bridge job：不能因为 taskId 能查到就接收页面里的任意视频。
            const job = await getJob(remote.taskId);
            if (!job) throw new Stage5ResultInvalidError(`无法读取续查任务 ${remote.taskId} 的最终身份；不会写入正式版或候选版`);
            assertStage5RemoteJobIdentity(job, expected, remote.taskId);
            const file = await storeGeneratedVideo(result);
            const validated = await validateVideoResult(file, "续查结果", stage5VideoRuntime(), remote.taskId, expected);
            useStudioStore.getState().recordShotVersion(
                projectId,
                episodeId,
                shotId,
                "video",
                {
                    storageKey: validated.storageKey,
                    model: remote.model,
                    accountId: remote.params?.accountId,
                    prompt: remote.prompt,
                    params: { ...remote.params, ...resumeTrace },
                    source: "studio",
                    generationId: ctx.taskId,
                    handoffId: remote.handoffId,
                    storyboardVersion: remote.storyboardVersion,
                    assetVersionIds: assetVersionSnapshot(project, shot, episode),
                },
                { makeOfficial, status: "succeeded" },
            );
            useStudioStore.getState().setVideoRemote(projectId, episodeId, shotId, undefined);
            return { outputKey: validated.storageKey, note: makeOfficial ? "续查完成，已写入当前正式版" : "续查完成；旧任务结果只保留为候选，不写入当前 handoff" };
        },
    );
    let outcome: Awaited<typeof promise>;
    try {
        outcome = await promise;
    } finally {
        stopResumeHeartbeat?.();
    }
    const latest = latestShot(projectId, episodeId, shotId);
    if (outcome.status === "succeeded") {
        if (originTask) await settleVideoReservationForTask(originTask, originTask.id, "succeeded");
        return { ok: true, taskId: id };
    }
    if (outcome.status === "result_invalid") {
        // 远端可能确实产出了文件，但身份 / 画幅 / 时长不符：保留原占位，等待人工核对或显式重新生成。
        useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "video", latest?.videoRef ? "succeeded" : "stale", `续查结果无效：${outcome.error ?? "与请求不一致"}；未写入正式分镜`);
        return { ok: false, error: outcome.error, taskId: id };
    }
    if (outcome.status === "canceled" || outcome.status === "cancelled" || outcome.status === "cancelling") {
        // 续查已拿到远端 taskId：停止等待不等于远端失败，占位继续保持 submitted / unknown。
        useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "video", latest?.videoRef ? "succeeded" : "idle", "已停止续查，远程任务可能仍在运行");
        return { ok: false, error: outcome.status === "cancelling" ? "取消请求已发出，远端尚未确认停止" : "已停止续查", taskId: id };
    }
    if (originTask && outcome.status !== "unknown") {
        await settleVideoReservationForTask(originTask, originTask.id, "failed");
    }
    useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, "video", latest?.videoRef ? "succeeded" : "failed", `续查失败：${outcome.error ?? "未知原因"}`);
    return { ok: false, error: outcome.error, taskId: id };
}

/** 核对远端：只查询原任务，不创建新任务、不生成新 ID、不消耗额度。 */
export type RemoteStudioActionResult = StudioActionResult & {
    status?: StudioTaskStatus;
    outcome?: ReturnType<typeof mapRemoteJobToOutcome>;
};

async function importCheckedRemoteVideo(task: StudioTask, job: DoubaoJob, fileIndex: number) {
    const projectId = task.projectId ?? "";
    const episodeId = task.episodeId ?? "";
    const shotId = task.shotId ?? "";
    const project = findProject(projectId);
    const episode = findEpisode(projectId, episodeId);
    const shot = episode?.shots.find((item) => item.id === shotId);
    if (!project || !episode || !shot) throw new Error("任务关联的项目 / 分集 / 镜头已不存在，无法写入核对结果");
    if (task.outputKey && shot.videoRef === task.outputKey) {
        return { outputKey: task.outputKey, note: "核对结果已经写入当前镜头，不重复导入。" };
    }
    // 同一任务已经导入过（可能后来被用户切到别的正式版）：只报告原结果，不再追加重复版本。
    const importedVersion = stage5VideoImportedVersion(shot, task.id);
    if (importedVersion) {
        return { outputKey: importedVersion.storageKey, note: "该任务结果已经导入过，不重复写入；原有视频数据保持不变。" };
    }
    const file = job.files[fileIndex];
    if (!file) throw new Error("远端视频文件不存在");
    const expected = stage5VideoExpectationFromTask(task);
    assertStage5RemoteJobIdentity(job, expected, task.remote?.taskId);
    const stored = await storeGeneratedVideo({ url: `${DOUBAO_BRIDGE_URL}/api/jobs/${job.id}/files/${fileIndex}` });
    const validated = await validateVideoResult(stored, "核对导入结果", stage5VideoRuntime(), task.remote?.taskId || task.id, expected);
    const gate = buildStoryboardHandoffGate({ project, episode });
    const sourceHandoffId = String(task.params?.handoffId ?? "");
    const sourceStoryboardVersion = Number(task.params?.storyboardVersion ?? NaN);
    const decision = remoteResultImportDecision({
        sourceHandoffId,
        sourceStoryboardVersion: Number.isFinite(sourceStoryboardVersion) ? sourceStoryboardVersion : undefined,
        liveHandoffId: gate.status === "ready" ? gate.handoff?.handoffId : undefined,
        liveStoryboardVersion: gate.status === "ready" ? gate.handoff?.storyboardVersion : undefined,
        shotHasVideo: Boolean(shot.videoRef),
    });
    useStudioStore.getState().recordShotVersion(
        projectId,
        episodeId,
        shotId,
        "video",
        {
            storageKey: validated.storageKey,
            model: task.remote?.model || task.model,
            accountId: task.accountId,
            accountName: task.accountName,
            prompt: task.prompt,
            params: task.params,
            source: "studio",
            generationId: task.id,
            handoffId: sourceHandoffId || undefined,
            storyboardVersion: Number.isFinite(sourceStoryboardVersion) ? sourceStoryboardVersion : undefined,
            assetVersionIds: assetVersionSnapshot(project, shot, episode),
        },
        { makeOfficial: decision.makeOfficial, status: "succeeded" },
    );
    if (shot.videoRemote?.taskId && shot.videoRemote.taskId === task.remote?.taskId) {
        useStudioStore.getState().setVideoRemote(projectId, episodeId, shotId, undefined);
    }
    return { outputKey: validated.storageKey, note: decision.note };
}

export async function checkRemoteStudioTask(taskId: string): Promise<RemoteStudioActionResult> {
    const task = useStudioTasks.getState().tasks.find((item) => item.id === taskId);
    if (!task) return { ok: false, error: "任务记录不存在" };
    const blocker = remoteCheckBlocker(task);
    if (blocker) return { ok: false, blocked: true, error: blocker };
    const remote = task.remote!;
    const checkedAt = nowIso();
    let outcome = queryFailedOutcome("未知错误");
    try {
        const job = await getJob(remote.taskId);
        outcome = mapRemoteJobToOutcome(job);
        const patch = remoteCheckPatch(task, outcome, checkedAt);
        let outputKey = task.outputKey;
        let note = task.note;
        if (job && outcome.kind === "succeeded") {
            try {
                const imported = await importCheckedRemoteVideo(task, job, outcome.fileIndex);
                outputKey = imported.outputKey;
                note = imported.note;
                patch.remoteCheck.message = imported.note;
            } catch (error) {
                if (isStage5ResultInvalidError(error)) {
                    const message = error.message;
                    const invalidPatch = remoteCheckPatch(task, outcome, checkedAt);
                    useStudioTasks.getState().updateTask(task.id, {
                        ...invalidPatch,
                        status: "result_invalid",
                        error: message,
                        note: message,
                        remoteCheck: { ...invalidPatch.remoteCheck, message },
                    });
                    await persistStudioTasksNow();
                    return { ok: false, error: message, taskId: task.id, status: "result_invalid", outcome };
                }
                outcome = queryFailedOutcome(`远端成功但本地导入失败：${error instanceof Error ? error.message : "未知错误"}`);
                const failedPatch = remoteCheckPatch(task, outcome, checkedAt);
                useStudioTasks.getState().updateTask(task.id, { ...failedPatch, outputKey, note: failedPatch.remoteCheck.message });
                await persistStudioTasksNow();
                return { ok: false, error: failedPatch.remoteCheck.message, taskId: task.id, status: failedPatch.status, outcome };
            }
        }
        useStudioTasks.getState().updateTask(task.id, { ...patch, outputKey, note });
        await persistStudioTasksNow();
        await settleVideoReservationForTask(
            task,
            task.id,
            outcome.kind === "succeeded" ? "succeeded" : outcome.kind === "failed" ? "failed" : "unknown",
        );
        return {
            ok: outcome.kind !== "unknown",
            error: outcome.kind === "unknown" ? outcome.message : undefined,
            taskId: task.id,
            status: patch.status,
            outcome,
        };
    } catch (error) {
        outcome = queryFailedOutcome(error instanceof Error ? error.message : "未知错误");
        const patch = remoteCheckPatch(task, outcome, checkedAt);
        useStudioTasks.getState().updateTask(task.id, { ...patch, note: patch.remoteCheck.message });
        await persistStudioTasksNow().catch(() => undefined);
        return { ok: false, error: patch.remoteCheck.message, taskId: task.id, status: patch.status, outcome };
    }
}

/** 续查任务：继续等待原远端任务，不调用创建接口，也不生成新任务 ID。 */
async function resumeRemoteStudioTaskLoop(task: StudioTask & { remote: StudioTaskRemote }): Promise<RemoteStudioActionResult> {
    const remoteTaskId = task.remote.taskId;
    if (!remoteTaskId) return { ok: false, blocked: true, error: "这条任务没有远端任务 ID；无法续查。" };
    const checkedAt = nowIso();
    useStudioTasks.getState().updateTask(task.id, {
        status: "running",
        submitState: "submitted",
        error: undefined,
        finishedAt: undefined,
        remoteCheck: { checkedAt, action: "resume", jobStatus: "running", message: "正在续查原远端任务…" },
    });
    await persistStudioTasksNow().catch(() => undefined);
    let consecutiveErrors = 0;
    for (let attempt = 0; attempt < 200; attempt += 1) {
        let outcome: ReturnType<typeof mapRemoteJobToOutcome>;
        try {
            const job = await getJob(task.remote.taskId);
            outcome = mapRemoteJobToOutcome(job);
            consecutiveErrors = 0;
            if (job && outcome.kind === "succeeded") {
                try {
                    const imported = await importCheckedRemoteVideo(task, job, outcome.fileIndex);
                    const patch = remoteCheckPatch(task, outcome, nowIso());
                    patch.remoteCheck = { ...patch.remoteCheck, action: "resume", message: imported.note };
                    useStudioTasks.getState().updateTask(task.id, { ...patch, outputKey: imported.outputKey, note: imported.note });
                    await persistStudioTasksNow();
                    await settleVideoReservationForTask(task, task.id, "succeeded");
                    return { ok: true, taskId: task.id, status: "succeeded", outcome };
                } catch (error) {
                    if (isStage5ResultInvalidError(error)) {
                        const message = error.message;
                        const invalidPatch = remoteCheckPatch(task, outcome, nowIso());
                        invalidPatch.remoteCheck = { ...invalidPatch.remoteCheck, action: "resume", message };
                        useStudioTasks.getState().updateTask(task.id, {
                            ...invalidPatch,
                            status: "result_invalid",
                            error: message,
                            note: message,
                        });
                        await persistStudioTasksNow().catch(() => undefined);
                        return { ok: false, error: message, taskId: task.id, status: "result_invalid", outcome };
                    }
                    outcome = queryFailedOutcome(`远端成功但本地导入失败：${error instanceof Error ? error.message : "未知错误"}`);
                    const patch = remoteCheckPatch(task, outcome, nowIso());
                    patch.remoteCheck = { ...patch.remoteCheck, action: "resume" };
                    useStudioTasks.getState().updateTask(task.id, { ...patch, note: patch.remoteCheck.message });
                    await persistStudioTasksNow().catch(() => undefined);
                    return { ok: false, error: patch.remoteCheck.message, taskId: task.id, status: "unknown", outcome };
                }
            }
            if (outcome.kind === "failed") {
                const patch = remoteCheckPatch(task, outcome, nowIso());
                patch.remoteCheck = { ...patch.remoteCheck, action: "resume" };
                useStudioTasks.getState().updateTask(task.id, { ...patch, note: patch.remoteCheck.message });
                await persistStudioTasksNow();
                await settleVideoReservationForTask(task, task.id, "failed");
                return { ok: false, error: outcome.message, taskId: task.id, status: "failed", outcome };
            }
            if (outcome.kind === "unknown") {
                const patch = remoteCheckPatch(task, outcome, nowIso());
                patch.remoteCheck = { ...patch.remoteCheck, action: "resume" };
                useStudioTasks.getState().updateTask(task.id, { ...patch, note: patch.remoteCheck.message });
                await persistStudioTasksNow();
                return { ok: false, error: outcome.message, taskId: task.id, status: "unknown", outcome };
            }
            useStudioTasks.getState().updateTask(task.id, {
                status: "running",
                submitState: "submitted",
                progress: Math.min(90, 20 + attempt),
                remoteCheck: { checkedAt: nowIso(), action: "resume", jobStatus: outcome.jobStatus, message: outcome.message },
            });
        } catch (error) {
            consecutiveErrors += 1;
            if (consecutiveErrors >= 3) {
                const failure = queryFailedOutcome(error instanceof Error ? error.message : "未知错误");
                const patch = remoteCheckPatch(task, failure, nowIso());
                patch.remoteCheck = { ...patch.remoteCheck, action: "resume" };
                useStudioTasks.getState().updateTask(task.id, { ...patch, note: patch.remoteCheck.message });
                await persistStudioTasksNow().catch(() => undefined);
                return { ok: false, error: patch.remoteCheck.message, taskId: task.id, status: "unknown", outcome: failure };
            }
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    const timeout = queryFailedOutcome("续查超时，远端仍未返回明确结果");
    const patch = remoteCheckPatch(task, timeout, nowIso());
    patch.remoteCheck = { ...patch.remoteCheck, action: "resume" };
    useStudioTasks.getState().updateTask(task.id, { ...patch, note: patch.remoteCheck.message });
    await persistStudioTasksNow().catch(() => undefined);
    return { ok: false, error: patch.remoteCheck.message, taskId: task.id, status: "unknown", outcome: timeout };
}

/**
 * 多标签页续查入口：先抢同一任务的续查软租约，失败方直接退出，避免两个标签页各跑 200 次轮询。
 * 租约只影响轮询，不影响占位本身；租约过期也不会让新 taskId 接管 submitted / unknown。
 */
export async function resumeRemoteStudioTask(taskId: string): Promise<RemoteStudioActionResult> {
    const task = useStudioTasks.getState().tasks.find((item) => item.id === taskId);
    if (!task) return { ok: false, error: "任务记录不存在" };
    if (task.kind !== "video") return { ok: false, blocked: true, error: "只有视频任务可以续查远端。" };
    if (!task.remote?.taskId) return { ok: false, blocked: true, error: "这条任务没有远端任务 ID；无法续查。" };
    if (task.status === "succeeded") return { ok: true, error: "任务已经成功，无需续查", taskId: task.id, status: task.status };
    const ref = reservationRefForTask(task);
    const resumeOwnerId = `resume-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let stopResumeHeartbeat: (() => void) | undefined;
    if (ref) {
        const claim = await claimStage5ResumeLease(ref.key, task.id, resumeOwnerId).catch(() => "missing" as const);
        if (claim === "busy") {
            return { ok: false, blocked: true, error: "另一个标签页正在续查同一个远端任务；本页未重复轮询。" };
        }
        if (claim === "acquired") {
            stopResumeHeartbeat = startResumeHeartbeat(ref, task.id, resumeOwnerId);
        }
    }
    try {
        // 实际查询在 resumeRemoteStudioTaskLoop 内执行，仍只查原任务：getJob(task.remote.taskId)
        return await resumeRemoteStudioTaskLoop(task as StudioTask & { remote: StudioTaskRemote });
    } finally {
        stopResumeHeartbeat?.();
    }
}

/**
 * 人工释放 unknown 占位：只在用户按原远端 taskId 核对过、确认远端不存在后调用。
 * 必须记录操作者、原 taskId、核对依据和时间；没有依据的“一键清理”不在这里。
 */
export async function releaseUnknownVideoReservation(taskId: string, evidence: string): Promise<StudioActionResult & { audit?: StudioTaskReservationRelease }> {
    const task = useStudioTasks.getState().tasks.find((item) => item.id === taskId);
    if (!task) return { ok: false, error: "任务记录不存在" };
    if (task.kind !== "video") return { ok: false, blocked: true, error: "只有视频任务有人工释放占位。" };
    if (task.status !== "unknown") return { ok: false, blocked: true, error: "只有 unknown 任务允许人工核对后释放占位。" };
    if (!task.remote?.taskId && evidence.trim().length < 16) {
        return { ok: false, blocked: true, error: "没有远端 taskId 时，必须填写至少 16 个字的核对依据（Bridge 日志 / 远端记录 / 查询结果）" };
    }
    const ref = reservationRefForTask(task);
    if (!ref) return { ok: false, blocked: true, error: "任务缺少占位签名，无法定位原占位。" };
    const existing = await getStage5Reservation(ref.key).catch(() => undefined);
    if (!existing) return { ok: false, blocked: true, error: "占位已不存在，无需释放。" };
    if (existing.taskId !== task.id) return { ok: false, blocked: true, error: "占位属于另一个本地任务，不能释放。" };
    const released = await releaseStage5UnknownReservation(indexedDbStage5ReservationPort, {
        projectId: ref.projectId,
        shotId: ref.shotId,
        signature: ref.signature,
        taskId: task.id,
        ...(task.remote?.taskId ? { remoteTaskId: task.remote.taskId } : {}),
        evidence,
        releasedBy: "local-user",
    });
    if (!released.ok) return { ok: false, blocked: true, error: released.error };
    const audit: StudioTaskReservationRelease = {
        releasedAt: new Date(released.audit.releasedAt).toISOString(),
        releasedBy: released.audit.releasedBy,
        originalTaskId: released.audit.originalTaskId,
        ...(released.audit.remoteTaskId ? { remoteTaskId: released.audit.remoteTaskId } : {}),
        evidence: released.audit.evidence,
        source: "manual",
    };
    useStudioTasks.getState().updateTask(task.id, {
        status: "failed_before_remote",
        submitState: "not_submitted",
        error: `人工核对远端不存在后释放占位：${audit.evidence}`,
        reservationRelease: audit,
        note: `占位已由 ${audit.releasedBy} 人工释放；原远端任务 ${audit.remoteTaskId ?? "未记录"}`,
    });
    await persistStudioTasksNow().catch(() => undefined);
    return { ok: true, taskId: task.id, audit };
}

/** 对白 / 旁白：必须来自当前正式交接镜头，不能直接读可编辑的旧 StudioShot。 */
export async function runShotAudio(projectId: string, episodeId: string, shotId: string, media: "audio" | "narration"): Promise<StudioActionResult> {
    const project = findProject(projectId);
    const episode = findEpisode(projectId, episodeId);
    const shot = episode?.shots.find((item) => item.id === shotId);
    if (!project || !episode || !shot) return { ok: false, error: "镜头不存在" };
    const assetGate = productionGateReason(project);
    if (assetGate) return { ok: false, error: assetGate, blocked: true };
    const handoffCheck = videoHandoffGate(project, episode, shot);
    if (handoffCheck.blockers.length) {
        return { ok: false, error: `第五步门禁未通过：${handoffCheck.blockers.join(" / ")}`, blocked: true };
    }
    const activeHandoff = handoffCheck.gate.status === "ready" ? handoffCheck.gate.handoff : undefined;
    const approved = activeHandoff?.shots.find((item) => item.shotId === shot.id);
    if (!activeHandoff || !approved) return { ok: false, error: "交接缺少当前镜头，不能生成音频", blocked: true };
    let text = "";
    let speakerName = "";
    if (media === "audio") {
        if (approved.dialogue.length !== 1) {
            return { ok: false, error: approved.dialogue.length ? "镜头包含多条对白：当前不能一键生成，请先拆分或逐条确认" : "这一镜在正式交接中没有对白", blocked: true };
        }
        const line = approved.dialogue[0];
        text = line.text.trim();
        speakerName = line.speaker.trim();
        if (!text) return { ok: false, error: "这一镜还没有台词", blocked: true };
        if (!speakerName) return { ok: false, error: "台词缺少说话人：先指定角色", blocked: true };
        const character = project.assets.find((asset) => asset.kind === "character" && (asset.id === line.characterId || asset.name === speakerName));
        if (!character) return { ok: false, error: `说话人「${speakerName}」还没有人物资产`, blocked: true };
        if (!character.voiceId) return { ok: false, error: `角色「${character.name}」还没有绑定音色：先到资产中心绑定`, blocked: true };
        speakerName = character.name;
    } else {
        text = approved.voiceOver.trim();
        if (!text) return { ok: false, error: "这一镜还没有旁白", blocked: true };
        speakerName = "";
    }
    let voice = "";
    if (media === "audio") {
        const character = project.assets.find((asset) => asset.kind === "character" && asset.name === speakerName);
        voice = character?.voiceId ?? "";
    } else {
        voice = project.settings.narratorVoice || resolveVoice(project, shot);
        if (!voice) return { ok: false, error: "还没有设置旁白音色：先到声音中心绑定旁白音色", blocked: true };
        if (media === "narration" && shot.narrationStatus === "running") return { ok: false, error: "旁白正在生成中" };
    }
    if (!voice) return { ok: false, error: media === "audio" ? "说话人还没有可用音色" : "还没有设置旁白音色", blocked: true };
    const config = audioConfig(project, shot, voice);
    if (!config.model) return { ok: false, error: "还没有配置音频模型" };
    if (!stage5AudioAdapterSupportsProjectAccount(config.model)) {
        return { ok: false, error: "当前音频 Adapter 尚未接入豆包 / Dola 项目账号隔离，已阻断正式音频请求；请使用普通 API 音频渠道", blocked: true };
    }
    if (!STAGE5_FORMAL_GENERATION_ENABLED) {
        return { ok: false, error: "Stage 5.1 正式生成开关保持关闭：不会创建新的音频任务。", blocked: true };
    }
    const handoffParams = handoffTaskBinding(activeHandoff, shot.id);
    const makeOfficial = media === "audio" ? !shot.audioRef : !shot.narrationRef;
    const { id, promise } = ensureTaskStarted(
        {
            kind: "audio",
            label: `镜 ${shot.no} · ${media === "audio" ? "对白" : "旁白"}`,
            projectId,
            episodeId,
            shotId,
            model: config.model,
            prompt: text,
            params: { media, voice, speakerName, ...handoffParams },
        },
        async (ctx) => {
            useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, media, "running");
            ctx.setProgress(20);
            const blob = await requestAudioGeneration(config, text, { signal: ctx.signal });
            const file = await storeGeneratedAudio(blob, "mp3");
            useStudioStore.getState().recordShotVersion(projectId, episodeId, shotId, media, {
                storageKey: file.storageKey,
                model: config.model,
                prompt: text,
                params: { voice, format: "mp3", speakerName, ...handoffParams },
                source: "studio",
                generationId: ctx.taskId,
            }, { makeOfficial, status: "succeeded" });
            ctx.setProgress(100);
            return { outputKey: file.storageKey, note: makeOfficial ? "已设为正式音轨" : "新音频作为候选版本" };
        },
    );
    const outcome = await promise;
    const latest = latestShot(projectId, episodeId, shotId);
    const hasRef = media === "audio" ? latest?.audioRef : latest?.narrationRef;
    if (outcome.status === "succeeded") return { ok: true, taskId: id };
    if (outcome.status === "canceled" || outcome.status === "cancelled" || outcome.status === "cancelling") {
        useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, media, hasRef ? "succeeded" : "idle");
        return { ok: false, error: outcome.status === "cancelling" ? "取消请求已发出，远端尚未确认停止" : "已取消", taskId: id };
    }
    useStudioStore.getState().setShotStatus(projectId, episodeId, shotId, media, hasRef ? "succeeded" : "failed", outcome.error);
    return { ok: false, error: outcome.error, taskId: id };
}

/** 故事大纲：覆盖前先自动快照旧版。 */
export async function runOutline(projectId: string, episodeId: string): Promise<StudioActionResult> {
    const project = findProject(projectId);
    const episode = findEpisode(projectId, episodeId);
    if (!project || !episode) return { ok: false, error: "项目或集不存在" };
    if (!episode.script.premise.trim() && !project.logline.trim()) return { ok: false, error: "先写一句故事灵感或项目一句话" };
    const { id, promise } = ensureTaskStarted({ kind: "text", label: `大纲 · ${episode.title}`, projectId, episodeId, model: project.settings.textModel, prompt: episode.script.premise || project.logline, params: { operation: "outline" } }, async (ctx) => {
        ctx.setProgress(10);
        const text = await aiOutline({ config: useConfigStore.getState().config, model: project.settings.textModel, project, episode, signal: ctx.signal, onDelta: () => ctx.setProgress(50) });
        if (!text) throw new Error("模型没有返回大纲");
        if (episode.script.outline.trim()) useStudioStore.getState().saveScriptVersion(projectId, episodeId, "outline", "AI 重新生成前的快照");
        useStudioStore.getState().updateScript(projectId, episodeId, { outline: text, source: "generated" });
        return { note: `大纲 ${text.length} 字` };
    });
    const outcome = await promise;
    return { ok: outcome.status === "succeeded", error: outcome.error, taskId: id };
}

/** 剧本正文：覆盖前自动快照旧版。 */
export async function runScript(projectId: string, episodeId: string): Promise<StudioActionResult> {
    const project = findProject(projectId);
    const episode = findEpisode(projectId, episodeId);
    if (!project || !episode) return { ok: false, error: "项目或集不存在" };
    if (!episode.script.outline.trim()) return { ok: false, error: "先生成或填写大纲，再生成剧本" };
    const { id, promise } = ensureTaskStarted({ kind: "text", label: `剧本 · ${episode.title}`, projectId, episodeId, model: project.settings.textModel, prompt: episode.script.outline, params: { operation: "script" } }, async (ctx) => {
        ctx.setProgress(10);
        const text = await aiScript({ config: useConfigStore.getState().config, model: project.settings.textModel, project, episode, signal: ctx.signal, onDelta: () => ctx.setProgress(50) });
        if (!text) throw new Error("模型没有返回剧本");
        if (episode.script.text.trim()) useStudioStore.getState().saveScriptVersion(projectId, episodeId, "text", "AI 重新生成前的快照");
        useStudioStore.getState().updateScript(projectId, episodeId, { text, source: "generated", confirmedAt: undefined });
        return { note: `剧本 ${text.length} 字` };
    });
    const outcome = await promise;
    return { ok: outcome.status === "succeeded", error: outcome.error, taskId: id };
}

/** 分集规划：更新已有集，不足则补建，不删除用户现有集。 */
export async function runEpisodePlan(projectId: string, count: number): Promise<StudioActionResult> {
    const project = findProject(projectId);
    if (!project) return { ok: false, error: "项目不存在" };
    const { id, promise } = ensureTaskStarted({ kind: "text", label: `分集规划 · ${count} 集`, projectId, model: project.settings.textModel, prompt: project.bible.synopsis || project.logline, params: { operation: "plan", count: String(count) } }, async (ctx) => {
        ctx.setProgress(10);
        const plan = await aiEpisodePlan({ config: useConfigStore.getState().config, model: project.settings.textModel, project, count, targetSeconds: project.settings.targetSeconds, signal: ctx.signal });
        if (!plan.length) throw new Error("模型没有返回有效的分集规划");
        plan.forEach((item, index) => {
            const current = findProject(projectId);
            const existing = current?.episodes.filter((episode) => !isLegacyStudioEpisode(episode))[index];
            const patch = { title: item.title, coreEvent: item.coreEvent, mainConflict: item.mainConflict, continuity: item.continuity, hook: item.hook, targetSeconds: item.targetSeconds };
            if (existing) {
                useStudioStore.getState().updateEpisode(projectId, existing.id, patch);
            } else {
                const episodeId = useStudioStore.getState().createEpisode(projectId, item.title, item.targetSeconds);
                if (episodeId) useStudioStore.getState().updateEpisode(projectId, episodeId, patch);
            }
        });
        ctx.setProgress(100);
        return { note: `已写入 ${plan.length} 集` };
    });
    const outcome = await promise;
    return { ok: outcome.status === "succeeded", error: outcome.error, taskId: id };
}

/** 拆场拆镜：替换已有镜头必须显式确认（replace=true）。缺失的人物/场景/道具会自动建成草稿资产。 */
export async function runSplitEpisode(projectId: string, episodeId: string, replace = false): Promise<StudioActionResult> {
    const project = findProject(projectId);
    const episode = findEpisode(projectId, episodeId);
    if (!project || !episode) return { ok: false, error: "项目或集不存在" };
    if (!episode.script.text.trim() && !episode.script.outline.trim()) return { ok: false, error: "先填写或生成剧本" };
    if (episode.shots.length && !replace) return { ok: false, error: "这一集已有镜头：需要确认后才会替换", blocked: true };
    const { id, promise } = ensureTaskStarted({ kind: "analysis", label: `拆场拆镜 · ${episode.title}`, projectId, episodeId, model: project.settings.textModel, prompt: episode.script.text || episode.script.outline, params: { operation: "split" } }, async (ctx) => {
        ctx.setProgress(10);
        const result = await aiSplitEpisode({ config: useConfigStore.getState().config, model: project.settings.textModel, project, episode, signal: ctx.signal, onDelta: () => ctx.setProgress(40) });
        if (!result.shots.length) throw new Error("模型没有返回可用的镜头");
        let latest = findProject(projectId)!;

        const ensureAsset = (kind: "character" | "scene" | "prop" | "costume", name: string, description = "") => {
            const trimmed = name.trim();
            if (!trimmed) return "";
            latest = findProject(projectId)!;
            const existing = latest.assets.find((asset) => asset.kind === kind && asset.name === trimmed);
            if (existing) return existing.id;
            const asset = createAsset(kind, trimmed);
            asset.description = description;
            if (kind === "scene") {
                asset.layout = description;
                asset.environment = description;
            }
            useStudioStore.setState((state) => ({
                projects: state.projects.map((item) => (item.id === projectId ? { ...item, assets: [...item.assets, asset], updatedAt: nowIso() } : item)),
            }));
            return asset.id;
        };

        const characters: string[] = [];
        for (const name of result.characters) {
            const id = ensureAsset("character", name, "AI 拆镜提取的人物，待补充设定与参考图");
            if (!id) continue;
            latest = findProject(projectId)!;
            const asset = latest.assets.find((item) => item.id === id);
            if (asset && !characters.includes(asset.name)) characters.push(asset.name);
        }
        const characterIds = new Map<string, string>();
        latest.assets.filter((asset) => asset.kind === "character").forEach((asset) => characterIds.set(asset.name, asset.id));

        const rawScenes = result.scenes.length
            ? result.scenes
            : [...new Set(result.shots.map((shot) => String(shot.scene ?? "").trim()).filter(Boolean))].map((name) => ({ name, location: "", description: "", timeOfDay: "", weather: "" }));
        const scenes = rawScenes
            .filter((scene) => scene.name.trim())
            .map((scene, index) => {
                latest = findProject(projectId)!;
                const existing = episode.scenes.find((item) => item.name === scene.name);
                const assetId = ensureAsset("scene", scene.name, scene.description);
                return {
                    id: existing?.id ?? `scene-${nanoid(8)}`,
                    no: String(index + 1).padStart(2, "0"),
                    name: scene.name.trim(),
                    location: scene.location,
                    description: scene.description,
                    timeOfDay: scene.timeOfDay,
                    weather: scene.weather,
                    assetId,
                };
            });
        if (!scenes.length) throw new Error("没有解析出场景");
        const sceneByName = new Map(scenes.map((scene) => [scene.name, scene]));

        const shots: StudioShot[] = result.shots.map((record, index) => {
            latest = findProject(projectId)!;
            const sceneName = String(record.scene ?? "").trim() || scenes[0].name;
            const scene = sceneByName.get(sceneName) ?? scenes[0];
            const shot = defaultShot(episodeId, scene.id, String(index + 1).padStart(2, "0"));
            const charNames = Array.isArray(record.characters) ? record.characters.map(String) : [];
            const assetNames = Array.isArray(record.assetNames) ? record.assetNames.map(String) : [];
            const assetIds = [
                ...charNames.map((name) => characterIds.get(name)).filter((id): id is string => Boolean(id)),
                ...assetNames.map((name) => ensureAsset("prop", name, "AI 拆镜提取的服装/道具，待确认类别")).filter(Boolean),
            ];
            const seconds = Number(record.seconds);
            const speaker = String(record.speaker ?? "").trim();
            const isNarration = speaker === "旁白";
            return {
                ...shot,
                sceneName: scene.name,
                sceneId: scene.id,
                description: String(record.description ?? "").trim(),
                characterNames: charNames,
                assetIds: [...new Set(assetIds)],
                action: String(record.action ?? "").trim(),
                expression: String(record.expression ?? "").trim(),
                position: String(record.position ?? "").trim(),
                orientation: String(record.orientation ?? "").trim(),
                environment: String(record.environment ?? "").trim() || scene.location,
                size: String(record.size ?? "").trim() || shot.size,
                camera: String(record.camera ?? "").trim() || shot.camera,
                lens: String(record.lens ?? "").trim() || "自动",
                movement: String(record.movement ?? "").trim() || shot.movement,
                composition: String(record.composition ?? "").trim() || shot.composition,
                lighting: String(record.lighting ?? "").trim() || shot.lighting,
                effects: String(record.effects ?? "").trim(),
                line: isNarration ? "" : String(record.line ?? "").trim(),
                speaker: isNarration ? "" : speaker,
                narration: isNarration ? String(record.line ?? record.narration ?? "").trim() : String(record.narration ?? "").trim(),
                ambience: String(record.ambience ?? "").trim(),
                sfx: String(record.sfx ?? "").trim(),
                seconds: Number.isFinite(seconds) ? Math.min(15, Math.max(4, Math.round(seconds))) : shot.seconds,
                imageModel: project.settings.imageModel || undefined,
                videoModel: project.settings.videoModel || undefined,
                audioModel: project.settings.audioModel || undefined,
            };
        });

        useStudioStore.getState().setScenes(projectId, episodeId, scenes);
        useStudioStore.getState().replaceShots(projectId, episodeId, shots);
        const currentBible = findProject(projectId)!.bible;
        useStudioStore.getState().updateBible(projectId, {
            characters: [...new Set([...currentBible.characters.map((item) => item.name), ...characters])].map((name) => currentBible.characters.find((item) => item.name === name) ?? { name, role: "", description: "AI 拆镜提取，待补充" }),
        });
        ctx.setProgress(100);
        return { note: `${scenes.length} 场 / ${shots.length} 镜` };
    });
    const outcome = await promise;
    return { ok: outcome.status === "succeeded", error: outcome.error, taskId: id };
}

export async function runShotFill(projectId: string, episodeId: string, shotId: string): Promise<StudioActionResult> {
    const project = findProject(projectId);
    const episode = findEpisode(projectId, episodeId);
    const shot = episode?.shots.find((item) => item.id === shotId);
    if (!project || !episode || !shot) return { ok: false, error: "镜头不存在" };
    if (shot.locked) return { ok: false, error: "镜头已锁定：先解锁再补全" };
    const { id, promise } = ensureTaskStarted({ kind: "text", label: `补全 · 镜 ${shot.no}`, projectId, episodeId, shotId, model: project.settings.textModel, prompt: shot.description || shot.action, params: { operation: "shot" } }, async (ctx) => {
        const result = await aiFillShot({ config: useConfigStore.getState().config, model: project.settings.textModel, project, episode, shot, signal: ctx.signal });
        useStudioStore.getState().updateShot(projectId, episodeId, shotId, result);
        return { note: "镜头执行信息已补全" };
    });
    const outcome = await promise;
    return { ok: outcome.status === "succeeded", error: outcome.error, taskId: id };
}

export async function runContinuityReview(projectId: string, episodeId: string, shotIds: string[]): Promise<StudioActionResult> {
    const project = findProject(projectId);
    const episode = findEpisode(projectId, episodeId);
    if (!project || !episode) return { ok: false, error: "项目或集不存在" };
    const shots = episode.shots.filter((shot) => shotIds.includes(shot.id));
    if (!shots.length) return { ok: false, error: "没有选中镜头" };
    const { id, promise } = ensureTaskStarted({ kind: "analysis", label: `连续性检查 · ${shots.length} 镜`, projectId, episodeId, model: project.settings.textModel, prompt: shots.map((shot) => `镜 ${shot.no}`).join("、"), params: { operation: "continuity", shotIds: shotIds.join(",") } }, async (ctx) => {
        const issues = await aiContinuityReview({ config: useConfigStore.getState().config, model: project.settings.textModel, project, episode, shots, signal: ctx.signal });
        useStudioStore.getState().updateEpisode(projectId, episodeId, { continuityReport: { createdAt: nowIso(), issues } });
        return { note: issues.length ? `${issues.length} 个问题` : "没有发现问题" };
    });
    const outcome = await promise;
    return { ok: outcome.status === "succeeded", error: outcome.error, taskId: id };
}

export async function uploadAssetReference(projectId: string, assetId: string, file: File): Promise<StudioActionResult> {
    try {
        const uploaded = await uploadMediaFile(file, "studio-asset");
        const project = findProject(projectId);
        const asset = project?.assets.find((item) => item.id === assetId);
        if (!project || !asset) return { ok: false, error: "资产不存在" };
        const version = useStudioStore.getState().addAssetVersion(projectId, assetId, { storageKey: uploaded.storageKey, source: "upload", params: { fileName: file.name } });
        if (version && !asset.officialRef) useStudioStore.getState().chooseAssetVersion(projectId, assetId, version);
        return { ok: true };
    } catch (error) {
        return fail(error, "上传失败");
    }
}

export async function uploadShotImage(projectId: string, episodeId: string, shotId: string, file: File): Promise<StudioActionResult> {
    try {
        const uploaded = await uploadMediaFile(file, "studio-shot");
        const version = useStudioStore.getState().recordShotVersion(projectId, episodeId, shotId, "image", { storageKey: uploaded.storageKey, source: "upload", params: { fileName: file.name } });
        return version ? { ok: true } : { ok: false, error: "镜头不存在" };
    } catch (error) {
        return fail(error, "上传失败");
    }
}

export async function uploadShotVideo(projectId: string, episodeId: string, shotId: string, file: File): Promise<StudioActionResult> {
    try {
        const uploaded = await uploadMediaFile(file, "studio-video");
        const version = useStudioStore.getState().recordShotVersion(projectId, episodeId, shotId, "video", { storageKey: uploaded.storageKey, source: "upload", params: { fileName: file.name } });
        if (version) useStudioStore.getState().setVideoRemote(projectId, episodeId, shotId, undefined);
        return version ? { ok: true } : { ok: false, error: "镜头不存在" };
    } catch (error) {
        return fail(error, "上传失败");
    }
}

export async function uploadShotSfx(projectId: string, episodeId: string, shotId: string, file: File): Promise<StudioActionResult> {
    try {
        const uploaded = await uploadMediaFile(file, "studio-sfx");
        const version = useStudioStore.getState().recordShotVersion(projectId, episodeId, shotId, "sfx", { storageKey: uploaded.storageKey, source: "upload", params: { fileName: file.name, media: "sfx" } });
        return version ? { ok: true } : { ok: false, error: "镜头不存在" };
    } catch (error) {
        return fail(error, "上传失败");
    }
}

/** 尾帧：当前模型只有在 Schema 声明尾帧能力时才提交；这里只负责保存候选尾帧。 */
export async function uploadVideoLastFrame(projectId: string, episodeId: string, shotId: string, file: File): Promise<StudioActionResult> {
    try {
        const uploaded = await uploadMediaFile(file, "studio-last-frame");
        useStudioStore.getState().updateShot(projectId, episodeId, shotId, { videoLastFrameRef: uploaded.storageKey });
        return { ok: true };
    } catch (error) {
        return fail(error, "上传失败");
    }
}

/** 任务中心「重新生成」：必须创建新任务；unknown 默认拒绝，必须由用户显式确认。 */
export async function regenerateStudioTask(task: StudioTask, options: { confirmUnknown?: boolean } = {}): Promise<StudioActionResult> {
    rejectStage5TestInjection(options, "regenerateStudioTask");
    return regenerateStudioTaskInternal(task, options, stage5VideoRuntime());
}

export async function regenerateStudioTaskInternal(task: StudioTask, options: { confirmUnknown?: boolean }, runtime: Stage5VideoRuntime): Promise<StudioActionResult> {
    if (task.status === "unknown" && options.confirmUnknown !== true) {
        return { ok: false, error: "远端结果未知：必须先核对远端，再在任务中心显式确认重新生成；系统不会自动重试", blocked: true };
    }
    const projectId = task.projectId ?? "";
    const episodeId = task.episodeId ?? "";
    const shotId = task.shotId ?? "";
    if (!projectId) return { ok: false, error: "任务没有关联项目" };
    if (!findProject(projectId)) return { ok: false, error: "项目已被删除" };
    if (task.kind === "image") {
        if (task.assetId) return runAssetImage(projectId, task.assetId, { model: task.model });
        if (shotId && episodeId) return runShotImage(projectId, episodeId, shotId);
    }
    if (task.kind === "video") {
        if (!shotId || !episodeId) return { ok: false, error: "视频任务缺少镜头身份，不能重新生成" };
        return runShotVideoInternal(projectId, episodeId, shotId, {
            confirmed: true,
            // 重新生成是新任务：使用新的幂等键，不冒充原任务，也不复用原远端 ID。
            idempotencyKey: `regenerate-${task.id}-${Date.now().toString(36)}`,
            scope: "任务中心显式重新生成",
        }, runtime);
    }
    if (task.kind === "audio") {
        const media = task.params?.media === "narration" ? "narration" : "audio";
        if (shotId && episodeId) return runShotAudio(projectId, episodeId, shotId, media);
    }
    if (task.kind === "text" || task.kind === "analysis") {
        const operation = task.params?.operation;
        if (operation === "outline") return runOutline(projectId, episodeId);
        if (operation === "script") return runScript(projectId, episodeId);
        if (operation === "plan") return runEpisodePlan(projectId, Number(task.params?.count ?? 10));
        if (operation === "split") return runSplitEpisode(projectId, episodeId, true);
        if (operation === "shot") return runShotFill(projectId, episodeId, shotId);
        if (operation === "continuity") {
            const ids = (task.params?.shotIds ?? "").split(",").filter(Boolean);
            return runContinuityReview(projectId, episodeId, ids);
        }
    }
    return { ok: false, error: "这个任务没有可重复执行的动作" };
}

/** 旧导出名保留兼容；语义已经是「重新生成」，不再包含续查。 */
export const rerunStudioTask = regenerateStudioTask;
