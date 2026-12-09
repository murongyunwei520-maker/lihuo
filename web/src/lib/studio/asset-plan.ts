import { nanoid } from "nanoid";

import type { NovelAnalysis, NovelCharacter, NovelScene } from "@/types/novel";
import type { StudioAssetPlan, StudioAssetPlanItem, StudioProject } from "@/types/studio";

import { applyNovelAnalysisOverrides } from "./novel-merge";
import { novelTextModelRuntime, requestNovelText, type AiTextMessage } from "./novel-model";
import { parseModelJson } from "./novel-analysis-runner";

// 资产提取：先把完整剧本的 AI 分析结果映射成可编辑的资产清单，再按用户确认落成正式资产。
// 人物按「本体 / 服装造型 / 特殊状态」三层建档，保证同一人物换装不换脸。

export const ASSET_PLAN_MAX_LOOKS = 6;
export const ASSET_PLAN_MAX_STATES = 4;
export const ASSET_PLAN_MAX_ITEMS = 200;

export function effectiveAnalysis(project: StudioProject): NovelAnalysis | undefined {
    if (!project.novelAnalysis) return undefined;
    return applyNovelAnalysisOverrides(project.novelAnalysis, project.novelAnalysisOverrides);
}

function nameKey(value: string) {
    return value.toLowerCase().replace(/[\s\u3000·・]+/g, "");
}

function join(...parts: (string | undefined)[]) {
    return parts.map((part) => (part ?? "").trim()).filter(Boolean).join("；");
}

function emptyItem(input: Partial<StudioAssetPlanItem> & Pick<StudioAssetPlanItem, "kind" | "name">): StudioAssetPlanItem {
    return {
        id: `plan-${nanoid(8)}`,
        role: "",
        description: "",
        age: "",
        face: "",
        hair: "",
        body: "",
        costume: "",
        layout: "",
        environment: "",
        material: "",
        origin: "analysis",
        decision: "pending",
        ...input,
    };
}

function characterItem(character: NovelCharacter): StudioAssetPlanItem {
    return emptyItem({
        kind: "character",
        layer: "identity",
        name: character.name,
        role: join(character.identity, character.occupation),
        age: character.age,
        description: join(character.appearance, character.personality, character.motivation),
        source: { type: "character", id: character.id },
    });
}

function sceneItem(scene: NovelScene): StudioAssetPlanItem {
    return emptyItem({
        kind: "scene",
        name: scene.name,
        description: join(scene.space, scene.plotUses),
        layout: scene.space,
        environment: join(scene.region, scene.organization, scene.type),
        source: { type: "scene", id: scene.id },
    });
}

/** 确定性映射：不调用模型，直接把分析结果变成待确认清单。 */
export function extractAssetPlan(project: StudioProject, analysis: NovelAnalysis): StudioAssetPlan {
    const items: StudioAssetPlanItem[] = [];
    const seen = new Set<string>();
    const push = (item: StudioAssetPlanItem) => {
        const key = `${item.kind}:${nameKey(item.name)}`;
        if (!item.name.trim() || seen.has(key)) return;
        seen.add(key);
        items.push(item);
    };
    analysis.characters.forEach((character) => push(characterItem(character)));
    analysis.scenes.forEach((scene) => push(sceneItem(scene)));
    analysis.world.entries
        .filter((entry) => entry.category === "item")
        .forEach((entry) => push(emptyItem({
            kind: "prop",
            name: entry.name,
            description: entry.description,
            source: { type: "world", id: entry.id },
        })));
    return {
        version: 1,
        analysisVersion: analysis.version,
        updatedAt: new Date().toISOString(),
        items: items.slice(0, ASSET_PLAN_MAX_ITEMS),
    };
}

function planDigest(plan: StudioAssetPlan) {
    return plan.items
        .filter((item) => item.decision !== "rejected")
        .map((item) => `- [${item.kind === "character" ? "人物" : item.kind === "scene" ? "场景" : "道具"}] ${item.name}${item.role ? `（${item.role}）` : ""}${item.description ? `：${item.description.slice(0, 80)}` : ""}`)
        .join("\n");
}

/** AI 补全人物设定档案与分集建议：一次调用，用户确认后才发起。 */
export function assetProfilePrompt(project: StudioProject, analysis: NovelAnalysis, plan: StudioAssetPlan): AiTextMessage[] {
    const events = analysis.events.slice(0, 40).map((event) => `- ${event.title}：${event.content.slice(0, 60)}`).join("\n");
    return [
        { role: "system", content: "你是短剧美术指导兼总编剧。只输出一个 JSON 对象，不要解释，不要 Markdown 围栏。" },
        {
            role: "user",
            content: `【任务】依据完整剧本的分析档案，补全人物视觉设定，并给出全剧分集建议。

【剧本档案】
标题：${analysis.profile.title || project.title}
题材：${analysis.profile.genre || project.genre || "未指定"}
世界观：${analysis.world.summary || analysis.profile.worldType || "未指定"}
主线：${analysis.profile.mainline || "未指定"}
核心冲突：${analysis.profile.coreConflict || "未指定"}
章节数：${analysis.profile.totalChapters}；事件数：${analysis.events.length}
单集目标时长：${project.settings.targetSeconds} 秒

【已提取资产】
${planDigest(plan) || "（无）"}

【关键事件】
${events || "（无）"}

【硬性要求】
1. 人物本体只写不随剧情变化的识别点：脸型五官、发型发色、体型身高、年龄感。禁止把某一集的服装写进本体。
2. 服装造型 looks 按剧情阶段拆分，写明集号范围与服装细节；同一人物换装必须是新的 look，不是新人物。
3. 特殊状态 states 只写受伤、战斗、变身、狼狈等临时外观变化。
4. 原著没写的外观可以合理设计，但必须与人物身份、世界观一致；不得改变人物身份与关系。
5. episodePlan.count 必须由故事容量、事件数量与单集时长推导，不要机械按章节数切分。
6. 每个短字段不超过 40 字，数组只列必要项；输出必须完整，不得截断。

【输出 JSON】
{
  "characters": [{
    "name": "必须与已提取人物同名",
    "age": "年龄感",
    "face": "脸型与五官识别点",
    "hair": "发型发色",
    "body": "体型身高",
    "baseCostume": "默认服装",
    "looks": [{ "stageLabel": "第1-3集 · 白衣", "episodeNos": [1,2,3], "costume": "服装细节", "description": "造型说明" }],
    "states": [{ "stageLabel": "第5集 · 重伤", "description": "外观变化" }]
  }],
  "scenes": [{ "name": "已提取场景名", "layout": "空间结构", "environment": "环境氛围", "material": "主要材质" }],
  "props": [{ "name": "道具或武器名", "description": "外形结构", "material": "材质" }],
  "episodePlan": { "count": 12, "reason": "分集依据" }
}`,
        },
    ];
}

function asText(value: unknown) {
    return typeof value === "string" ? value.trim() : "";
}

function asArray(value: unknown): Record<string, unknown>[] {
    return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object") : [];
}

function asEpisodeNos(value: unknown): number[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const numbers = value.map((item) => Number(item)).filter((no) => Number.isInteger(no) && no > 0 && no <= 200);
    return numbers.length ? [...new Set(numbers)].slice(0, 30) : undefined;
}

export type AssetProfileResult = {
    items: StudioAssetPlanItem[];
    episodeSuggestion?: { count: number; reason: string };
    warnings: string[];
};

/** 把模型返回合并进现有清单：只补字段与新增造型/状态，不删除用户已做的修改。 */
export function mergeAssetProfile(plan: StudioAssetPlan, parsed: Record<string, unknown>): AssetProfileResult {
    const items = plan.items.map((item) => ({ ...item }));
    const warnings: string[] = [];
    const findIdentity = (name: string) => items.find((item) => item.kind === "character" && (item.layer ?? "identity") === "identity" && nameKey(item.name) === nameKey(name));

    for (const raw of asArray(parsed.characters)) {
        const name = asText(raw.name);
        if (!name) continue;
        const identity = findIdentity(name);
        if (!identity) {
            warnings.push(`模型返回了清单外的人物「${name}」，已忽略；请先在清单里添加。`);
            continue;
        }
        identity.age = asText(raw.age) || identity.age;
        identity.face = asText(raw.face) || identity.face;
        identity.hair = asText(raw.hair) || identity.hair;
        identity.body = asText(raw.body) || identity.body;
        identity.costume = asText(raw.baseCostume) || identity.costume;
        const existingStages = new Set(items.filter((item) => item.ownerItemId === identity.id).map((item) => nameKey(item.stageLabel || item.name)));
        for (const look of asArray(raw.looks).slice(0, ASSET_PLAN_MAX_LOOKS)) {
            const stageLabel = asText(look.stageLabel) || asText(look.costume);
            if (!stageLabel || existingStages.has(nameKey(stageLabel))) continue;
            existingStages.add(nameKey(stageLabel));
            items.push(emptyItem({
                kind: "character",
                layer: "look",
                name: `${identity.name} · ${stageLabel}`,
                ownerItemId: identity.id,
                stageLabel,
                episodeNos: asEpisodeNos(look.episodeNos),
                costume: asText(look.costume),
                description: asText(look.description),
                role: identity.role,
            }));
        }
        for (const state of asArray(raw.states).slice(0, ASSET_PLAN_MAX_STATES)) {
            const stageLabel = asText(state.stageLabel);
            if (!stageLabel || existingStages.has(nameKey(stageLabel))) continue;
            existingStages.add(nameKey(stageLabel));
            items.push(emptyItem({
                kind: "character",
                layer: "state",
                name: `${identity.name} · ${stageLabel}`,
                ownerItemId: identity.id,
                stageLabel,
                episodeNos: asEpisodeNos(state.episodeNos),
                description: asText(state.description),
                role: identity.role,
            }));
        }
    }

    for (const raw of asArray(parsed.scenes)) {
        const name = asText(raw.name);
        const target = items.find((item) => item.kind === "scene" && nameKey(item.name) === nameKey(name));
        if (!target) continue;
        target.layout = asText(raw.layout) || target.layout;
        target.environment = asText(raw.environment) || target.environment;
        target.material = asText(raw.material) || target.material;
    }

    for (const raw of asArray(parsed.props)) {
        const name = asText(raw.name);
        if (!name) continue;
        const target = items.find((item) => item.kind === "prop" && nameKey(item.name) === nameKey(name));
        if (target) {
            target.description = asText(raw.description) || target.description;
            target.material = asText(raw.material) || target.material;
            continue;
        }
        if (items.length >= ASSET_PLAN_MAX_ITEMS) break;
        items.push(emptyItem({ kind: "prop", name, description: asText(raw.description), material: asText(raw.material) }));
    }

    const rawPlan = parsed.episodePlan;
    let episodeSuggestion: AssetProfileResult["episodeSuggestion"];
    if (rawPlan && typeof rawPlan === "object") {
        const count = Number((rawPlan as Record<string, unknown>).count);
        if (Number.isInteger(count) && count > 0 && count <= 120) {
            episodeSuggestion = { count, reason: asText((rawPlan as Record<string, unknown>).reason) || "模型依据完整剧本给出的分集建议" };
        } else {
            warnings.push("模型没有给出有效的分集建议集数；分集规划仍沿用当前设置。");
        }
    }

    return { items: items.slice(0, ASSET_PLAN_MAX_ITEMS), episodeSuggestion, warnings };
}

/** 真实调用：补全人物设定档案与分集建议。发起前必须由用户确认额度。 */
export async function runAssetProfile(args: { project: StudioProject; plan: StudioAssetPlan; signal?: AbortSignal }): Promise<AssetProfileResult> {
    const analysis = effectiveAnalysis(args.project);
    if (!analysis) throw new Error("还没有剧本分析结果，无法提取资产设定");
    const runtime = await novelTextModelRuntime(args.project);
    const raw = await requestNovelText(runtime, assetProfilePrompt(args.project, analysis, args.plan), {
        signal: args.signal,
        ...(typeof runtime.params.temperature === "number" ? { temperature: runtime.params.temperature } : {}),
        maxTokens: typeof runtime.params.maxTokens === "number" ? Math.max(4096, Number(runtime.params.maxTokens)) : 8192,
    });
    return mergeAssetProfile(args.plan, parseModelJson(raw));
}

export function newPlanItem(kind: StudioAssetPlanItem["kind"], name: string): StudioAssetPlanItem {
    return emptyItem({
        kind,
        name: name.trim(),
        layer: kind === "character" ? "identity" : undefined,
        origin: "manual",
    });
}