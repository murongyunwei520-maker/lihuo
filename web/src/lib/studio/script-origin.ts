import { nanoid } from "nanoid";

import type { StudioInspirationDraft, StudioProject } from "@/types/studio";

import { makePastedNovel } from "./novel-import";
import { novelTextModelRuntime, requestNovelText, type AiTextMessage, type NovelTextModelRuntime } from "./novel-model";

// 灵感创作：用户输入创意 → 用户选定的项目文本模型生成完整剧本 → 用户修改 → 确认后落成项目原文。
// 模型不固定；生成只产出草稿，不写原文、不触发分析，也不消耗第二次调用。

export const INSPIRATION_MIN_IDEA = 8;
export const INSPIRATION_MAX_IDEA = 4000;

export class InspirationError extends Error {
    code: string;
    constructor(code: string, message: string) {
        super(message);
        this.name = "InspirationError";
        this.code = code;
    }
}

export function createInspirationDraft(input: { idea: string; requirements: string; runtime: NovelTextModelRuntime }): StudioInspirationDraft {
    const now = new Date().toISOString();
    return {
        id: `idea-${nanoid(8)}`,
        idea: input.idea.trim(),
        requirements: input.requirements.trim(),
        model: {
            option: input.runtime.option,
            channelId: input.runtime.selection.channelId,
            modelId: input.runtime.selection.modelId,
            label: input.runtime.label,
        },
        text: "",
        versions: [],
        status: "running",
        createdAt: now,
        updatedAt: now,
    };
}

export function inspirationPrompt(project: StudioProject, input: { idea: string; requirements: string }): AiTextMessage[] {
    const style = project.visualStyle;
    const context = [
        project.title ? `项目名：${project.title}` : "",
        project.genre ? `题材：${project.genre}` : "",
        style.mainStyle ? `视觉风格：${style.mainStyle}` : "",
        project.settings.targetSeconds ? `单集目标时长：约 ${project.settings.targetSeconds} 秒` : "",
    ].filter(Boolean).join("；");
    return [
        {
            role: "system",
            content: "你是短剧总编剧。只输出可直接拍摄的完整剧本正文，不要解释、不要 Markdown 围栏、不要分镜表。",
        },
        {
            role: "user",
            content: `【创意】
${input.idea.trim()}

【补充要求】
${input.requirements.trim() || "无"}

【项目背景】
${context || "无"}

【写作要求】
1. 输出一部结构完整的短剧剧本：开端、发展、转折、高潮、结局齐全，不是梗概或大纲。
2. 用「第 N 集 标题」作为每集标题行，正文用场景标题「场景：地点 · 时间 · 内/外」分段。
3. 每场写清出场人物、动作、环境和对白；对白用「人物名：台词」独立成行。
4. 人物姓名全剧统一，首次出场时用一句话交代身份、年龄感与外形特征（脸型、发型、体型、常穿服装）。
5. 主要场景、关键道具与武器必须在正文中明确出现并描述外观，便于后续提取视觉资产。
6. 同一人物在不同剧情阶段换装、受伤或变身时，必须在正文里写明发生在哪一集、外观如何变化。
7. 不要写镜头号、机位、运镜、时长等分镜字段；不要输出 JSON。
8. 集数由故事容量决定，不要为凑数注水；每集结尾留一个自然钩子。`,
        },
    ];
}

/** 只生成草稿；调用方负责在发起前取得用户确认。 */
export async function runInspirationDraft(args: {
    project: StudioProject;
    idea: string;
    requirements: string;
    signal?: AbortSignal;
}): Promise<{ draft: StudioInspirationDraft; text: string }> {
    const idea = args.idea.trim();
    if (idea.length < INSPIRATION_MIN_IDEA) throw new InspirationError("idea_too_short", `创意太短：至少写 ${INSPIRATION_MIN_IDEA} 个字，模型才能写出完整剧本`);
    if (idea.length > INSPIRATION_MAX_IDEA) throw new InspirationError("idea_too_long", `创意超过 ${INSPIRATION_MAX_IDEA} 字上限，请精简或改用上传剧本`);
    const runtime = await novelTextModelRuntime(args.project);
    const draft = createInspirationDraft({ idea, requirements: args.requirements, runtime });
    const maxTokens = typeof runtime.params.maxTokens === "number" ? Math.max(4096, Number(runtime.params.maxTokens)) : 8192;
    const raw = await requestNovelText(runtime, inspirationPrompt(args.project, { idea, requirements: args.requirements }), {
        signal: args.signal,
        ...(typeof runtime.params.temperature === "number" ? { temperature: runtime.params.temperature } : {}),
        maxTokens,
    });
    const text = cleanScriptText(raw);
    if (text.length < 200) throw new InspirationError("script_too_short", "模型返回的剧本过短，可能被输出上限截断；请调高输出上限或补充创意后重试");
    return { draft, text };
}

export function cleanScriptText(raw: string) {
    return raw
        .replace(/^```[a-z]*\s*/i, "")
        .replace(/\s*```$/, "")
        .replace(/\r\n?/g, "\n")
        .trim();
}

/** 用户确认草稿后才落成项目原文；分析链路完全复用既有小说原文管道。 */
export function inspirationToNovel(text: string, title: string) {
    const cleaned = cleanScriptText(text);
    if (!cleaned) throw new InspirationError("empty_script", "剧本正文为空，无法确认");
    const novel = makePastedNovel(cleaned);
    return { ...novel, file: { ...novel.file, name: `${title.trim() || "灵感剧本"}.txt` } };
}

export function appendDraftVersion(draft: StudioInspirationDraft, text: string, note: string): StudioInspirationDraft {
    const now = new Date().toISOString();
    return {
        ...draft,
        text,
        versions: [{ id: `idea-ver-${nanoid(6)}`, text: draft.text, note, createdAt: now }, ...draft.versions].slice(0, 10),
        updatedAt: now,
    };
}