// 第五步配置工作台的纯逻辑层：模型/参数/范围/预检都不发请求、不创建任务。
// 所有判断只读项目、全局配置和已加载的账号状态；预检失败时 fail-closed。

import { audioFormatOptions, audioVoiceOptions, normalizeAudioFormatValue, normalizeAudioSpeedValue } from "@/lib/audio-generation";
import { builtinProviderName, builtinProviderOf, isDoubaoBuiltinModel } from "@/constants/doubao-builtin";
import { dramaModelParams, effectiveProjectConfig, projectModelOption, projectModelSelection } from "@/lib/studio/model-profile";
import { buildStoryboardHandoffGate, storyboardHandoffShotBlockers } from "@/lib/studio/stage4f-handoff";
import { latestPreviewForShot } from "@/lib/studio/storyboard-preview";
import { buildStudioVideoPlan, supportsLastFrame } from "@/lib/studio/video-plan";
import { resolveVideoParamSchema } from "@/stores/model-schema";
import { allChannels, decodeChannelModel, isAiConfigReady, modelCapabilityOf, modelOptionName, type AiConfig } from "@/stores/use-config-store";
import type { DoubaoAccount } from "@/services/api/doubao-bridge";
import type { StudioEpisode, StudioProject, StudioProjectSettings, StudioShot, StudioTaskStatus } from "@/types/studio";
import type {
    StudioStoryboardHandoff,
    StudioStoryboardHandoffGate,
} from "@/types/studio-production";

/**
 * Stage 5 是配置 / 预检阶段：即使所有预检通过，也不在前端提交真实视频或音频任务。
 * 后续启用正式生产时必须显式修改这个边界，而不是在页面里临时打开按钮。
 */
export const STAGE5_FORMAL_GENERATION_ENABLED = false;

export type Stage5Scope = "shot" | "selected" | "episode" | "episodes" | "series";
export type Stage5AudioKind = "dialogue" | "narration" | "sfx";

export type Stage5ShotTarget = { episode: StudioEpisode; shot: StudioShot };

export type Stage5CheckStatus = "pass" | "warn" | "block" | "unknown";
export type Stage5Check = {
    key: string;
    label: string;
    status: Stage5CheckStatus;
    message: string;
    blocking: boolean;
};

export type Stage5Preflight = {
    ready: boolean;
    checks: Stage5Check[];
    blockers: string[];
    warnings: string[];
    expectedCount: number;
    scopeLabel: string;
    checkedAt: string;
};

export type Stage5ReferenceCheck = {
    checked: boolean;
    ok: boolean;
    message: string;
};

export type Stage5ModelMeta = {
    option: string;
    modelName: string;
    channelId: string;
    channelName: string;
    provider: "builtin" | "channel";
    builtinProvider: "doubao" | "dola" | null;
    accountPool: string;
    registered: boolean;
    ready: boolean;
    apiFormat: string;
};

export type Stage5ParamField = {
    key: string;
    label: string;
    type: "select" | "number" | "slider" | "boolean" | "textarea";
    defaultValue: string | number | boolean;
    options?: { value: string; label: string }[];
    min?: number;
    max?: number;
    step?: number;
    group: string;
    description?: string;
    /** 模型 Schema 里对应的 AiConfig 字段；只有明确声明时才允许进入请求配置。 */
    configKey?: string;
};

export type Stage5ParamValue = string | number | boolean;

/** 只允许把第五步真实声明过的通用开关带进视频请求，避免页面参数和实际请求分叉。 */
export type Stage5VideoRequestOptions = {
    videoGenerateAudio?: string;
    videoWatermark?: string;
};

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

/** 4F handoff 冻结的配置字段；UI 只展示，不在这里修改或重写旧 handoff。 */
export const STAGE5_HANDOFF_FROZEN_NOTE = "正式交接会冻结项目模型、项目桥接账号、画幅 / 时长 / 画质、旁白音色、项目视觉风格，以及逐镜提示词、首尾帧和参考图。修改这些配置后必须回第四步重新生成并确认交接；本页不会静默重写旧 handoff，也不会自动把旧审核标成通过。";

export function stage5FrozenConfigChanges(project: StudioProject, handoff: StudioStoryboardHandoff | undefined): string[] {
    const generation = handoff?.generation;
    if (!generation || !generation.settings || !Object.keys(generation.settings).length) return [];
    const settings = project.settings as StudioProjectSettings;
    const changedSettings = Object.keys(HANDOFF_SETTING_LABELS)
        .filter((key) => String(generation.settings[key] ?? "") !== String((settings as unknown as Record<string, unknown>)[key] ?? ""))
        .map((key) => HANDOFF_SETTING_LABELS[key]);
    const changedVisual = Object.keys(HANDOFF_VISUAL_LABELS)
        .filter((key) => String(generation.visualStyle?.[key] ?? "") !== String((project.visualStyle as unknown as Record<string, unknown>)[key] ?? ""))
        .map((key) => HANDOFF_VISUAL_LABELS[key]);
    return [...changedSettings, ...changedVisual.map((label) => `视觉风格 · ${label}`)];
}

const nowIso = () => new Date().toISOString();

/* ------------------------------- 模型信息 ------------------------------- */

export function stage5ModelMeta(config: AiConfig, capability: "video" | "audio", option: string | undefined | null): Stage5ModelMeta {
    const value = (option ?? "").trim();
    const decoded = decodeChannelModel(value);
    const channel = allChannels(config).find((item) => (decoded ? item.id === decoded.channelId : item.models.some((model) => model.name === value)));
    const model = channel?.models.find((item) => item.name === (decoded?.model || value));
    const provider = builtinProviderOf(value);
    return {
        option: value,
        modelName: model?.name || modelOptionName(value) || value || "未选择",
        channelId: channel?.id ?? "",
        channelName: channel?.name ?? "未注册渠道",
        provider: provider ? "builtin" : "channel",
        builtinProvider: provider,
        accountPool: provider ? `${builtinProviderName(provider)}账号池` : "渠道凭证（不继承豆包账号池）",
        registered: Boolean(model) && modelCapabilityOf(config, value) === capability,
        ready: Boolean(value) && isAiConfigReady(config, value),
        apiFormat: channel?.apiFormat ?? "unknown",
    };
}

export function stage5ShotPreviewKey(shot: StudioShot, episode: StudioEpisode) {
    const preview = latestPreviewForShot({
        previews: episode.production?.storyboardPreviews,
        document: episode.production?.storyboard,
        snapshots: episode.production?.storyboardVersions ?? [],
        shotId: shot.id,
    });
    return preview?.storageKey || shot.imageRef || "";
}

export function stage5HandoffForEpisode(project: StudioProject, episode: StudioEpisode, unsavedReason?: string) {
    return buildStoryboardHandoffGate({ project, episode, unsavedReason });
}

/* ------------------------------- 生成范围 ------------------------------- */

export function stage5ScopeEpisodes(input: {
    project: StudioProject;
    currentEpisode: StudioEpisode;
    scope: Stage5Scope;
    selectedEpisodeIds?: string[];
}): StudioEpisode[] {
    if (input.scope === "series") return input.project.episodes;
    if (input.scope === "episodes") {
        return input.project.episodes.filter((episode) => (input.selectedEpisodeIds ?? []).includes(episode.id));
    }
    return [input.currentEpisode];
}

export function stage5ScopeTargets(input: {
    project: StudioProject;
    currentEpisode: StudioEpisode;
    scope: Stage5Scope;
    selectedEpisodeIds?: string[];
    selectedShotIds?: string[];
    currentShotId?: string;
}): Stage5ShotTarget[] {
    const episodes = stage5ScopeEpisodes(input);
    if (input.scope === "shot") {
        const shot = input.currentEpisode.shots.find((item) => item.id === input.currentShotId);
        return shot ? [{ episode: input.currentEpisode, shot }] : [];
    }
    if (input.scope === "selected") {
        return input.currentEpisode.shots
            .filter((shot) => (input.selectedShotIds ?? []).includes(shot.id))
            .map((shot) => ({ episode: input.currentEpisode, shot }));
    }
    if (input.scope === "episode") {
        return input.currentEpisode.shots.map((shot) => ({ episode: input.currentEpisode, shot }));
    }
    return episodes.flatMap((episode) => episode.shots.map((shot) => ({ episode, shot })));
}

export function stage5ScopeLabel(input: {
    project: StudioProject;
    currentEpisode: StudioEpisode;
    scope: Stage5Scope;
    count: number;
    episodeCount?: number;
}) {
    if (input.scope === "shot") return `单镜头 · ${input.count} 镜`;
    if (input.scope === "selected") return `选中镜头 · ${input.count} 镜`;
    if (input.scope === "episode") return `整集 · ${input.currentEpisode.title} · ${input.count} 镜`;
    if (input.scope === "episodes") return `选中集 · ${input.episodeCount ?? 0} 集 · ${input.count} 镜`;
    return `全剧 · ${input.project.episodes.length} 集 · ${input.count} 镜`;
}

/* ------------------------------- 视频参数 ------------------------------- */

const VIDEO_RATIO_LABELS: Record<string, string> = {
    auto: "自动",
    "1:1": "1:1（方形）",
    "3:4": "3:4（竖版）",
    "4:3": "4:3（横版）",
    "16:9": "16:9（横屏）",
    "9:16": "9:16（竖屏）",
    "21:9": "21:9（宽银幕）",
};

function ratioLabel(value: string) {
    return VIDEO_RATIO_LABELS[value] || value;
}

export function stage5VideoParamFields(model: string | undefined): Stage5ParamField[] {
    // 只展示模型 Schema 真正声明的字段；通用渠道没有比例 / 时长声明时，不补造这两项。
    if (!model?.trim()) return [];
    const schema = resolveVideoParamSchema(model);
    const fields: Stage5ParamField[] = [];
    for (const field of schema) {
        if (field.type === "group") continue;
        if (field.key === "ratio" || field.key === "aspect_ratio" || field.configKey === "size") {
            const options = (field.options ?? []).map((option) => ({
                value: option.value === "自动" ? "auto" : option.value,
                label: option.value === "自动" ? "自动" : option.label || ratioLabel(option.value),
            }));
            fields.push({
                key: "ratio",
                label: field.label || "画面比例",
                type: "select",
                defaultValue: normalizeRatioDefault(field.defaultValue, options),
                options,
                group: "画面",
                configKey: field.configKey,
                description: "选项来自当前模型声明的比例参数；换模型不会沿用旧模型的比例。",
            });
            continue;
        }
        if (field.configKey === "videoSeconds" || field.key === "duration") {
            const min = field.min ?? 1;
            const max = field.max ?? 15;
            const fallback = Number(field.defaultValue ?? Math.min(max, Math.max(min, 6)));
            fields.push({
                key: "duration",
                label: "单镜时长（秒）",
                type: "slider",
                defaultValue: Number.isFinite(fallback) ? Math.max(min, Math.min(max, fallback)) : min,
                min,
                max,
                step: field.step ?? 1,
                group: "画面",
                configKey: field.configKey,
                description: `当前模型支持 ${min}–${max}s。`,
            });
            continue;
        }
        if (field.type === "boolean") {
            fields.push({
                key: field.key,
                label: field.label,
                type: "boolean",
                defaultValue: Boolean(field.defaultValue),
                group: "高级参数",
                configKey: field.configKey,
                description: field.description || "模型 Schema 明确声明时才提交。",
            });
            continue;
        }
        if (field.type === "select") {
            fields.push({
                key: field.key,
                label: field.label,
                type: "select",
                defaultValue: String(field.defaultValue ?? field.options?.[0]?.value ?? ""),
                options: field.options,
                group: field.group === "更多参数" ? "高级参数" : field.group || "画面",
                configKey: field.configKey,
                description: field.description,
            });
            continue;
        }
        if (field.type === "number" || field.type === "slider") {
            fields.push({
                key: field.key,
                label: field.label,
                type: field.type,
                defaultValue: Number(field.defaultValue ?? field.min ?? 0),
                min: field.min,
                max: field.max,
                step: field.step,
                group: field.group === "更多参数" ? "高级参数" : field.group || "画面",
                configKey: field.configKey,
                description: field.description,
            });
            continue;
        }
        fields.push({
            key: field.key,
            label: field.label,
            type: "textarea",
            defaultValue: String(field.defaultValue ?? ""),
            group: field.group === "更多参数" ? "高级参数" : field.group || "高级参数",
            configKey: field.configKey,
            description: field.description,
        });
    }
    return fields;
}

function normalizeRatioDefault(value: unknown, options: { value: string; label: string }[]) {
    const text = String(value ?? "auto");
    const normalized = text === "自动" ? "auto" : text;
    return options.some((option) => option.value === normalized) ? normalized : options[0]?.value ?? "auto";
}

export function stage5VideoParamValues(project: StudioProject, option: string, fields: Stage5ParamField[]) {
    const selection = projectModelSelection(project, "video");
    const decoded = selection ? null : decodeChannelModel(option);
    const modelSelection = selection ?? (decoded ? { channelId: decoded.channelId, modelId: decoded.model } : null);
    const stored = modelSelection ? dramaModelParams(project.modelProfiles, "video", modelSelection) : {};
    const values: Record<string, Stage5ParamValue> = {};
    for (const field of fields) {
        const raw = stored[field.key];
        values[field.key] = compatibleStoredValue(field, raw) ?? field.defaultValue;
    }
    return values;
}

/**
 * ready handoff 的正式参数以 4F 快照为准；页面显示 frozen 值，和实际请求计划使用同一份
 * settings/modelParams。没有 ready handoff 时才读取项目 modelProfiles 的配置值。
 */
export function stage5VideoEffectiveParamValues(input: {
    project: StudioProject;
    option: string;
    fields: Stage5ParamField[];
    shot?: StudioShot;
    handoff?: StudioStoryboardHandoff;
}) {
    const values = stage5VideoParamValues(input.project, input.option, input.fields);
    const generation = input.shot && input.handoff ? input.handoff.generation?.shots?.[input.shot.id] : undefined;
    if (!generation) return values;
    if (hasVideoRatioField(input.fields) && generation.modelParams.videoRatio) {
        values.ratio = generation.modelParams.videoRatio;
    }
    if (hasVideoDurationField(input.fields) && generation.modelParams.videoSeconds) {
        const seconds = Number(generation.modelParams.videoSeconds);
        if (Number.isFinite(seconds)) values.duration = seconds;
    }
    return values;
}

/** 只映射模型 Schema 明确声明的通用开关；没有声明的字段不进入 AiConfig。 */
export function stage5VideoRequestOptions(fields: Stage5ParamField[], values: Record<string, Stage5ParamValue>): Stage5VideoRequestOptions {
    const options: Stage5VideoRequestOptions = {};
    const audioField = fields.find((field) => field.key === "generate_audio" || field.configKey === "videoGenerateAudio");
    const audioValue = audioField ? values[audioField.key] : undefined;
    if (audioField && typeof audioValue === "boolean") options.videoGenerateAudio = String(audioValue);
    const watermarkField = fields.find((field) => field.key === "watermark" || field.configKey === "videoWatermark");
    const watermarkValue = watermarkField ? values[watermarkField.key] : undefined;
    if (watermarkField && typeof watermarkValue === "boolean") options.videoWatermark = String(watermarkValue);
    return options;
}


function compatibleStoredValue(field: Stage5ParamField, raw: unknown): Stage5ParamValue | undefined {
    if (field.type === "boolean") return typeof raw === "boolean" ? raw : undefined;
    if (field.type === "number" || field.type === "slider") return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
    if (field.type === "select" || field.type === "textarea") return typeof raw === "string" ? raw : undefined;
    return undefined;
}

function hasVideoRatioField(fields: Stage5ParamField[]) {
    return fields.some((field) => field.key === "ratio");
}

function hasVideoDurationField(fields: Stage5ParamField[]) {
    return fields.some((field) => field.key === "duration");
}

function videoConfigShot(shot: StudioShot, values: Record<string, Stage5ParamValue>, fields: Stage5ParamField[]): StudioShot {
    const ratioValue = String(values.ratio ?? "auto");
    const durationValue = values.duration;
    return {
        ...shot,
        // 第五步只把当前模型 Schema 声明的参数交给计划；旧模型的画质 / 比例不会自动透传。
        videoRatio: hasVideoRatioField(fields) ? (ratioValue === "auto" ? "自动" : ratioValue) : "自动",
        videoSeconds: hasVideoDurationField(fields) && durationValue !== undefined ? String(durationValue) : "自动",
        videoQuality: "自动",
    };
}

function handoffShotFor(handoff: StudioStoryboardHandoff | undefined, shot: StudioShot): { shot: StudioShot; prompt?: string; frozen: boolean } {
    const approved = handoff?.shots.find((item) => item.shotId === shot.id);
    const generation = handoff?.generation?.shots?.[shot.id];
    if (!approved || !generation) return { shot, frozen: false };
    return {
        shot: {
            ...shot,
            seconds: approved.duration,
            videoSeconds: generation.modelParams.videoSeconds || String(approved.duration),
            videoRatio: generation.modelParams.videoRatio || shot.videoRatio,
            videoQuality: generation.modelParams.videoQuality || shot.videoQuality,
            imageRef: generation.firstFrameRef,
            videoLastFrameRef: generation.lastFrameRef || undefined,
        },
        prompt: generation.prompt,
        frozen: true,
    };
}

export function stage5VideoPlanForShot(input: {
    project: StudioProject;
    episode: StudioEpisode;
    shot: StudioShot;
    model: string;
    values: Record<string, Stage5ParamValue>;
    fields: Stage5ParamField[];
    handoff?: StudioStoryboardHandoff;
}) {
    const frozen = handoffShotFor(input.handoff, input.shot);
    // 有效交接优先使用冻结的首帧、尾帧、时长、比例和提示词；模型参数仍按当前配置单独校验。
    const plannedShot = frozen.frozen ? frozen.shot : videoConfigShot(frozen.shot, input.values, input.fields);
    return buildStudioVideoPlan({
        project: input.project,
        episode: input.episode,
        shot: plannedShot,
        model: input.model,
        promptOverride: frozen.prompt,
    });
}

export function stage5VideoPreviewPlan(input: {
    project: StudioProject;
    episode: StudioEpisode;
    shot: StudioShot;
    model: string;
    values: Record<string, Stage5ParamValue>;
    fields: Stage5ParamField[];
    handoff?: StudioStoryboardHandoff;
}) {
    return stage5VideoPlanForShot(input);
}

export function stage5VideoParamSummary(input: {
    model: string;
    values: Record<string, Stage5ParamValue>;
    fields: Stage5ParamField[];
    referenceCount: number;
}) {
    const parts: string[] = [stage5ModelMetaValue(input.model)];
    for (const field of input.fields) {
        const value = input.values[field.key];
        if (field.key === "ratio") parts.push(`比例 ${value === "auto" ? "自动" : String(value)}`);
        else if (field.key === "duration") parts.push(`时长 ${value}s`);
        else if (typeof value === "boolean") parts.push(`${field.label}${value ? "开" : "关"}`);
        else if (value !== "") parts.push(`${field.label} ${value}`);
    }
    parts.push(`参考图 ${input.referenceCount} 张`);
    return parts.join(" · ");
}

function stage5ModelMetaValue(option: string) {
    return option ? modelOptionName(option) : "未选择模型";
}

/* ------------------------------- 声音参数 ------------------------------- */

export function stage5AudioParamFields(meta: Stage5ModelMeta): Stage5ParamField[] {
    if (!meta.registered || meta.apiFormat === "gemini") return [];
    return [
        { key: "audioFormat", label: "音频格式", type: "select", defaultValue: "mp3", options: audioFormatOptions, group: "音频", description: "进入音频请求的 response_format。" },
        { key: "audioSpeed", label: "语速", type: "number", defaultValue: 1, min: 0.25, max: 4, step: 0.05, group: "音频", description: "0.25–4 倍速，按音频适配器真实字段提交。" },
        { key: "audioInstructions", label: "发音指令", type: "textarea", defaultValue: "", group: "高级参数", description: "可选；适配器支持时进入 instructions 字段。" },
    ];
}

export function stage5AudioParamValues(project: StudioProject, option: string, fields: Stage5ParamField[]) {
    const selection = projectModelSelection(project, "audio");
    const decoded = selection ? null : decodeChannelModel(option);
    const modelSelection = selection ?? (decoded ? { channelId: decoded.channelId, modelId: decoded.model } : null);
    const stored = modelSelection ? dramaModelParams(project.modelProfiles, "audio", modelSelection) : {};
    const values: Record<string, Stage5ParamValue> = {};
    for (const field of fields) {
        const raw = stored[field.key];
        values[field.key] = compatibleStoredValue(field, raw) ?? field.defaultValue;
    }
    return values;
}

export function stage5AudioParamSummary(fields: Stage5ParamField[], values: Record<string, Stage5ParamValue>) {
    return fields
        .filter((field) => values[field.key] !== undefined && values[field.key] !== "")
        .map((field) => {
            if (field.key === "audioFormat") return `格式 ${values[field.key]}`;
            if (field.key === "audioSpeed") return `语速 ${values[field.key]}x`;
            if (field.key === "audioInstructions") return "含发音指令";
            return `${field.label} ${values[field.key]}`;
        })
        .join(" · ") || "当前模型未声明可配置音频参数";
}

/* ------------------------------- 预检基础 ------------------------------- */

function check(key: string, label: string, status: Stage5CheckStatus, message: string, blocking = status === "block"): Stage5Check {
    return { key, label, status, message, blocking };
}

function gateSummary(gates: { episode: StudioEpisode; gate: StudioStoryboardHandoffGate }[]) {
    const notReady = gates.filter(({ gate }) => gate.status !== "ready");
    if (notReady.length) {
        const first = notReady[0];
        return {
            ready: false,
            message: `${notReady.length} 集没有有效交接：第 ${first.episode.no} 集 ${first.gate.reasons[0] ?? first.gate.status}`,
            first,
        };
    }
    return { ready: true, message: "", first: undefined };
}

function handoffChecks(input: {
    project: StudioProject;
    episodes: StudioEpisode[];
    unsavedReason?: string;
}) {
    const gates = input.episodes.map((episode) => ({ episode, gate: stage5HandoffForEpisode(input.project, episode, input.unsavedReason) }));
    const summary = gateSummary(gates);
    return { gates, summary };
}

function reviewCheck(gates: { episode: StudioEpisode; gate: StudioStoryboardHandoffGate }[]): Stage5Check {
    if (!gates.length) return check("review", "审核状态", "block", "当前范围没有分集");
    const bad = gates.find(({ gate }) => gate.status !== "ready" || gate.finalStatus?.status !== "ready" || !gate.finalStatus || gate.finalStatus.counts.approved !== gate.finalStatus.counts.total);
    if (bad) {
        const status = bad.gate.finalStatus;
        return check(
            "review",
            "审核是否通过",
            "block",
            status
                ? `正式 v${status.storyboardVersion} 已通过 ${status.counts.approved}/${status.counts.total}；待审 ${status.counts.pending} / 需修改 ${status.counts.needsRevision} / 驳回 ${status.counts.rejected}。`
                : `第 ${bad.episode.no} 集缺少正式审核记录。`,
        );
    }
    const status = gates[0].gate.finalStatus!;
    return check("review", "审核是否通过", "pass", `正式 v${status.storyboardVersion} 全部 ${status.counts.approved} 镜已审核通过。`);
}

function continuityCheck(gates: { episode: StudioEpisode; gate: StudioStoryboardHandoffGate }[]): Stage5Check {
    const bad = gates.find(({ gate }) => {
        if (gate.status !== "ready") return true;
        const current = gate.finalStatus?.checks.find((item) => item.code === "continuity_current");
        const latest = gate.handoff?.continuity?.latestRun;
        return !current || !latest || latest.storyboardVersion !== (gate.finalStatus?.storyboardVersion ?? -1) || latest.counts.error > 0;
    });
    if (bad) {
        const latest = bad.gate.handoff?.continuity?.latestRun;
        return check(
            "continuity",
            "连续性检查是否有效",
            "block",
            latest
                ? `第 ${bad.episode.no} 集连续性检查不是当前版本或仍有 ${latest.counts.error} 个 Error。`
                : `第 ${bad.episode.no} 集缺少当前正式分镜版本的连续性检查。`,
        );
    }
    const latest = gates[0].gate.handoff?.continuity?.latestRun;
    return check("continuity", "连续性检查是否有效", "pass", latest ? `当前版本已检查 ${latest.checkedPairs} 对，Error ${latest.counts.error}。` : "当前版本连续性检查有效。");
}

function versionCheck(gates: { episode: StudioEpisode; gate: StudioStoryboardHandoffGate }[]): Stage5Check {
    if (!gates.length) return check("handoff_version", "分镜版本一致", "block", "当前范围没有分集");
    const bad = gates.find(({ gate }) => gate.status !== "ready" || !gate.handoff || !gate.finalStatus || gate.handoff.storyboardVersion !== gate.finalStatus.storyboardVersion);
    if (bad) {
        return check(
            "handoff_version",
            "分镜版本一致",
            "block",
            bad.gate.status === "legacy_readonly"
                ? "旧项目没有正式分镜版本，不能走正式交接。"
                : `第 ${bad.episode.no} 集交接与当前正式分镜版本不一致。`,
        );
    }
    return check("handoff_version", "分镜版本一致", "pass", `交接 v${gates[0].gate.handoff?.storyboardVersion} 与当前正式分镜一致。`);
}

function scopeCheck(expectedCount: number, label: string, what = "镜头"): Stage5Check {
    if (expectedCount < 1) return check("scope", "预计生成数量", "block", `${label} 中没有可配置的${what}。`);
    return check("scope", "预计生成数量", "pass", `${label}，预计 ${expectedCount} 个${what}。`);
}

/* ------------------------------- 视频预检 ------------------------------- */

export function buildStage5VideoPreflight(input: {
    project: StudioProject;
    currentEpisode: StudioEpisode;
    config: AiConfig;
    scope: Stage5Scope;
    selectedEpisodeIds?: string[];
    selectedShotIds?: string[];
    currentShotId?: string;
    accounts: DoubaoAccount[];
    unsavedReason?: string;
    referenceCheck?: Stage5ReferenceCheck;
}): Stage5Preflight {
    const targets = stage5ScopeTargets(input);
    const episodes = stage5ScopeEpisodes(input);
    const scopeLabel = stage5ScopeLabel({ ...input, count: targets.length, episodeCount: episodes.length });
    const checks: Stage5Check[] = [];
    const warnings: string[] = [];

    const option = projectModelOption(input.project, "video", input.config);
    // 渠道就绪按项目副本判断：项目选了内置豆包 / Dola 时，不能因为全局是 cloud 模式
    // 就把项目内可用的桥接模型判成“未配置端点”；账号仍由项目绑定单独检查。
    const modelConfig = effectiveProjectConfig(input.project, "video", input.config);
    const meta = stage5ModelMeta(modelConfig, "video", option);
    if (!option) checks.push(check("model", "模型是否已接入", "block", "项目还没有选择视频模型。"));
    else if (!meta.registered) checks.push(check("model", "模型是否已接入", "block", `模型 ${meta.modelName} 不在当前已注册的视频模型列表中。`));
    else checks.push(check("model", "模型是否已接入", "pass", `${meta.modelName} · ${meta.channelName} · 已注册。`));
    checks.push(meta.ready
        ? check("channel", "渠道是否可用", "pass", `${meta.channelName} 的本地配置已就绪。`)
        : check("channel", "渠道是否可用", "block", `${meta.channelName || "渠道"} 缺少可用端点或凭证。`));

    const fields = stage5VideoParamFields(option);
    const values = stage5VideoParamValues(input.project, option, fields);

    checks.push(scopeCheck(targets.length, scopeLabel));

    const handoff = handoffChecks({ project: input.project, episodes, unsavedReason: input.unsavedReason });
    checks.push(
        handoff.summary.ready
            ? check("handoff", "正式交接是否有效", "pass", `${episodes.length} 集均有当前正式交接。`)
            : check("handoff", "正式交接是否有效", "block", handoff.summary.message),
    );
    checks.push(versionCheck(handoff.gates));
    checks.push(continuityCheck(handoff.gates));

    // 账号：只读项目绑定，不继承全局，不自动换号；镜头级覆盖不一致时直接拦下。
    if (meta.provider === "builtin") {
        const projectAccountId = input.project.settings.videoAccountId || "";
        const shotOverrides = [...new Set(targets.map(({ shot }) => shot.videoAccountId || "").filter(Boolean))];
        const account = projectAccountId ? input.accounts.find((item) => item.id === projectAccountId) : undefined;
        if (!projectAccountId) {
            checks.push(check("account", "项目账号是否已绑定", "block", `项目还没有绑定${meta.accountPool}账号；不会继承全局账号或自动换号。`));
            checks.push(check("login", "登录状态", "block", "未绑定账号，无法确认登录状态。"));
            checks.push(check("quota", "额度状态", "block", "未绑定账号，无法确认额度。"));
        } else if (shotOverrides.some((id) => id !== projectAccountId)) {
            checks.push(check("account", "项目账号是否已绑定", "block", "部分镜头存在独立的账号覆盖，当前第五步只允许项目绑定账号；请先清理镜头级覆盖。"));
            checks.push(check("login", "登录状态", "block", "镜头账号覆盖与项目账号不一致。"));
            checks.push(check("quota", "额度状态", "block", "镜头账号覆盖与项目账号不一致。"));
        } else if (!account) {
            checks.push(check("account", "项目账号是否已绑定", "block", `项目绑定的账号 ${projectAccountId} 不在${meta.accountPool}中。`));
            checks.push(check("login", "登录状态", "block", "账号不存在，无法确认登录状态。"));
            checks.push(check("quota", "额度状态", "block", "账号不存在，无法确认额度。"));
        } else {
            if (!account.provider) {
                checks.push(check("account", "项目账号是否已绑定", "block", `账号「${account.name}」缺少站点归属，无法确认属于${meta.accountPool}；未确认前不视为可用。`));
            } else if (account.provider !== meta.builtinProvider) {
                checks.push(check("account", "项目账号是否已绑定", "block", `账号「${account.name}」属于 ${builtinProviderName(account.provider)}，与当前模型的 ${builtinProviderName(meta.builtinProvider)} 账号池不一致。`));
            } else {
                checks.push(check("account", "项目账号是否已绑定", "pass", `${account.name} · 项目绑定 · 不继承全局。`));
            }
            if (account.state.loggedIn === true) checks.push(check("login", "登录状态", "pass", `${account.name} 已登录。`));
            else if (account.state.loggedIn === false) checks.push(check("login", "登录状态", "block", `${account.name} 未登录；不会自动切换到其他账号。`));
            else checks.push(check("login", "登录状态", "block", `${account.name} 的登录状态未知；未确认前不视为可用。`));
            const quotaBlocks = [...(account.state.quotaBlocks ?? []), ...(account.state.quotaBlock ? [account.state.quotaBlock] : [])];
            const videoQuota = quotaBlocks.find((item) => /video|视频/i.test(item.capability ?? ""));
            if (videoQuota) {
                checks.push(check("quota", "额度状态", "block", `账号额度受限：${videoQuota.message}`));
            } else {
                checks.push(check("quota", "额度状态", "warn", "额度状态未知：桥接未提供余额查询；本页不会把未知显示成充足。"));
                warnings.push("额度状态未知，正式生产前需要在账号后台人工确认。");
            }
        }
    } else {
        checks.push(check("account", "项目账号是否已绑定", "pass", "渠道模型使用渠道凭证，不读取豆包 / Dola 账号池。"));
        checks.push(check("login", "登录状态", "pass", "渠道模型没有浏览器登录态。"));
        checks.push(check("quota", "额度状态", "pass", "渠道模型由对应服务结算，本页不伪造额度。"));
    }

    // 参数：逐镜构造计划；没有交接时也按当前镜头做配置预检，但交接项仍会阻断。
    let paramBlocked = "";
    let warningsFromPlan: string[] = [];
    for (const target of targets) {
        const gate = handoff.gates.find((item) => item.episode.id === target.episode.id)?.gate;
        const approvedHandoff = gate?.status === "ready" ? gate.handoff : undefined;
        if (approvedHandoff) {
            const shotBlockers = storyboardHandoffShotBlockers(approvedHandoff, target.shot.id, target.shot);
            if (shotBlockers.length) {
                paramBlocked = `镜 ${target.shot.no}：${shotBlockers.join(" / ")}`;
                break;
            }
        }
        const plan = stage5VideoPlanForShot({
            project: input.project,
            episode: target.episode,
            shot: target.shot,
            model: option,
            values,
            fields,
            handoff: approvedHandoff,
        });
        if (plan.blocked) {
            paramBlocked = `镜 ${target.shot.no}：${plan.blocked}`;
            break;
        }
        warningsFromPlan.push(...plan.warnings.map((warning) => `镜 ${target.shot.no}：${warning}`));
    }
    checks.push(
        !targets.length
            ? check("params", "参数是否有效", "block", `${scopeLabel} 中没有可配置的镜头参数。`)
            : paramBlocked
                ? check("params", "参数是否有效", "block", paramBlocked)
                : check("params", "参数是否有效", "pass", `${targets.length} 镜的模型参数按当前接口声明校验通过。`),
    );
    warnings.push(...warningsFromPlan);

    const missingAssets = targets.flatMap(({ shot }) => shot.assetIds.filter((assetId) => !input.project.assets.some((asset) => asset.id === assetId)).map((assetId) => `镜 ${shot.no} 资产 ${assetId}`));
    checks.push(missingAssets.length
        ? check("assets", "资产引用是否有效", "block", `缺少资产引用：${missingAssets.slice(0, 3).join(" / ")}${missingAssets.length > 3 ? ` 等 ${missingAssets.length} 项` : ""}`)
        : check("assets", "资产引用是否有效", "pass", "镜头关联的资产都在项目资产库中。"));

    const referenceCheck = input.referenceCheck;
    if (!referenceCheck?.checked) {
        checks.push(check("references", "参考图是否可访问", "block", "尚未检查正式首帧 / 尾帧的可访问性。"));
    } else if (!referenceCheck.ok) {
        checks.push(check("references", "参考图是否可访问", "block", referenceCheck.message));
    } else {
        checks.push(check("references", "参考图是否可访问", "pass", referenceCheck.message));
    }

    checks.push(reviewCheck(handoff.gates));

    const blockers = checks.filter((item) => item.blocking).map((item) => item.message);
    const ready = blockers.length === 0;
    return {
        ready,
        checks,
        blockers,
        warnings: [...new Set(warnings)],
        expectedCount: targets.length,
        scopeLabel,
        checkedAt: nowIso(),
    };
}

export async function runStage5VideoPreflight(input: {
    project: StudioProject;
    currentEpisode: StudioEpisode;
    config: AiConfig;
    scope: Stage5Scope;
    selectedEpisodeIds?: string[];
    selectedShotIds?: string[];
    currentShotId?: string;
    accounts: DoubaoAccount[];
    unsavedReason?: string;
    resolveMedia?: (key: string) => Promise<string>;
}): Promise<Stage5Preflight> {
    const option = projectModelOption(input.project, "video", input.config);
    const targets = stage5ScopeTargets(input);
    const keys = [...new Set(targets.flatMap(({ episode, shot }) => {
        const gate = stage5HandoffForEpisode(input.project, episode, input.unsavedReason);
        const generation = gate.status === "ready" ? gate.handoff?.generation?.shots?.[shot.id] : undefined;
        const first = generation?.firstFrameRef ?? shot.imageRef;
        const last = generation?.lastFrameRef ?? shot.videoLastFrameRef;
        const values = [
            ...(generation?.referenceRefs ?? []),
            first,
            ...(last && supportsLastFrame(option) ? [last] : []),
        ];
        return values.filter((value): value is string => Boolean(value));
    }))];
    let referenceCheck: Stage5ReferenceCheck = { checked: false, ok: false, message: "尚未检查参考图。" };
    if (input.resolveMedia) {
        if (!keys.length) referenceCheck = { checked: true, ok: false, message: "当前范围没有可访问的正式首帧。" };
        else {
            try {
                const urls = await Promise.all(keys.map((key) => input.resolveMedia!(key).catch(() => "")));
                const missing = keys.filter((_, index) => !urls[index]);
                referenceCheck = { checked: true, ok: missing.length === 0, message: missing.length ? `无法读取 ${missing.length} 张参考图：${missing.slice(0, 2).join(" / ")}` : `${keys.length} 张参考图均可访问。` };
            } catch (error) {
                referenceCheck = { checked: true, ok: false, message: error instanceof Error ? error.message : "参考图读取失败。" };
            }
        }
    }
    return buildStage5VideoPreflight({ ...input, referenceCheck });
}

/* ------------------------------- 音频预检 ------------------------------- */

function audioTargets(input: {
    project: StudioProject;
    currentEpisode: StudioEpisode;
    scope: Stage5Scope;
    selectedEpisodeIds?: string[];
    selectedShotIds?: string[];
    currentShotId?: string;
    kind: Stage5AudioKind;
}) {
    const targets = stage5ScopeTargets(input);
    if (input.kind === "dialogue") return targets.filter(({ shot }) => shot.line.trim() || shot.speaker.trim());
    if (input.kind === "narration") return targets.filter(({ shot }) => shot.narration.trim());
    return targets.filter(({ shot }) => shot.sfx.trim() || shot.ambience.trim() || shot.sfxRef);
}

function audioTextStatus(input: {
    project: StudioProject;
    target: Stage5ShotTarget;
    kind: Stage5AudioKind;
    gate?: StudioStoryboardHandoffGate;
}) {
    const { project, target, kind } = input;
    const approved = input.gate?.status === "ready" ? input.gate.handoff?.shots.find((item) => item.shotId === target.shot.id) : undefined;
    if (kind === "dialogue") {
        if (approved) {
            if (approved.dialogue.length !== 1) return { ok: false, message: approved.dialogue.length ? "镜头包含多条对白，当前不能一键生成。" : "正式交接中没有对白。" };
            const line = approved.dialogue[0];
            if (!line.text.trim()) return { ok: false, message: "台词为空。" };
            const character = project.assets.find((asset) => asset.kind === "character" && (asset.id === line.characterId || asset.name === line.speaker));
            if (!character) return { ok: false, message: `说话人「${line.speaker}」没有人物资产。` };
            if (!character.voiceId) return { ok: false, message: `角色「${character.name}」没有绑定音色。` };
            return { ok: true, message: `${character.name} · ${audioVoiceLabel(character.voiceId)}` };
        }
        if (!target.shot.line.trim()) return { ok: false, message: "镜头没有台词。" };
        if (!target.shot.speaker.trim()) return { ok: false, message: "台词缺少说话人。" };
        const character = project.assets.find((asset) => asset.kind === "character" && asset.name === target.shot.speaker);
        if (!character) return { ok: false, message: `说话人「${target.shot.speaker}」没有人物资产。` };
        if (!character.voiceId) return { ok: false, message: `角色「${character.name}」没有绑定音色。` };
        return { ok: true, message: `${character.name} · ${audioVoiceLabel(character.voiceId)}` };
    }
    if (kind === "narration") {
        const text = approved ? approved.voiceOver.trim() : target.shot.narration.trim();
        if (!text) return { ok: false, message: "没有旁白文本。" };
        if (!project.settings.narratorVoice) return { ok: false, message: "项目还没有绑定旁白音色。" };
        return { ok: true, message: `旁白音色 · ${audioVoiceLabel(project.settings.narratorVoice)}` };
    }
    if (!target.shot.sfx.trim() && !target.shot.ambience.trim() && !target.shot.sfxRef) return { ok: false, message: "还没有音效需求。" };
    return { ok: false, message: "音效生成模型尚未接入，本阶段只支持导入音效，不能伪造生成状态。" };
}

function audioVoiceLabel(value: string) {
    return audioVoiceOptions.find((item) => item.value === value)?.label || value;
}

/** 任务列表只解释状态边界；unknown / interrupted 不触发任何自动重试或续查。 */
export function stage5TaskBoundaryNote(input: {
    status: StudioTaskStatus;
    hasRemote?: boolean;
    remoteConfirmed?: boolean;
    cancelMethod?: string;
}) {
    if (input.status === "unknown" && !input.hasRemote) return "远端提交结果未知，且没有远端任务 ID；需要人工确认后才能决定下一步，不会自动重试。";
    if (input.status === "unknown") return "远端结果未知：不会自动重试；可在任务列表使用「核对远端」查询原任务。";
    if (input.status === "failed_before_remote") return "本地提交前失败：没有创建远端任务，也没有远端任务 ID；不会冒充远端失败。";
    if (input.status === "result_invalid") return "远端任务成功但结果与本次请求不一致（画幅 / 时长 / 身份）：不会写入正式分镜，也不会自动重试；请核对后显式重新生成。";
    if (input.status === "interrupted") return "页面刷新后本地等待中断；这不等于远端任务未提交。";
    if (input.status === "cancelling" && !input.remoteConfirmed) return "本地已停止等待，远端尚未确认取消；不能当作远端取消成功。";
    if (input.status === "cancelled" && input.cancelMethod === "local_abort") return "本地已停止等待；远端任务是否仍运行需要人工核对。";
    return "";
}

function audioAccountChecks(input: {
    meta: Stage5ModelMeta;
    accountId: string;
    accounts: DoubaoAccount[];
    warnings: string[];
}): Stage5Check[] {
    const checks: Stage5Check[] = [];
    if (input.meta.provider !== "builtin") {
        checks.push(check("account", "项目账号是否已绑定", "pass", "渠道模型使用渠道凭证，不读取豆包 / Dola 账号池。"));
        checks.push(check("login", "登录状态", "pass", "渠道模型没有浏览器登录态。"));
        checks.push(check("quota", "额度状态", "pass", "渠道模型由对应服务结算，本页不伪造额度。"));
        return checks;
    }
    const account = input.accountId ? input.accounts.find((item) => item.id === input.accountId) : undefined;
    if (!input.accountId) {
        checks.push(check("account", "项目账号是否已绑定", "block", `项目还没有绑定${input.meta.accountPool}账号；不会继承全局账号或自动换号。`));
        checks.push(check("login", "登录状态", "block", "未绑定账号，无法确认登录状态。"));
        checks.push(check("quota", "额度状态", "block", "未绑定账号，无法确认额度。"));
        return checks;
    }
    if (!account) {
        checks.push(check("account", "项目账号是否已绑定", "block", `项目绑定的账号 ${input.accountId} 不在${input.meta.accountPool}中。`));
        checks.push(check("login", "登录状态", "block", "账号不存在，无法确认登录状态。"));
        checks.push(check("quota", "额度状态", "block", "账号不存在，无法确认额度。"));
        return checks;
    }
    if (!account.provider) {
        checks.push(check("account", "项目账号是否已绑定", "block", `账号「${account.name}」缺少站点归属，无法确认属于${input.meta.accountPool}；未确认前不视为可用。`));
    } else if (account.provider !== input.meta.builtinProvider) {
        checks.push(check("account", "项目账号是否已绑定", "block", `账号「${account.name}」属于 ${builtinProviderName(account.provider)}，与当前模型的 ${builtinProviderName(input.meta.builtinProvider)} 账号池不一致。`));
    } else {
        checks.push(check("account", "项目账号是否已绑定", "pass", `${account.name} · 项目绑定 · 不继承全局。`));
    }
    if (account.state.loggedIn === true) checks.push(check("login", "登录状态", "pass", `${account.name} 已登录。`));
    else if (account.state.loggedIn === false) checks.push(check("login", "登录状态", "block", `${account.name} 未登录；不会自动切换到其他账号。`));
    else checks.push(check("login", "登录状态", "block", `${account.name} 的登录状态未知；未确认前不视为可用。`));
    const quotaBlocks = [...(account.state.quotaBlocks ?? []), ...(account.state.quotaBlock ? [account.state.quotaBlock] : [])];
    const audioQuota = quotaBlocks.find((item) => /audio|音频|语音|tts|配音|voice/i.test(item.capability ?? ""));
    if (audioQuota) {
        checks.push(check("quota", "额度状态", "block", `账号额度受限：${audioQuota.message}`));
    } else {
        checks.push(check("quota", "额度状态", "warn", "额度状态未知：桥接未提供余额查询；本页不会把未知显示成充足。"));
        input.warnings.push("额度状态未知，正式音频生产前需要在账号后台人工确认。");
    }
    return checks;
}

/** 内置音频还没有走项目账号隔离的 adapter；预检和正式动作都按阻断处理。 */
export function stage5AudioAdapterSupportsProjectAccount(option: string | undefined) {
    return !isDoubaoBuiltinModel(option);
}

export function buildStage5AudioPreflight(input: {
    project: StudioProject;
    currentEpisode: StudioEpisode;
    config: AiConfig;
    scope: Stage5Scope;
    selectedEpisodeIds?: string[];
    selectedShotIds?: string[];
    currentShotId?: string;
    kind: Stage5AudioKind;
    accounts?: DoubaoAccount[];
    unsavedReason?: string;
}): Stage5Preflight {
    const targets = audioTargets(input);
    const allTargets = stage5ScopeTargets(input);
    const episodes = stage5ScopeEpisodes(input);
    const checks: Stage5Check[] = [];
    const warnings: string[] = [];

    const option = projectModelOption(input.project, "audio", input.config);
    const modelConfig = effectiveProjectConfig(input.project, "audio", input.config);
    const meta = stage5ModelMeta(modelConfig, "audio", option);
    if (!option) checks.push(check("model", "音频模型是否已接入", "block", "项目还没有选择音频模型。"));
    else if (!meta.registered) checks.push(check("model", "音频模型是否已接入", "block", `模型 ${meta.modelName} 不在当前已注册的音频模型列表中。`));
    else checks.push(check("model", "音频模型是否已接入", "pass", `${meta.modelName} · ${meta.channelName} · 已注册。`));
    checks.push(meta.ready
        ? check("channel", "渠道是否可用", "pass", `${meta.channelName} 的本地配置已就绪。`)
        : check("channel", "渠道是否可用", "block", `${meta.channelName || "渠道"} 缺少可用端点或凭证。`));
    checks.push(...audioAccountChecks({
        meta,
        accountId: input.project.settings.videoAccountId || "",
        accounts: input.accounts ?? [],
        warnings,
    }));
    if (!stage5AudioAdapterSupportsProjectAccount(option)) {
        checks.push(check(
            "audio_adapter",
            "音频 Adapter 账号隔离",
            "block",
            "当前音频 Adapter 只接受 API 渠道凭证，尚未接入豆包 / Dola 的项目账号隔离；内置音频模型不能创建正式任务。",
        ));
    }

    const fields = stage5AudioParamFields(meta);
    const values = stage5AudioParamValues(input.project, option, fields);
    if (!fields.length) checks.push(check("params", "音频参数是否有效", "block", meta.apiFormat === "gemini" ? "当前音频适配器不支持 Gemini 的语音请求字段。" : "当前音频模型没有声明可配置参数。"));
    else checks.push(check("params", "音频参数是否有效", "pass", stage5AudioParamSummary(fields, values)));

    // 交接先于范围计数：声音任务数只统计真正满足当前文字 / 角色 / 音色条件的镜头。
    const handoff = handoffChecks({ project: input.project, episodes, unsavedReason: input.unsavedReason });
    let textBlocked = targets.length ? "" : "当前范围中没有当前音频类型的文本";
    const textOk: string[] = [];
    const validTargets: Stage5ShotTarget[] = [];
    for (const target of targets) {
        const gate = handoff.gates.find((item) => item.episode.id === target.episode.id)?.gate;
        const status = audioTextStatus({ project: input.project, target, kind: input.kind, gate });
        if (!status.ok) {
            textBlocked ||= `镜 ${target.shot.no}：${status.message}`;
            continue;
        }
        validTargets.push(target);
        textOk.push(`镜 ${target.shot.no} ${status.message}`);
    }
    const scopeLabel = stage5ScopeLabel({ ...input, count: validTargets.length, episodeCount: episodes.length });
    checks.push(scopeCheck(validTargets.length, scopeLabel, input.kind === "dialogue" ? "对白镜头" : input.kind === "narration" ? "旁白镜头" : "音效需求"));
    if (allTargets.length > validTargets.length) warnings.push(`${allTargets.length - validTargets.length} 个镜头不满足当前音频任务条件，不会进入任务范围。`);
    const missingAudioEpisodes = episodes.filter((episode) => !validTargets.some((target) => target.episode.id === episode.id));
    if (missingAudioEpisodes.length) {
        checks.push(check(
            "audio_scope",
            "逐集音频覆盖",
            "block",
            `${missingAudioEpisodes.map((episode) => `第 ${episode.no} 集`).join(" / ")} 没有当前音频类型的有效内容；不会因为其他集通过就默认这些集通过。`,
        ));
    }

    checks.push(
        handoff.summary.ready
            ? check("handoff", "正式交接是否有效", "pass", `${episodes.length} 集均有当前正式交接。`)
            : check("handoff", "正式交接是否有效", "block", handoff.summary.message),
    );
    checks.push(versionCheck(handoff.gates));
    checks.push(continuityCheck(handoff.gates));
    checks.push(reviewCheck(handoff.gates));

    // 声音独立预检：视频通过不代表音频通过；逐镜检查文本、角色和音色。
    checks.push(textBlocked
        ? check("audio_text", "配音条件", "block", textBlocked)
        : check("audio_text", "配音条件", "pass", textOk.slice(0, 2).join(" / ") + (textOk.length > 2 ? ` 等 ${textOk.length} 镜` : "")));

    const blockers = checks.filter((item) => item.blocking).map((item) => item.message);
    return {
        ready: blockers.length === 0,
        checks,
        blockers,
        warnings: [...new Set(warnings)],
        expectedCount: validTargets.length,
        scopeLabel,
        checkedAt: nowIso(),
    };
}


/* ------------------------------- 参数写入 ------------------------------- */

export function stage5ParamStoreValue(field: Stage5ParamField, value: unknown): Stage5ParamValue | undefined {
    if (field.type === "boolean") return Boolean(value);
    if (field.type === "slider" || field.type === "number") {
        const number = Number(value);
        if (!Number.isFinite(number)) return undefined;
        const min = field.min ?? number;
        const max = field.max ?? number;
        return Math.max(min, Math.min(max, number));
    }
    if (field.type === "select") {
        const text = String(value ?? "");
        return field.options?.some((option) => option.value === text) ? text : field.defaultValue;
    }
    return String(value ?? "");
}

export function stage5AudioFormatValue(value: string | number | boolean | undefined) {
    return normalizeAudioFormatValue(String(value ?? "mp3"));
}

export function stage5AudioSpeedValue(value: string | number | boolean | undefined) {
    return normalizeAudioSpeedValue(String(value ?? "1"));
}
