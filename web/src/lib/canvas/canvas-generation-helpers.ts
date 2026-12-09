import { defaultConfig, resolveModelForCapability, type AiConfig } from "@/stores/use-config-store";
import i18n from "@/i18n";
import { ensureImagePreview, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { getMediaBlob, resolveMediaUrl, uploadMediaFile } from "@/services/file-storage";
import { bridgeVideoFile, getJob, verifiedVideoReference } from "@/services/api/doubao-bridge";
import { storeGeneratedVideo } from "@/services/api/video";
import { imageMetadata, referenceUrl } from "@/lib/canvas/canvas-node-factory";
import type { NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import type { CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import type { CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import type { ReferenceImage } from "@/types/image";
import { CanvasNodeType, type CanvasAssistantSession, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";

export function imageExtension(dataUrl: string) {
    return dataUrl.match(/^data:image[/]([^;]+)/)?.[1] || dataUrl.match(/image[/]([^;]+)/)?.[1] || "png";
}

export function audioExtension(mimeType?: string) {
    if (mimeType?.includes("wav")) return "wav";
    if (mimeType?.includes("opus")) return "opus";
    if (mimeType?.includes("aac")) return "aac";
    if (mimeType?.includes("flac")) return "flac";
    if (mimeType?.includes("pcm")) return "pcm";
    return "mp3";
}

export function generationReferenceUrls(context: { referenceImages: ReferenceImage[]; referenceVideos: Array<{ storageKey?: string; url?: string }>; referenceAudios?: Array<{ storageKey?: string; url?: string }> }) {
    return [
        ...context.referenceImages.map(referenceUrl).filter((url): url is string => Boolean(url)),
        ...context.referenceVideos.map((video) => video.storageKey || video.url).filter((url): url is string => Boolean(url)),
        ...(context.referenceAudios || []).map((audio) => audio.storageKey || audio.url).filter((url): url is string => Boolean(url)),
    ];
}

export async function resolveMetadataReferences(metadata: CanvasNodeMetadata) {
    if (metadata.generationType !== "edit") return [];
    if (!metadata.references?.length) return null;
    const references = await Promise.all(
        metadata.references.map(async (url, index) => {
            const dataUrl = url.startsWith("image:") ? await resolveImageUrl(url, "") : url;
            return dataUrl ? { id: `${index}`, name: `reference-${index}.png`, type: "image/png", dataUrl, storageKey: url.startsWith("image:") ? url : undefined } : null;
        }),
    );
    return references.every(Boolean) ? (references as ReferenceImage[]) : null;
}

export async function hydrateCanvasImages(nodes: CanvasNodeData[]) {
    return Promise.all(
        nodes.map(async (node) => {
            const metadata = node.metadata;
            const content = metadata?.content;
            if (node.type === CanvasNodeType.Video || node.type === CanvasNodeType.Audio) {
                const bridgeFile = node.type === CanvasNodeType.Video && content && bridgeVideoFile(content);
                if (bridgeFile && content && !metadata?.storageKey) {
                    try {
                        const job = await getJob(bridgeFile.jobId);
                        if (!job || job.status !== "succeeded" || (job.nodeId && job.nodeId !== node.id)) return node;
                        const source = verifiedVideoReference(job, bridgeFile.index);
                        if (metadata?.doubaoVideoSource && metadata.doubaoVideoSource.assetId !== source?.assetId) return node;
                        const video = await storeGeneratedVideo({ url: content, doubaoVideoSource: source });
                        return { ...node, metadata: { ...metadata, content: video.url, storageKey: video.storageKey, doubaoVideoSource: source } };
                    } catch {
                        return node;
                    }
                }
                if (metadata?.storageKey) {
                    const restored = await resolveMediaUrl(metadata.storageKey, content);
                    const source = metadata.doubaoVideoSource ?? (node.type === CanvasNodeType.Video && metadata.videoTaskProvider === "doubao" && metadata.videoTaskId
                        ? await restoreDoubaoSource(metadata.videoTaskId, metadata.storageKey)
                        : undefined);
                    return { ...node, metadata: { ...metadata, content: restored, doubaoVideoSource: source } };
                }
                if (content?.startsWith("data:")) {
                    const uploaded = await uploadMediaFile(content, node.type === CanvasNodeType.Video ? "video" : "audio");
                    return { ...node, metadata: { ...metadata, content: uploaded.url, storageKey: uploaded.storageKey, bytes: uploaded.bytes, mimeType: uploaded.mimeType } };
                }
                return node;
            }
            // 云端 payload 里 content 会被清空、只留 storageKey，这里按 key 重新解析
            if ((node.type !== CanvasNodeType.Image && node.type !== "lihuo:storyboard") || !metadata) return node;

            const images = await Promise.all(
                (metadata.images || []).map(async (image) => {
                    if (!image.content && !image.storageKey) return image;
                    if (!image.storageKey && image.content?.startsWith("data:image/")) {
                        const uploaded = await uploadImage(image.content);
                        void ensureImagePreview(uploaded.storageKey);
                        return { ...image, content: uploaded.url, storageKey: uploaded.storageKey, naturalWidth: uploaded.width, naturalHeight: uploaded.height, bytes: uploaded.bytes, mimeType: uploaded.mimeType };
                    }
                    void ensureImagePreview(image.storageKey);
                    return { ...image, content: await resolveImageUrl(image.storageKey, image.content) };
                }),
            );
            if (metadata.storageKey) {
                void ensureImagePreview(metadata.storageKey);
                return { ...node, metadata: { ...metadata, content: await resolveImageUrl(metadata.storageKey, content), images } };
            }
            if (content && content.startsWith("data:image/")) {
                return { ...node, metadata: { ...metadata, ...imageMetadata(await uploadImage(content)), images } };
            }
            const primary = images.find((image) => image.id === metadata.primaryImageId && (image.content || image.storageKey)) || images.find((image) => image.content || image.storageKey);
            if (primary && (!content || content.startsWith("blob:"))) {
                return {
                    ...node,
                    metadata: {
                        ...metadata,
                        content: primary.content,
                        storageKey: primary.storageKey,
                        naturalWidth: primary.naturalWidth || metadata.naturalWidth,
                        naturalHeight: primary.naturalHeight || metadata.naturalHeight,
                        bytes: primary.bytes || metadata.bytes,
                        mimeType: primary.mimeType || metadata.mimeType,
                        images,
                    },
                };
            }
            return { ...node, metadata: { ...metadata, images } };
        }),
    );
}

async function restoreDoubaoSource(taskId: string, storageKey: string) {
    try {
        const job = await getJob(taskId);
        if (!job || job.id !== taskId || !job.files.some((file) => file.videoSource?.upgradeSupported)) return;
        const blob = await getMediaBlob(storageKey);
        if (!blob) return;
        const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
        const assetId = `${taskId}:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
        const matches = job.files.filter((file) => file.videoSource?.assetId === assetId);
        if (matches.length === 1) return verifiedVideoReference(job, matches[0].index);
    } catch {
        // 无法证明来源时保留原视频，继续等用户从原账号核对。
    }
}

export async function hydrateAssistantImages(sessions: CanvasAssistantSession[]) {
    const hydrateItem = async <T extends { dataUrl?: string; storageKey?: string }>(item: T) => {
        if (item.storageKey) return { ...item, dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl) };
        if (item.dataUrl?.startsWith("data:image/")) {
            const image = await uploadImage(item.dataUrl);
            return { ...item, dataUrl: image.url, storageKey: image.storageKey };
        }
        return item;
    };
    return Promise.all(
        sessions.map(async (session) => ({
            ...session,
            messages: await Promise.all(
                session.messages.map(async (message) => ({
                    ...message,
                    references: await Promise.all((message.references || []).map(hydrateItem)),
                })),
            ),
        })),
    );
}

export function getGenerationCount(count: string) {
    return Math.max(1, Math.min(15, Math.floor(Math.abs(Number(count)) || 1)));
}

export function getInputSummary(inputs: NodeGenerationInput[]) {
    const resources = [...new Map(inputs.flatMap((input) => (input.type === "group" ? input.children : [input])).map((input) => [input.nodeId, input])).values()];
    return {
        textCount: resources.filter((input) => input.type === "text").length,
        imageCount: resources.filter((input) => input.type === "image").length,
        videoCount: resources.filter((input) => input.type === "video").length,
        audioCount: resources.filter((input) => input.type === "audio").length,
    };
}

export function buildGenerationConfig(config: AiConfig, node: CanvasNodeData | undefined, mode: CanvasNodeGenerationMode): AiConfig {
    const resolvedModel = resolveModelForCapability(config, node?.metadata?.model, mode);
    return {
        ...config,
        model: resolvedModel,
        // 节点上选的模型要同步到对应能力字段：video.ts 读 videoModel、image.ts 读 imageModel，
        // 不同步就会拿全局旧值去调用（例如视频节点选了豆包却走了 OpenAI 分支）。
        ...(mode === "video" ? { videoModel: resolvedModel } : {}),
        ...(mode === "image" ? { imageModel: resolvedModel } : {}),
        // 豆包账号：节点上选的优先，其次全局配置
        doubaoAccountId: String(node?.metadata?.doubaoAccountId || config.doubaoAccountId || ""),
        reasoningEffort: node?.metadata?.reasoningEffort || config.reasoningEffort || defaultConfig.reasoningEffort,
        quality: node?.metadata?.quality || config.quality || defaultConfig.quality,
        size: node?.metadata?.size || config.size || defaultConfig.size,
        background: node?.metadata?.background ?? config.background ?? defaultConfig.background,
        videoSeconds: node?.metadata?.seconds || config.videoSeconds || defaultConfig.videoSeconds,
        vquality: node?.metadata?.vquality || config.vquality || defaultConfig.vquality,
        videoGenerateAudio: node?.metadata?.generateAudio || config.videoGenerateAudio || defaultConfig.videoGenerateAudio,
        videoWatermark: node?.metadata?.watermark || config.videoWatermark || defaultConfig.videoWatermark,
        videoMode: node?.metadata?.videoMode || config.videoMode || defaultConfig.videoMode,
        audioVoice: node?.metadata?.audioVoice || config.audioVoice || defaultConfig.audioVoice,
        audioFormat: node?.metadata?.audioFormat || config.audioFormat || defaultConfig.audioFormat,
        audioSpeed: node?.metadata?.audioSpeed || config.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: node?.metadata?.audioInstructions || config.audioInstructions || defaultConfig.audioInstructions,
        count: String(node?.metadata?.count || (mode === "image" ? config.canvasImageCount || config.count : config.count) || defaultConfig.count),
    };
}

export function hasResumableVideoTask(node: CanvasNodeData) {
    return node.type === CanvasNodeType.Video && Boolean(node.metadata?.videoTaskId) && !node.metadata?.content;
}

export function resetInterruptedGeneration(nodes: CanvasNodeData[]) {
    return nodes.map((node) => {
        if (node.metadata?.status !== "loading" || hasResumableVideoTask(node)) return node;
        const images = node.metadata.images?.map((image) => (image.status === "loading" ? { ...image, status: "error" as const, errorDetails: i18n.t("canvas.generation.interrupted") } : image));
        const texts = node.metadata.texts?.map((text) => (text.status === "loading" ? { ...text, status: "error" as const, errorDetails: i18n.t("canvas.generation.interrupted") } : text));
        const hasOutput = Boolean(node.metadata.content) || Boolean(images?.some((image) => image.status === "success" || Boolean(image.content))) || Boolean(texts?.some((text) => text.status === "success" || Boolean(text.content)));
        return {
            ...node,
            metadata: {
                ...node.metadata,
                status: hasOutput ? ("success" as const) : ("error" as const),
                errorDetails: hasOutput ? undefined : i18n.t("canvas.generation.interrupted"),
                images,
                texts,
            },
        };
    });
}

export function isGenerationCanceled(error: unknown) {
    return error instanceof Error && (error.message === i18n.t("common.requestCanceled") || error.name === "AbortError");
}

export function findRetrySourceNode(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    const queue = connections.filter((connection) => connection.toNodeId === nodeId).map((connection) => connection.fromNodeId);
    const visited = new Set<string>();
    while (queue.length) {
        const id = queue.shift()!;
        if (visited.has(id)) continue;
        visited.add(id);
        const node = nodes.find((item) => item.id === id);
        if (node?.type === CanvasNodeType.Config) return node;
        connections.filter((connection) => connection.toNodeId === id).forEach((connection) => queue.push(connection.fromNodeId));
    }
    return null;
}

export function sourceNodeReferenceImages(node: CanvasNodeData | null) {
    if (!node || node.type !== CanvasNodeType.Image || !node.metadata?.content) return [];
    return [
        {
            id: node.id,
            name: `${node.title || node.id}.png`,
            type: node.metadata.mimeType || "image/png",
            dataUrl: node.metadata.content,
            storageKey: node.metadata.storageKey,
        },
    ];
}

export function isAudioFile(file: File) {
    return file.type.startsWith("audio/") || /\.(mp3|wav)$/i.test(file.name);
}

export function buildAngleLabel(params: CanvasImageAngleParams) {
    const horizontal = params.horizontalAngle === 0 ? i18n.t("canvas.generation.front") : params.horizontalAngle > 0 ? i18n.t("canvas.generation.rotateRight", { angle: params.horizontalAngle }) : i18n.t("canvas.generation.rotateLeft", { angle: Math.abs(params.horizontalAngle) });
    const pitch = params.pitchAngle === 0 ? i18n.t("canvas.generation.level") : params.pitchAngle > 0 ? i18n.t("canvas.generation.topDown", { angle: params.pitchAngle }) : i18n.t("canvas.generation.lowAngle", { angle: Math.abs(params.pitchAngle) });
    return i18n.t("canvas.generation.angleLabel", { horizontal, pitch, distance: params.cameraDistance.toFixed(1), lens: i18n.t(params.wideAngle ? "canvas.editors.wide" : "canvas.editors.standard") });
}

export function buildAnglePrompt(params: CanvasImageAngleParams) {
    return i18n.t("canvas.generation.anglePrompt", { angle: buildAngleLabel(params) });
}
