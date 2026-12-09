import axios from "axios";
import type { DoubaoVideoReference } from "@/types/doubao-video";
import { nanoid } from "nanoid";

import i18n from "@/i18n";
import { dataUrlToFile, readFileAsDataUrl } from "@/lib/image-utils";
import { clampVideoSeconds, computeVideoSize, inferVideoRatio } from "@/lib/media-size";
import { getMediaBlob, resolveMediaUrl, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { imageToDataUrl } from "@/services/image-storage";
import { readVideoRequestParams } from "@/stores/model-schema";
import { getCapabilitySpec, isParamSupported } from "@/services/api/model-catalog";
import { boolConfig, buildApiUrl, isLoopbackBaseUrl, modelOptionName, resolveModelRequestConfig, resolveModelScript, withLocalProxy, type AiConfig } from "@/stores/use-config-store";
import { pluginCloudConfig } from "./model-plugin";
import { cancelTask } from "./lihuo-server";
import { cloudCreateVideoTask, cloudPollVideoTask, isCloudMode } from "./cloud-generation";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { builtinProviderOf, DOUBAO_BUILTIN_MODELS, DOLA_BUILTIN_MODELS } from "@/constants/doubao-builtin";
import { getJob, cancelJob, createVideoJob, registerBridgeTask, readBridgeFile, bridgeVideoFile, uploadAttachment, jobFileUrl, verifiedVideoReference, DOUBAO_BRIDGE_URL, BridgeRequestError } from "./doubao-bridge";
import { resolveDoubaoAccountId } from "./doubao-bridge-adapter";
import { buildDoubaoVideoRequestedParams, doubaoVideoMode, doubaoVideoResolution } from "./doubao-request-params";
import { classifyVideoAdapterResponseSource, isAdapterProtocolRejectStatus, videoSubmitError, type VideoSubmitAdapter, type VideoSubmitResponseSource } from "./video-submit-error";

function axiosResponseStatus(error: unknown): number | undefined {
    const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
    return typeof status === "number" ? status : undefined;
}

function axiosRequestUrl(error: unknown): string | undefined {
    const record = error as { config?: { url?: unknown }; request?: { responseURL?: unknown } } | null;
    const url = record?.config?.url ?? record?.request?.responseURL;
    return typeof url === "string" ? url : undefined;
}

function axiosResponseData(error: unknown): unknown {
    return (error as { response?: { data?: unknown } } | null)?.response?.data;
}

/**
 * Stage 5.3.3 P1：只有响应来源被证明为上游协议，且状态在该 Adapter 的 allowlist 内，
 * 才允许 protocolRejected=true。代理前缀、网关、Bridge、未知结构与解析失败一律 false → unknown。
 */
function adapterProtocolRejected(
    error: unknown,
    adapter: VideoSubmitAdapter,
    baseUrl: string,
    status: number | undefined,
): { protocolRejected: boolean; responseSource: VideoSubmitResponseSource } {
    const responseSource = classifyVideoAdapterResponseSource({
        adapter,
        baseUrl,
        requestUrl: axiosRequestUrl(error),
        status,
        responseData: axiosResponseData(error),
    });
    return {
        protocolRejected: responseSource === "upstream"
            && typeof status === "number"
            && isAdapterProtocolRejectStatus(adapter, status),
        responseSource,
    };
}

/** 远端 create 调用之前的本地准备（读取参考素材、构造表单等）：失败可证明请求尚未发出。 */
async function beforeRemoteRequest<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        throw videoSubmitError(error, "before_request");
    }
}

type VideoResponse = { id: string; status?: string; error?: { message?: string }; url?: string; result_url?: string; video_url?: string; content?: { video_url?: string; url?: string } | null };
type ApiVideoResponse = VideoResponse | { code?: number | string; data?: VideoResponse | null; msg?: string; message?: string; error?: { message?: string } };
type ApiEnvelope<T> = T | { code?: number | string; data?: T | null; msg?: string; message?: string; error?: { message?: string } };
type RequestOptions = { signal?: AbortSignal; idempotencyKey?: string; executionMode?: "serial" | "parallel" };
export type VideoMediaOptions = RequestOptions & { videos?: ReferenceVideo[]; audios?: ReferenceAudio[]; nodeId?: string; idempotencyKey?: string };
const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);

export type VideoGenerationResult = { blob?: Blob; url?: string; mimeType?: string; doubaoVideoSource?: DoubaoVideoReference };
export type VideoGenerationTask = { id: string; provider: "openai" | "gemini" | "plugin" | "doubao" | "cloud"; model: string };
type GeminiInlineData = { bytesBase64Encoded: string; mimeType: string };
type GeminiVideoOperation = {
    name?: string;
    done?: boolean;
    error?: { message?: string };
    response?: { generateVideoResponse?: { generatedSamples?: Array<{ video?: { uri?: string } }> } };
};
export type VideoGenerationTaskState = { status: "pending" } | { status: "completed"; result: VideoGenerationResult } | { status: "failed"; error: string };

/** Results for scripted (plugin) video models, which run their own create+poll in one shot at task creation. */


function aiApiUrl(config: AiConfig, path: string) {
    return buildApiUrl(config.baseUrl, path);
}

function aiHeaders(config: AiConfig, contentType?: string) {
    return {
        // 本地/内网渠道通常不校验 Key：空 Key 时不要发一个 "Bearer "（部分服务会因此直接 401）
        ...(config.apiKey.trim() ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

export async function requestVideoGeneration(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationResult> {
    return waitForVideoGenerationTask(config, await createVideoGenerationTask(config, prompt, references, options), options);
}

export async function waitForVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationResult> {
    // 豆包任务在桥接里：前端取消时同步取消后台 Runner，避免旧任务继续跑并晚到覆盖新卡片。
    const signal = options?.signal;
    const cancel = task.provider === "doubao" && signal
        ? () => {
              void cancelJob(task.id).catch(() => undefined);
          }
        : null;
    if (cancel) {
        if (signal!.aborted) cancel();
        else signal!.addEventListener("abort", cancel, { once: true });
    }
    try {
        for (let attempt = 0; attempt < 200; attempt += 1) {
            if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            const state = await pollVideoGenerationTask(config, task, options);
            if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            if (state.status === "completed") return state.result;
            if (state.status === "failed") throw videoTaskFailed(state.error);
            if (attempt === 199) throw videoWaitTimeout();
            // 豆包任务在本地桥接里，轮询快一点能早 1-2 秒拿到产物
            await delay(1500, options?.signal);
        }
        throw videoWaitTimeout();
    } finally {
        if (cancel) signal!.removeEventListener("abort", cancel);
    }
}

export function isVideoTaskFailed(error: unknown) {
    return error instanceof Error && error.name === "VideoTaskFailed";
}

function videoTaskFailed(message: string) {
    const error = new Error(message);
    error.name = "VideoTaskFailed";
    return error;
}

/** 本地等待超时：不等于远端终态，任务层必须转为 unknown 并禁止重复提交。 */
function videoWaitTimeout() {
    const error = new Error(apiText("videoTimeout", { provider: "" }));
    error.name = "VideoWaitTimeout";
    return error;
}

export type VideoGenerationRoute = {
    kind: "bridge" | "cloud" | "plugin" | "gemini" | "openai";
    selectedModel: string;
    modelId: string;
    channelId: string;
    provider: VideoGenerationTask["provider"];
    builtinSite: "doubao" | "dola" | null;
    accountId: string;
    usesBridge: boolean;
    usesCloud: boolean;
};

export type VideoRouteHooks = Partial<Record<VideoGenerationRoute["kind"], (route: VideoGenerationRoute) => Promise<VideoGenerationTask> | VideoGenerationTask>>;
type VideoGenerationTaskInternalOptions = VideoMediaOptions & { routeHooks?: VideoRouteHooks };

/** 正式入口不接受路由测试钩子；测试工厂使用内部实现。 */
function rejectVideoRouteHooks(options: unknown) {
    if (!options || typeof options !== "object") return;
    if ("routeHooks" in (options as Record<string, unknown>)) {
        throw new Error("createVideoGenerationTask 正式入口不接受 routeHooks：不能从外部替换视频路由分派");
    }
}

/**
 * 视频创建的唯一路由判定。内置豆包 / Dola 必须排在 cloud 之前；
 * 不支持的 builtin 模型显式报错，绝不静默回退到云端。
 */
export function resolveVideoGenerationRoute(config: AiConfig): VideoGenerationRoute {
    const selectedModel = (config.videoModel || config.model).trim();
    const modelId = modelOptionName(selectedModel);
    const channelId = selectedModel.includes("::") ? selectedModel.slice(0, selectedModel.indexOf("::")).trim() : "";
    const builtinSite = builtinProviderOf(selectedModel);
    if (builtinSite) {
        const supported = (builtinSite === "dola" ? DOLA_BUILTIN_MODELS : DOUBAO_BUILTIN_MODELS)
            .some((model) => model.capability === "video" && model.name === modelId);
        if (!supported) {
            throw new Error(`内置视频模型「${modelId}」不在${builtinSite === "dola" ? "Dola" : "豆包"}视频模型清单；不会回退到云端，请重新选择模型。`);
        }
        return {
            kind: "bridge",
            selectedModel,
            modelId,
            channelId,
            provider: "doubao",
            builtinSite,
            accountId: String((config as Record<string, unknown>).doubaoAccountId || ""),
            usesBridge: true,
            usesCloud: false,
        };
    }
    if (isCloudMode(config)) {
        return {
            kind: "cloud",
            selectedModel,
            modelId,
            channelId,
            provider: "cloud",
            builtinSite: null,
            accountId: String((config as Record<string, unknown>).doubaoAccountId || ""),
            usesBridge: false,
            usesCloud: true,
        };
    }
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    const script = resolveModelScript(config, selectedModel);
    if (script) {
        return { kind: "plugin", selectedModel, modelId, channelId, provider: "cloud", builtinSite: null, accountId: "", usesBridge: false, usesCloud: true };
    }
    assertVideoConfig(requestConfig, requestConfig.model);
    const kind = requestConfig.apiFormat === "gemini" ? "gemini" : "openai";
    return { kind, selectedModel, modelId, channelId, provider: kind, builtinSite: null, accountId: "", usesBridge: false, usesCloud: false };
}

export async function createVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    rejectVideoRouteHooks(options);
    return createVideoGenerationTaskInternal(config, prompt, references, options);
}

export async function createVideoGenerationTaskInternal(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoGenerationTaskInternalOptions): Promise<VideoGenerationTask> {
    // P1: 视频任务优先用 videoModel，不是全局 model（全局 model 可能是图片模型）
    const selectedModel = (config.videoModel || config.model).trim();
    let route: VideoGenerationRoute;
    try {
        route = resolveVideoGenerationRoute(config);
    } catch (error) {
        // 模型 / 路由校验失败：请求还没有发出。
        throw videoSubmitError(error, "before_request");
    }
    // 测试专用分派钩子：只断言实际命中的 route.kind，不触网；正式入口已拒绝该参数。
    const routeHook = options?.routeHooks?.[route.kind];
    if (routeHook) return routeHook(route);
    // 内置豆包 / Dola 模型必须走本地 Bridge，即使全局模式是 cloud；否则会被错误地
    // 当成云端参考图任务拦下（云端视频不支持参考图）。
    if (route.kind === "bridge") {
        // 豆包 / Dola bridge 路由：创建 job，后续 poll 走 getJob
        // 站点由模型决定（builtin-doubao → 豆包，builtin-dola → Dola），账号必须使用用户选定的同站点账号。
        const builtinProvider = route.builtinSite;
        let accountId: string;
        let attachments: string[];
        let taskId: string;
        try {
            // 统一用适配器的账号解析：显式选择 > 配置选择 > 号池当前账号；绝不擅自换成第一个登录账号。
            accountId = await resolveDoubaoAccountId(String((config as Record<string, unknown>).doubaoAccountId || ""), builtinProvider);
            if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");

            // 画布上连线到视频卡片的图片 / 视频 / 音频都要真实上传给站点，不能只传图片。
            const images = await Promise.all(references.map((reference) => imageToDataUrl(reference)));
            const videoFiles = await Promise.all((options?.videos || []).map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)));
            const audioFiles = await Promise.all((options?.audios || []).map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)));
            taskId = await registerBridgeTask(options?.idempotencyKey?.trim());
            attachments = [];
            for (const [index, image] of images.entries()) {
                const blob = await (await fetch(image, { signal: options?.signal })).blob();
                attachments.push(await uploadAttachment(taskId, accountId, blob, `ref-${index}.png`));
                if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            }
            for (const [index, file] of videoFiles.entries()) {
                attachments.push(await uploadAttachment(taskId, accountId, file, file.name || `ref-${index}.mp4`));
                if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            }
            for (const [index, file] of audioFiles.entries()) {
                attachments.push(await uploadAttachment(taskId, accountId, file, file.name || `ref-${index}.mp3`));
                if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            }
            if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            // 账号解析 / 参考素材上传都发生在 createVideoJob 之前：可以证明远端 job 尚未创建。
            throw videoSubmitError(error, "before_request");
        }

        // 比例/时长按当前模型 Schema 收敛后提交；「自动」比例保留原文案交给网页端。
        const { ratio, duration } = readVideoRequestParams(config);
        // 清晰度要按注册中心的真实能力走：豆包视频面板目前没有清晰度控件（supported:false），
        // 这时把 resolution 传给执行器只会让「参数读回校验」必然失败，所以这里直接不传。
        const videoSpec = await getCapabilitySpec(String(builtinProvider || "doubao"), "video").catch(() => null);
        const requestedResolution = isParamSupported(videoSpec, "resolution") ? doubaoVideoResolution(config.vquality) : undefined;
        const mode = doubaoVideoMode(references.length, (options?.videos?.length || 0) + (options?.audios?.length || 0));
        const requestedParams = buildDoubaoVideoRequestedParams({
            model: modelOptionName(selectedModel),
            mode,
            ratio,
            duration,
            size: config.size || "auto",
            resolution: requestedResolution,
            count: 1,
            attachmentCount: attachments.length,
        });
        let job: Awaited<ReturnType<typeof createVideoJob>>;
        try {
            job = await createVideoJob(taskId, {
                accountId,
                provider: builtinProvider || undefined,
                accountSelectionMode: "manual",
                prompt,
                capability: "视频生成",
                // 桥接强制要求：不传会被 400 拒绝（INVALID_ARTIFACT_KIND）
                expectedArtifactKind: "video",
                mode,
                modelName: modelOptionName(selectedModel),
                requestedParams,
                // 应用侧幂等键同时作为本次生成的请求身份：Bridge job 原样记录，导入前核对。
                requestId: options?.idempotencyKey?.trim() || undefined,
                attachments,
                nodeId: options?.nodeId,
                ...(options?.executionMode ? { executionMode: options.executionMode } : {}),
            });
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            const status = error instanceof BridgeRequestError ? error.status : axiosResponseStatus(error);
            // Stage 5.3.3 P1：BridgeRequestError 只有 status / ambiguous，无法证明 400/422 来自
            // 上游网页端而不是 Bridge 本身或本地代理。Bridge 代码不允许修改，因此生产路径
            // 一律不把 400/422 当作“远端未创建”；全部保持 unknown，等待核对原任务。
            throw videoSubmitError(error, "after_request", status, {
                adapter: "doubao-bridge",
                protocolRejected: false,
                responseSource: "bridge",
            });
        }
        return { id: job.id, provider: "doubao", model: selectedModel };
    }
    if (route.kind === "cloud") {
        try {
            return await cloudCreateVideoTask(config, prompt, references, options);
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            // 云端响应经过离火后端与上游渠道多层转发，无法从状态码证明上游未创建；
            // 所有 after_request 失败保持 unknown，不允许进入 failed_before_remote。
            throw videoSubmitError(error, "after_request", axiosResponseStatus(error), {
                adapter: "cloud",
                protocolRejected: false,
                responseSource: "unknown",
            });
        }
    }
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    const script = resolveModelScript(config, selectedModel);
    if (route.kind === "plugin") {
        if (!script) throw videoSubmitError(new Error(`视频插件模型「${route.modelId}」没有可执行脚本；不会回退到其他渠道。`), "before_request");
        if (options?.videos?.length || options?.audios?.length || references.length) {
            throw videoSubmitError(new Error("当前云端视频动作仅支持文本输入"), "before_request");
        }
        const target = await beforeRemoteRequest(async () => pluginCloudConfig(script, "video", config));
        return cloudCreateVideoTask(target, prompt, references, options);
    }
    assertVideoConfig(requestConfig, requestConfig.model);
    if (route.kind === "gemini") return createGeminiVideoTask(requestConfig, selectedModel, prompt, references, options);
    return createOpenAIVideoTask(requestConfig, selectedModel, prompt, references, options);
}

/**
 * 取消云端视频任务（Phase 5 P0-3）。
 *
 * 只对 provider=cloud 有效：本地直连的取消语义各厂商不同，
 * 本阶段不扩大改造范围（本地停止仍然只是 abort 轮询）。
 */
export async function cancelCloudVideoTask(taskId: string) {
    return cancelTask(taskId);
}

export async function pollVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    if (task.provider === "cloud") return cloudPollVideoTask(task, options);
    if (task.provider === "doubao") {
        const job = await getJob(task.id);
        if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        if (!job) return { status: "failed", error: "任务已在桥接重启后失效，请重新生成" };
        if (job.status === "succeeded") {
            const video = job.files.find((f) => f.kind === "video" || (f.contentType || "").startsWith("video/"));
            if (!video) return { status: "failed", error: "豆包未返回视频" };
            return { status: "completed", result: { url: jobFileUrl(job.id, video.index), doubaoVideoSource: verifiedVideoReference(job, video.index) } };
        }
        if (job.status === "failed") return { status: "failed", error: job.error?.message || "豆包视频生成失败" };
        return { status: "pending" };
    }
    if (task.provider === "plugin") {
        return { status: "failed", error: apiText("pluginVideoExpired") };
    }
    const requestConfig = resolveModelRequestConfig(config, task.model);
    assertVideoConfig(requestConfig, requestConfig.model);
    if (task.provider === "gemini") return pollGeminiVideoTask(requestConfig, task, options);
    return pollOpenAIVideoTask(requestConfig, task, options);
}

async function geminiMediaResult(uri: string, config: AiConfig, options?: RequestOptions): Promise<VideoGenerationResult> {
    const provider = new URL(config.baseUrl, window.location.href);
    const media = new URL(uri, provider);
    if (!["http:", "https:"].includes(media.protocol) || media.username || media.password) throw new Error(apiText("noPlayableVideo"));
    if (config.apiKey && media.searchParams.getAll("key").includes(config.apiKey)) media.searchParams.delete("key", config.apiKey);
    if (media.origin !== provider.origin || !config.apiKey || media.searchParams.has("key")) return videoResultFromUrl(media.href, options);

    const response = await fetch(withLocalProxy(media.href), {
        headers: { "x-goog-api-key": config.apiKey },
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: options?.signal,
    });
    if (!response.ok) throw new Error(apiText("videoDownloadFailed"));
    const blob = await response.blob();
    await assertVideoBlob(blob);
    return { blob };
}

export async function storeGeneratedVideo(result: VideoGenerationResult): Promise<UploadedFile & { doubaoVideoSource?: DoubaoVideoReference }> {
    const storageOptions = { keepLocalOnCloudFailure: true };
    if (result.blob) return { ...await uploadMediaFile(result.blob, "video", storageOptions), doubaoVideoSource: result.doubaoVideoSource };
    if (result.url) {
        if (result.url.startsWith(`${DOUBAO_BRIDGE_URL}/api/jobs/`) || result.url.startsWith(`${DOUBAO_BRIDGE_URL}/api/video-upgrades/`)) {
            const reference = bridgeVideoFile(result.url);
            if (!reference) throw new Error("缺少原任务，无法读取升级文件");
            const response = await readBridgeFile(reference.jobId, result.url.slice(DOUBAO_BRIDGE_URL.length));
            if (!response.ok) throw new Error("暂时无法取回本地视频，可从原任务恢复查询。");
            const blob = await response.blob();
            if (!blob.size || !blob.type.startsWith("video/")) throw new Error("原任务暂未返回有效视频，可恢复查询。");
            return { ...await uploadMediaFile(blob, "video", storageOptions), doubaoVideoSource: result.doubaoVideoSource };
        }
        try {
            return { ...await uploadMediaFile(result.url, "video", storageOptions), doubaoVideoSource: result.doubaoVideoSource };
        } catch {
            return { url: result.url, storageKey: "", bytes: 0, mimeType: result.mimeType || "video/mp4", doubaoVideoSource: result.doubaoVideoSource };
        }
    }
    throw new Error(apiText("noPlayableVideo"));
}

async function createOpenAIVideoTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const { images, videos, audios } = await beforeRemoteRequest(async () => ({
        images: await Promise.all(references.map(async (image) => dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image) }))),
        videos: await Promise.all((options?.videos || []).map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options))),
        audios: await Promise.all((options?.audios || []).map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options))),
    }));
    const mode = resolveVideoMode(config.videoMode, images.length);
    const ratio = inferVideoRatio(config.size || "16:9");
    const body = new FormData();
    body.append("model", modelOptionName(model));
    body.append("prompt", prompt);
    body.append("seconds", normalizeVideoSeconds(config.videoSeconds));
    body.append("size", normalizeVideoSize(config.size, config.vquality) || "1280x720");
    if (ratio && ratio !== "auto") {
        body.append("ratio", ratio);
    }
    body.append("resolution_name", normalizeVideoResolution(config.vquality));
    body.append("generate_audio", String(boolConfig(config.videoGenerateAudio, true)));
    body.append("watermark", String(boolConfig(config.videoWatermark, false)));
    body.append("mode", mode);
    if (mode === "frames") {
        if (images[0]) {
            body.append("first_frame", images[0], "first.png");
            body.append("images", images[0], "first.png");
        }
        if (images[1]) {
            body.append("last_frame", images[1], "last.png");
            body.append("images", images[1], "last.png");
        }
    } else {
        images.forEach((file, idx) => {
            body.append("image[]", file, `ref_${idx + 1}.png`);
            body.append("images", file, `ref_${idx + 1}.png`);
        });
    }
    videos.forEach((file) => body.append("video[]", file));
    audios.forEach((file) => body.append("audio[]", file));
    try {
        const created = unwrapVideoResponse((await axios.post<ApiVideoResponse>(aiApiUrl(config, "/videos"), body, { headers: aiHeaders(config), signal: options?.signal })).data);
        if (!created.id) throw new Error(apiText("noVideoTaskId"));
        return { id: created.id, provider: "openai", model };
    } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        // OpenAI 适配器：只有“实际请求未被本地代理前缀改写 + 响应体符合 OpenAI 错误协议”
        // 才能证明是上游明确拒绝；代理层 4xx / 网关 5xx / 2xx 无 id / 解析失败保持 unknown。
        const status = axiosResponseStatus(error);
        const evidence = adapterProtocolRejected(error, "openai", config.baseUrl, status);
        throw videoSubmitError(new Error(readAxiosError(error, apiText("videoTaskCreateFailed"))), "after_request", status, {
            adapter: "openai",
            ...evidence,
        });
    }
}

async function pollOpenAIVideoTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    try {
        const video = unwrapVideoResponse((await axios.get<ApiVideoResponse>(aiApiUrl(config, `/videos/${task.id}`), { headers: aiHeaders(config), signal: options?.signal })).data);
        const url = videoResultUrl(video);
        if (url) return { status: "completed", result: await videoResultFromUrl(url, options) };
        if (video.status === "completed") {
            const content = await axios.get<Blob>(aiApiUrl(config, `/videos/${task.id}/content`), { headers: aiHeaders(config), responseType: "blob", signal: options?.signal });
            await assertVideoBlob(content.data);
            return { status: "completed", result: { blob: content.data } };
        }
        if (video.status === "failed" || video.status === "cancelled") return { status: "failed", error: readApiErrorMessage(video.error?.message) || apiText("videoGenerationFailed") };
        return { status: "pending" };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskQueryFailed")));
    }
}

async function videoResultFromUrl(url: string, options?: RequestOptions): Promise<VideoGenerationResult> {
    try {
        const response = await axios.get<Blob>(withLocalProxy(url), { responseType: "blob", signal: options?.signal });
        await assertVideoBlob(response.data);
        return { blob: response.data };
    } catch (error) {
        if (axios.isCancel(error) || options?.signal?.aborted) throw error;
        return { url, mimeType: "video/mp4" };
    }
}

async function createGeminiVideoTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const { images, videos, audios } = await beforeRemoteRequest(async () => ({
        images: await Promise.all(references.map((image) => imageToDataUrl(image))),
        videos: await Promise.all((options?.videos || []).map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options))),
        audios: await Promise.all((options?.audios || []).map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options))),
    }));
    const mode = resolveVideoMode(config.videoMode, images.length);
    const instance: Record<string, unknown> = { prompt };
    if (mode === "frames") {
        if (images[0]) instance.image = parseDataUrlInline(images[0]);
        if (images[1]) instance.lastFrame = parseDataUrlInline(images[1]);
    } else {
        instance.referenceImages = images.map((dataUrl) => ({ image: parseDataUrlInline(dataUrl), referenceType: "asset" }));
    }
    if (videos[0]) instance.video = await beforeRemoteRequest(() => fileToGeminiInline(videos[0]));
    if (audios[0]) instance.audio = await beforeRemoteRequest(() => fileToGeminiInline(audios[0]));
    try {
        const created = unwrapEnvelope((await axios.post<ApiEnvelope<GeminiVideoOperation>>(geminiVideoUrl(config, model, "predictLongRunning"), {
            instances: [instance],
            parameters: {
                aspectRatio: videoAspectRatio(config.size),
                durationSeconds: Number(normalizeVideoSeconds(config.videoSeconds)) || 8,
                resolution: normalizeVideoResolution(config.vquality),
                generateAudio: boolConfig(config.videoGenerateAudio, true),
                addWatermark: boolConfig(config.videoWatermark, false),
            },
        }, { headers: geminiVideoHeaders(config), signal: options?.signal })).data, apiText("noVideoTask"));
        if (!created.name) throw new Error(apiText("noVideoTaskId"));
        return { id: created.name, provider: "gemini", model };
    } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") throw error;
        // Gemini 适配器：同样只信任“直连配置 origin + Gemini 错误协议体”的响应；
        // 代理层 4xx / 未知结构 / 2xx 缺 name 全部 unknown。
        const status = axiosResponseStatus(error);
        const evidence = adapterProtocolRejected(error, "gemini", config.baseUrl, status);
        throw videoSubmitError(new Error(readAxiosError(error, apiText("videoTaskCreateFailed"))), "after_request", status, {
            adapter: "gemini",
            ...evidence,
        });
    }
}

async function pollGeminiVideoTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    try {
        const state = unwrapEnvelope((await axios.get<ApiEnvelope<GeminiVideoOperation>>(geminiOperationUrl(config, task.id), { headers: geminiVideoHeaders(config), signal: options?.signal })).data, apiText("videoTaskQueryFailed"));
        if (state.error) return { status: "failed", error: readApiErrorMessage(state.error.message) || apiText("videoGenerationFailed") };
        if (!state.done) return { status: "pending" };
        const uri = state.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
        if (!uri) return { status: "failed", error: apiText("noPlayableVideo") };
        return { status: "completed", result: await geminiMediaResult(uri, config, options) };
    } catch (error) {
        throw new Error(readAxiosError(error, apiText("videoTaskQueryFailed")));
    }
}

function assertVideoConfig(config: AiConfig, model: string) {
    if (!model) throw videoSubmitError(new Error(apiText("videoModelRequired")), "before_request");
    if (!config.baseUrl.trim()) throw videoSubmitError(new Error(apiText("baseUrlRequired")), "before_request");
    // 和「配置是否就绪」保持同一套规则：本地/内网渠道允许空 Key，否则会出现
    // 判定说就绪、点下去却报「请先配置 API Key」的矛盾
    if (!config.apiKey.trim() && !isLoopbackBaseUrl(config.baseUrl)) throw videoSubmitError(new Error(apiText("apiKeyRequired")), "before_request");
}

function geminiVideoBaseUrl(config: Pick<AiConfig, "baseUrl">) {
    const normalizedBaseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    return lowerBaseUrl.endsWith("/v1") || lowerBaseUrl.endsWith("/v1beta") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1beta`;
}

function geminiVideoUrl(config: Pick<AiConfig, "baseUrl">, model: string, action: string) {
    return withLocalProxy(`${geminiVideoBaseUrl(config)}/models/${encodeURIComponent(modelOptionName(model).replace(/^models\//, ""))}:${action}`);
}

function geminiOperationUrl(config: Pick<AiConfig, "baseUrl">, name: string) {
    return withLocalProxy(`${geminiVideoBaseUrl(config)}/${name.replace(/^\//, "")}`);
}

function geminiVideoHeaders(config: Pick<AiConfig, "apiKey">) {
    return { "x-goog-api-key": config.apiKey, "Content-Type": "application/json" };
}

function videoAspectRatio(size: string) {
    const ratio = inferVideoRatio(size);
    return ratio === "auto" ? "16:9" : ratio;
}

function parseDataUrlInline(dataUrl: string, fallbackType = "image/png"): GeminiInlineData {
    const match = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
    return { bytesBase64Encoded: match?.[2] || "", mimeType: match?.[1] || fallbackType };
}

async function fileToGeminiInline(file: File): Promise<GeminiInlineData> {
    return parseDataUrlInline(await readFileAsDataUrl(file), file.type || "application/octet-stream");
}

async function referenceMediaToFile(item: { name: string; type?: string; url?: string; storageKey?: string }, fallbackName: string, errorKey: "invalidReferenceVideo" | "invalidReferenceAudio", options?: RequestOptions) {
    let blob = item.storageKey ? await getMediaBlob(item.storageKey) : null;
    if (!blob) {
        const url = item.storageKey ? await resolveMediaUrl(item.storageKey, item.url || "") : item.url || "";
        if (!url) throw new Error(apiText(errorKey));
        try {
            blob = await (await fetch(url, { signal: options?.signal })).blob();
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            throw new Error(apiText(errorKey));
        }
    }
    if (!blob.size) throw new Error(apiText(errorKey));
    return new File([blob], item.name || fallbackName, { type: item.type || blob.type || "application/octet-stream" });
}

function normalizeVideoSeconds(value: string) {
    return clampVideoSeconds(value);
}

function resolveVideoMode(mode: string | undefined, imageCount: number) {
    if (mode === "reference" || imageCount > 2) return "reference";
    return "frames";
}

function normalizeVideoSize(value: string, resolution?: string) {
    if (value === "auto") return null;
    if (/^\d+x\d+$/.test(value || "")) return value;
    const ratio = inferVideoRatio(value || "16:9");
    if (ratio === "auto") return null;
    return computeVideoSize(resolution || "720", ratio);
}

function normalizeVideoResolution(value: string) {
    if (value === "low") return "480p";
    if (value === "auto" || value === "high" || value === "medium") return "720p";
    const resolution = value.replace(/p$/i, "") || "720";
    return `${resolution}p`;
}

function unwrapVideoResponse(payload: ApiVideoResponse) {
    return unwrapEnvelope(payload, apiText("noVideoTask"));
}

function unwrapEnvelope<T>(payload: ApiEnvelope<T>, emptyMessage: string): T {
    if (!payload) throw new Error(emptyMessage);
    if (typeof payload === "object" && "code" in payload && payload.code !== undefined) {
        if (payload.code !== 0 && payload.code !== "0") throw new Error(readApiErrorMessage(payload) || apiText("requestFailed"));
        if (!payload.data) throw new Error(emptyMessage);
        return payload.data;
    }
    return payload as T;
}

function videoResultUrl(payload: VideoResponse) {
    return [payload.video_url, payload.result_url, payload.url, payload.content?.video_url, payload.content?.url].find((url) => typeof url === "string" && (isPublicMediaUrl(url) || /\.mp4(\?|#|$)/i.test(url)));
}

function readApiErrorMessage(value: unknown): string {
    if (!value) return "";
    if (typeof value === "string") {
        try {
            const parsed = JSON.parse(value);
            const inner = readApiErrorMessage(parsed) || value;
            if (inner === value && typeof parsed === "object" && Object.keys(parsed).length === 0) return "";
            return inner;
        } catch {
            if (/<[a-z][\s\S]*>/i.test(value)) return apiText("htmlError", { preview: `${value.slice(0, 80)}...` });
            return value;
        }
    }
    if (typeof value !== "object") return "";
    const payload = value as { msg?: unknown; message?: unknown; error?: unknown; detail?: unknown };
    // error may be a string or an object containing a message.
    const errorMsg =
        typeof payload.error === "string"
            ? payload.error
            : (payload.error as { message?: unknown })?.message;
    return (
        readApiErrorMessage(payload.msg) ||
        readApiErrorMessage(payload.message) ||
        readApiErrorMessage(errorMsg) ||
        readApiErrorMessage(payload.detail) ||
        ""
    );
}

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isCancel(error)) return apiText("requestCanceled");
    if (axios.isAxiosError<{ error?: { message?: string }; msg?: string; message?: string; code?: number | string }>(error)) {
        if (!error.response && error.code === "ERR_NETWORK") return apiText("requestFailed");
        const responseData = error.response?.data;
        return readApiErrorMessage(responseData) || statusMessage(error.response?.status, fallback);
    }
    if (error instanceof DOMException && error.name === "AbortError") return apiText("requestCanceled");
    return error instanceof Error ? readApiErrorMessage(error.message) || error.message : fallback;
}

function statusMessage(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return apiText("authenticationFailed");
    if (status === 429) return apiText("rateLimited");
    return status ? `${fallback}（${status}）` : fallback;
}

async function assertVideoBlob(blob: Blob) {
    if (!blob.type.includes("json")) return;
    let payload: { code?: number; msg?: string; error?: { message?: string } };
    try {
        payload = JSON.parse(await blob.text()) as { code?: number; msg?: string; error?: { message?: string } };
    } catch {
        return;
    }
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(readApiErrorMessage(payload) || apiText("videoDownloadFailed"));
    if (payload.error?.message) throw new Error(readApiErrorMessage(payload.error.message) || payload.error.message);
}

function isPublicMediaUrl(value: string) {
    return /^https?:\/\//i.test(value || "");
}

function delay(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
            "abort",
            () => {
                clearTimeout(timer);
                reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
        );
    });
}
