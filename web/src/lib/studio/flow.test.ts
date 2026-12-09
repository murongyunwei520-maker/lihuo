// 短剧工坊「剧本起点 → AI 分析 → 资产确认 → 生产」流程的确定性回归。
// 全部使用本地 fixture 与纯函数；不调用模型、不发起网络请求、不消耗账号额度。
import "../../../scripts/stage2b-local-storage-stub";
import { test } from "node:test";
import assert from "node:assert/strict";

import type { NovelAnalysis, NovelCharacter, NovelScene, NovelWorldEntry } from "@/types/novel";
import type { StudioAsset, StudioProject } from "@/types/studio";
import { useStudioStore } from "@/stores/use-studio-store";
import { useStudioTasks } from "@/stores/use-studio-tasks";

import { createAsset, createEpisode, createStudioProject, defaultShot, normalizeStudioProject } from "./factory";import { makePastedNovel } from "./novel-import";
import { emptyScriptOrigin, identityAssets, normalizeAssetPlan, normalizeScriptOrigin, ownerReferenceKey, productionGateReason, resolveStudioFlow, scriptConfirmed } from "./flow";
import { acceptEpisodeSuggestion, applyAssetPlan, bypassFlowForLegacyProject, confirmAnalysis, confirmAssets, confirmScriptOrigin, updateAssetPlan } from "./flow-actions";
import { ASSET_PLAN_MAX_ITEMS, extractAssetPlan, mergeAssetProfile, newPlanItem } from "./asset-plan";
import { cleanScriptText, inspirationPrompt, inspirationToNovel } from "./script-origin";
import { assetRatioOf, assetsOfShot, buildAssetPrompt } from "./prompt";
import { runAssetImage, runShotAudio, runShotImage } from "./stage5-actions-core";

const now = "2026-12-01T00:00:00.000Z";
const scriptText = "第一集 白衣\n场景：山门 · 清晨 · 外\n沈砚：师父，我回来了。\n".repeat(12);

function character(id: string, name: string): NovelCharacter {
    return {
        id, name, aliases: [], identity: "剑修", age: "二十出头", personality: "隐忍", appearance: "清瘦", abilities: "剑术",
        occupation: "弟子", status: "alive", motivation: "复仇", arc: "", firstChapterId: "c1", keyChapterIds: [], fate: "", evidence: [],
    };
}

function scene(id: string, name: string): NovelScene {
    return {
        id, name, type: "室外", space: "石阶与山门", region: "北岭", organization: "青玄门", firstChapterId: "c1",
        keyChapterIds: [], plotUses: "开场对峙", stateChanges: [], variants: [], evidence: [],
    };
}

function worldItem(id: string, name: string): NovelWorldEntry {
    return { id, category: "item", name, description: "青铜古剑", evidence: [] };
}

function analysisFixture(version = 1): NovelAnalysis {
    return {
        id: "analysis-1", novelId: "novel-1", novelHash: "hash-1", version, runId: "run-1",
        model: { channelId: "mock", modelId: "mock-text", label: "Mock 文本模型" }, modelParams: {},
        createdAt: now, updatedAt: now, status: "complete",
        profile: {
            title: "青玄", author: "", genre: "仙侠", worldType: "修真", era: "架空", mainLocations: ["山门"],
            mainline: "少年复仇", coreConflict: "师门血案", totalChapters: 6, analyzedChapters: 6, completeness: 100, evidence: [],
        },
        characters: [character("char-1", "沈砚"), character("char-2", "陆青梧")],
        relationships: [],
        world: { summary: "修真世界", rules: [], powerSystem: "剑气", socialStructure: "宗门", entries: [worldItem("item-1", "青铜古剑"), { id: "rule-1", category: "rule", name: "灵气法则", description: "", evidence: [] }], evidence: [] },
        scenes: [scene("scene-1", "山门")],
        events: [{
            id: "event-1", title: "山门对峙", content: "沈砚回到山门", chapterId: "c1", participantIds: ["char-1"], participantNames: ["沈砚"],
            locationId: "scene-1", locationName: "山门", preconditions: [], results: [], impacts: [], causeEventTitles: [], consequenceEventTitles: [],
            causeEventIds: [], consequenceEventIds: [], foreshadowingIds: [], evidence: [],
        }],
        foreshadowings: [],
        stats: { chapters: 6, chunks: 1, calls: 1, evidenceCount: 0, explicitCount: 0, inferredCount: 0, generatedCount: 0 },
        warnings: [],
    };
}

function seed(project: StudioProject) {
    useStudioStore.setState({ projects: [project], hydrated: true });
    useStudioTasks.setState({ tasks: [], hydrated: true });
    return project.id;
}

function freshProject(): StudioProject {
    return createStudioProject({ title: "青玄", targetSeconds: 60 });
}

/** 把项目推进到指定阶段；每一步都走真实的确认动作，不直接伪造门禁字段。 */
function projectAt(stage: "empty" | "script" | "confirmed" | "analyzed" | "analysisConfirmed" | "plan" | "applied" | "imaged" | "assetsConfirmed") {
    const project = freshProject();
    const id = seed(project);
    if (stage === "empty") return { id, project: () => useStudioStore.getState().projects[0] };
    useStudioStore.getState().setNovel(id, makePastedNovel(scriptText));
    if (stage === "script") return { id, project: () => useStudioStore.getState().projects[0] };
    assert.equal(confirmScriptOrigin(id, "upload").ok, true);
    if (stage === "confirmed") return { id, project: () => useStudioStore.getState().projects[0] };
    useStudioStore.getState().setNovelAnalysis(id, analysisFixture());
    if (stage === "analyzed") return { id, project: () => useStudioStore.getState().projects[0] };
    assert.equal(confirmAnalysis(id).ok, true);
    if (stage === "analysisConfirmed") return { id, project: () => useStudioStore.getState().projects[0] };
    updateAssetPlan(id, () => extractAssetPlan(useStudioStore.getState().projects[0], analysisFixture()));
    if (stage === "plan") return { id, project: () => useStudioStore.getState().projects[0] };
    assert.equal(applyAssetPlan(id).ok, true);
    if (stage === "applied") return { id, project: () => useStudioStore.getState().projects[0] };
    useStudioStore.getState().updateAsset(id, useStudioStore.getState().projects[0].assets[0].id, { officialRef: "media/mock.png", generationForm: "portrait" });
    if (stage === "imaged") return { id, project: () => useStudioStore.getState().projects[0] };
    assert.equal(confirmAssets(id).ok, true);
    return { id, project: () => useStudioStore.getState().projects[0] };
}

test("FLOW-1 九档门禁按剧本 → 确认 → 分析 → 确认 → 清单 → 建档 → 出图 → 确认资产逐级放行", () => {
    const expected = [
        ["empty", "import_script"], ["script", "confirm_script"], ["confirmed", "analyze"], ["analyzed", "confirm_analysis"],
        ["analysisConfirmed", "extract_assets"], ["plan", "apply_assets"], ["applied", "generate_assets"],
        ["imaged", "confirm_assets"], ["assetsConfirmed", "produce"],
    ] as const;
    for (const [stage, action] of expected) {
        const { project } = projectAt(stage);
        const flow = resolveStudioFlow(project());
        assert.equal(flow.nextAction, action, `阶段 ${stage} 应停在 ${action}`);
        assert.equal(flow.productionAllowed, stage === "assetsConfirmed", `阶段 ${stage} 的生产放行判定错误`);
        assert.equal(flow.legacy, false, "新项目不得被判成旧项目");
    }
});

test("FLOW-2 剧本确认与正文 hash 绑定：正文一变确认立即失效，下游门禁回退", () => {
    const { id, project } = projectAt("assetsConfirmed");
    assert.equal(scriptConfirmed(project()), true);
    useStudioStore.getState().setNovel(id, makePastedNovel(`${scriptText}\n第五集 黑衣\n场景：荒原 · 夜 · 外\n沈砚：这一次我不退。`));
    const flow = resolveStudioFlow(project());
    assert.equal(flow.scriptConfirmed, false);
    assert.equal(flow.nextAction, "confirm_script");
    assert.equal(flow.productionAllowed, false);
    assert.equal(project().assetPlan, undefined, "换剧本后旧资产清单必须失效");
    assert.equal(project().flowConfirmations?.assetsConfirmedAt, undefined, "换剧本后资产确认必须失效");
});

test("FLOW-3 旧项目迁移：已有原文视为已确认，已有分集/资产自动豁免新门禁", () => {
    const legacy = freshProject() as StudioProject & { scriptOrigin?: unknown; flowConfirmations?: unknown };
    delete legacy.scriptOrigin;
    delete legacy.flowConfirmations;
    legacy.novel = makePastedNovel(scriptText);
    legacy.episodes = [createEpisode(1, 60)];
    legacy.assets = [createAsset("character", "沈砚")];
    const normalized = normalizeStudioProject(legacy);
    assert.equal(normalized.scriptOrigin?.confirmedHash, legacy.novel.file.hash);
    assert.ok(normalized.flowConfirmations?.legacyBypassAt, "旧项目必须写入豁免标记");
    const flow = resolveStudioFlow(normalized);
    assert.equal(flow.legacy, true);
    assert.equal(flow.productionAllowed, true, "旧项目不得被新门禁挡住既有生产");
    assert.equal(normalized.assets.length, 1, "迁移不得删除既有资产");
    assert.equal(normalized.episodes.length, 1, "迁移不得删除既有分集");
});

test("FLOW-4 新项目不得被误判为旧项目；显式豁免只写标记不动内容", () => {
    const { id, project } = projectAt("applied");
    assert.equal(resolveStudioFlow(project()).productionAllowed, false);
    const before = project().assets.length;
    assert.equal(bypassFlowForLegacyProject(id).ok, true);
    assert.equal(resolveStudioFlow(project()).productionAllowed, true);
    assert.equal(project().assets.length, before);
});

test("FLOW-5 分析确认绑定分析版本：重新分析后必须重新确认", () => {
    const { id, project } = projectAt("analysisConfirmed");
    assert.equal(resolveStudioFlow(project()).analysisConfirmed, true);
    useStudioStore.getState().setNovelAnalysis(id, analysisFixture(2));
    const flow = resolveStudioFlow(project());
    assert.equal(flow.analysisConfirmed, false);
    assert.equal(flow.nextAction, "confirm_analysis");
});

test("FLOW-6 资产清单确定性提取：人物本体 / 场景 / 道具武器，去重且不含非道具世界观条目", () => {
    const plan = extractAssetPlan(freshProject(), analysisFixture());
    assert.deepEqual(plan.items.map((item) => `${item.kind}:${item.name}`), ["character:沈砚", "character:陆青梧", "scene:山门", "prop:青铜古剑"]);
    assert.ok(plan.items.filter((item) => item.kind === "character").every((item) => item.layer === "identity"));
    assert.ok(plan.items.every((item) => item.decision === "pending"), "提取结果必须先待确认");
    assert.equal(plan.analysisVersion, 1);
    const dup = analysisFixture();
    dup.characters.push(character("char-3", "沈 砚"));
    assert.equal(extractAssetPlan(freshProject(), dup).items.filter((item) => item.kind === "character").length, 2, "同名人物必须去重");
});

test("FLOW-7 AI 补全只挂造型与状态子项：本体不写剧情服装，集号与阶段标签落到子资产", () => {
    const plan = extractAssetPlan(freshProject(), analysisFixture());
    const merged = mergeAssetProfile(plan, {
        characters: [{
            name: "沈砚", age: "二十二岁感", face: "窄脸薄唇", hair: "黑长发束起", body: "清瘦高挑", baseCostume: "素白长衫",
            looks: [
                { stageLabel: "第1-3集 · 白衣", episodeNos: [1, 2, 3], costume: "素白长衫", description: "山门弟子装" },
                { stageLabel: "第5-8集 · 黑衣", episodeNos: [5, 6, 7, 8], costume: "玄色劲装", description: "复仇后换装" },
                { stageLabel: "第1-3集 · 白衣", episodeNos: [1], costume: "重复项" },
            ],
            states: [{ stageLabel: "第5集 · 重伤", description: "左肩血迹、衣袍破损" }],
        }, { name: "清单外人物", face: "不该被写入" }],
        scenes: [{ name: "山门", layout: "九级石阶", environment: "晨雾", material: "青石" }],
        props: [{ name: "断刃", description: "半截剑身", material: "寒铁" }],
        episodePlan: { count: 12, reason: "按事件容量推导" },
    });
    const identity = merged.items.find((item) => item.name === "沈砚")!;
    assert.equal(identity.layer, "identity");
    assert.equal(identity.face, "窄脸薄唇");
    assert.equal(identity.costume, "素白长衫");
    assert.equal(identity.stageLabel, undefined, "本体不得带剧情阶段标签");
    const looks = merged.items.filter((item) => item.layer === "look");
    const states = merged.items.filter((item) => item.layer === "state");
    assert.equal(looks.length, 2, "重复阶段必须去重");
    assert.equal(states.length, 1);
    assert.ok([...looks, ...states].every((item) => item.ownerItemId === identity.id), "造型/状态必须挂在人物本体下");
    assert.deepEqual(looks[1].episodeNos, [5, 6, 7, 8]);
    assert.equal(merged.items.some((item) => item.name === "清单外人物"), false);
    assert.ok(merged.warnings.some((line) => line.includes("清单外的人物")));
    assert.equal(merged.episodeSuggestion?.count, 12);
    assert.equal(merged.items.find((item) => item.name === "断刃")?.kind, "prop");
    assert.equal(mergeAssetProfile(plan, { episodePlan: { count: 999 } }).episodeSuggestion, undefined, "越界集数建议必须丢弃");
});

test("FLOW-8 确认建档只写设定：不出图、不建任务；被拒绝项不建；重复建档不产生重复资产", () => {
    const { id, project } = projectAt("plan");
    updateAssetPlan(id, (current) => ({
        ...current!,
        items: current!.items.map((item) => (item.name === "陆青梧" ? { ...item, decision: "rejected" as const } : item)),
    }));
    const result = applyAssetPlan(id);
    assert.equal(result.ok, true);
    assert.equal(result.created, 3);
    assert.equal(project().assets.some((asset) => asset.name === "陆青梧"), false, "被拒绝的资产不得建档");
    assert.ok(project().assets.every((asset) => !asset.officialRef && asset.versions.length === 0), "建档阶段不得产生任何图片");
    assert.ok(project().assets.every((asset) => asset.settingConfirmedAt), "建档必须记录设定确认时间");
    assert.equal(useStudioTasks.getState().tasks.length, 0, "建档不得创建生成任务");
    assert.equal(applyAssetPlan(id).created, 0, "重复建档不得新增资产");
    assert.equal(project().assets.length, 3);
});

test("FLOW-9 造型/状态建档后 ownerAssetId 指向真实本体，并能取到本体参考图", () => {
    const { id, project } = projectAt("analysisConfirmed");
    const base = extractAssetPlan(project(), analysisFixture());
    const merged = mergeAssetProfile(base, {
        characters: [{ name: "沈砚", looks: [{ stageLabel: "第5集 · 黑衣", episodeNos: [5], costume: "玄色劲装" }], states: [{ stageLabel: "第5集 · 重伤", description: "血迹" }] }],
    });
    updateAssetPlan(id, () => ({ ...base, items: merged.items }));
    assert.equal(applyAssetPlan(id).ok, true);
    const current = project();
    const identity = identityAssets(current).find((asset) => asset.name === "沈砚")!;
    const children = current.assets.filter((asset) => asset.ownerAssetId === identity.id);
    assert.equal(children.length, 2);
    assert.deepEqual(children.map((asset) => asset.layer).sort(), ["look", "state"]);
    useStudioStore.getState().updateAsset(id, identity.id, { officialRef: "media/identity.png", generationForm: "portrait" });
    assert.equal(ownerReferenceKey(project(), children[0]), "media/identity.png", "造型出图必须继承本体参考图");
    assert.equal(ownerReferenceKey(project(), identity), undefined, "本体不继承自己");
});

test("FLOW-10 采纳分集建议只写改编设置，不触发生成；确认资产给出缺图提醒", () => {
    const { id, project } = projectAt("plan");
    updateAssetPlan(id, (current) => ({ ...current!, episodeSuggestion: { count: 12, reason: "按事件容量推导" } }));
    assert.equal(acceptEpisodeSuggestion(id).ok, true);
    assert.equal(project().adaptation?.settings.targetEpisodes, 12);
    assert.ok(project().assetPlan?.episodeSuggestion?.acceptedAt);
    assert.equal(useStudioTasks.getState().tasks.length, 0);
    assert.equal(applyAssetPlan(id).ok, true);
    const confirmed = confirmAssets(id);
    assert.equal(confirmed.ok, true);
    assert.match(confirmed.warning ?? "", /没有正式参考图/);
    assert.equal(resolveStudioFlow(project()).productionAllowed, true);
});

test("FLOW-11 三种生成形式与三层资产各自生成不同提示词", () => {
    const project = freshProject();
    const identity: StudioAsset = { ...createAsset("character", "沈砚"), layer: "identity", face: "窄脸薄唇", hair: "黑长发", body: "清瘦", generationForm: "portrait" };
    project.assets = [identity];
    const portrait = buildAssetPrompt(project, identity);
    const sheet = buildAssetPrompt(project, { ...identity, generationForm: "sheet" });
    const split = buildAssetPrompt(project, { ...identity, generationForm: "split" });
    assert.match(portrait, /人物立绘/);
    assert.match(sheet, /基础角色版/);
    assert.match(split, /脸身分离角色版/);
    assert.notEqual(portrait, sheet);
    assert.notEqual(sheet, split);
    assert.match(portrait, /全剧唯一的人物本体基准/);
    const look = buildAssetPrompt(project, { ...createAsset("character", "沈砚 · 黑衣"), layer: "look", ownerAssetId: identity.id, stageLabel: "第5集 · 黑衣", costume: "玄色劲装", generationForm: "portrait" });
    assert.match(look, /只更换服装与配饰/);
    assert.match(look, /面部特征：窄脸薄唇/, "造型提示词必须继承本体识别点");
    const state = buildAssetPrompt(project, { ...createAsset("character", "沈砚 · 重伤"), layer: "state", ownerAssetId: identity.id, description: "左肩血迹", generationForm: "portrait" });
    assert.match(state, /只叠加受伤、战斗、变身等临时状态/);
});

test("FLOW-12 镜头参考只锚定人物本体，并按集号带上对应造型与状态", () => {
    const project = freshProject();
    const identity: StudioAsset = { ...createAsset("character", "沈砚"), layer: "identity" };
    const look1: StudioAsset = { ...createAsset("character", "沈砚 · 白衣"), layer: "look", ownerAssetId: identity.id, episodeNos: [1, 2, 3] };
    const look5: StudioAsset = { ...createAsset("character", "沈砚 · 黑衣"), layer: "look", ownerAssetId: identity.id, episodeNos: [5, 6] };
    const state5: StudioAsset = { ...createAsset("character", "沈砚 · 重伤"), layer: "state", ownerAssetId: identity.id, episodeNos: [5] };
    project.assets = [identity, look1, look5, state5];
    const episode = createEpisode(5, 60);
    const shot = { ...defaultShot(episode.id, "", "1"), characterNames: ["沈砚"] };
    const picked = assetsOfShot(project, shot, episode).map((asset) => asset.name);
    assert.ok(picked.includes("沈砚"), "本体必须作为一致性锚点");
    assert.ok(picked.includes("沈砚 · 黑衣"));
    assert.ok(picked.includes("沈砚 · 重伤"));
    assert.equal(picked.includes("沈砚 · 白衣"), false, "其他集的造型不得混入");
    const episode1 = createEpisode(1, 60);
    const picked1 = assetsOfShot(project, { ...shot, id: "shot-1" }, episode1).map((asset) => asset.name);
    assert.ok(picked1.includes("沈砚 · 白衣"));
    assert.equal(picked1.includes("沈砚 · 黑衣"), false);
});

test("FLOW-13 新流程未选生成形式直接拒绝出图；旧项目沿用立绘不被卡住", async () => {
    const { id, project } = projectAt("applied");
    const asset = project().assets[0];
    useStudioStore.getState().updateProject(id, { settings: { ...project().settings, imageModel: "mock-image-model" } });
    const blocked = await runAssetImage(id, asset.id);
    assert.equal(blocked.ok, false);
    assert.match(blocked.error ?? "", /先选择人物生成形式/);
    assert.equal(useStudioTasks.getState().tasks.length, 0, "拒绝时不得创建任务、不得消耗额度");
    useStudioStore.getState().updateProject(id, { flowConfirmations: { ...project().flowConfirmations, legacyBypassAt: now } });
    const legacy = await runAssetImage(id, asset.id);
    // 旧项目不再被生成形式校验挡住；这里停在本地配置校验，不发请求、不消耗额度。
    assert.equal(legacy.error, "请先在配置里选择云端生图模型");
});

test("FLOW-14 灵感剧本：清洗围栏、落成原文管道、提示词要求写明换装集号", () => {
    assert.equal(cleanScriptText("```text\n第一集 白衣\n```"), "第一集 白衣");
    const novel = inspirationToNovel("第一集 白衣\n场景：山门 · 清晨 · 外\n沈砚：我回来了。", "青玄");
    assert.equal(novel.status, "ready");
    assert.ok(novel.chapters.length > 0);
    assert.equal(novel.file.name, "青玄.txt");
    assert.throws(() => inspirationToNovel("   ", "空"), /剧本正文为空/);
    const prompt = inspirationPrompt(freshProject(), { idea: "少年回山门复仇", requirements: "东方玄幻" }).map((message) => message.content).join("\n");
    assert.match(prompt, /少年回山门复仇/);
    assert.match(prompt, /换装、受伤或变身/);
    assert.match(prompt, /不要写镜头号/);
});

test("FLOW-15 持久化归一化：刷新中断的灵感生成标为中断，不自动重提；清单保留人工增删改", () => {
    const origin = normalizeScriptOrigin({ ...emptyScriptOrigin("inspiration"), inspiration: { id: "idea-1", idea: "创意", requirements: "", model: { option: "project", channelId: "mock", modelId: "m", label: "Mock" }, text: "", versions: [], status: "running", createdAt: now, updatedAt: now } });
    assert.equal(origin?.inspiration?.status, "cancelled");
    assert.match(origin?.inspiration?.error ?? "", /页面刷新后生成中断/);
    const manual = newPlanItem("prop", "断刃");
    const plan = normalizeAssetPlan({ version: 1, updatedAt: now, items: [manual, { ...manual, id: "p2", name: "已拒绝", decision: "rejected" }] });
    assert.equal(plan?.items[0].origin, "manual");
    assert.equal(plan?.items[1].decision, "rejected");
    assert.equal(normalizeAssetPlan(undefined), undefined);
    assert.ok(ASSET_PLAN_MAX_ITEMS >= 200);
});

test("FLOW-16 出图比例：资产选择优先于项目，横竖方三种画幅各自给出不同角色版排法", () => {
    const project = freshProject();
    project.settings.imageRatio = "9:16";
    const asset: StudioAsset = { ...createAsset("character", "沈砚"), layer: "identity", generationForm: "sheet" };
    assert.equal(assetRatioOf(project, asset), "9:16", "未选资产比例时跟随项目");
    assert.equal(assetRatioOf(project, { ...asset, imageRatio: "16:9" }), "16:9", "资产自己的比例优先");
    project.assets = [asset];

    const wide = buildAssetPrompt(project, { ...asset, imageRatio: "16:9" });
    const tall = buildAssetPrompt(project, { ...asset, imageRatio: "9:16" });
    const square = buildAssetPrompt(project, { ...asset, imageRatio: "1:1" });
    assert.match(wide, /严格 16:9/);
    assert.match(tall, /严格 9:16/);
    assert.match(square, /严格 1:1/);
    assert.match(wide, /左右分区/);
    assert.match(tall, /上下分区/);
    assert.notEqual(wide, tall, "不同画幅必须给出不同排法");

    const auto = buildAssetPrompt(project, { ...asset, imageRatio: "自动" });
    assert.match(auto, /跟随模型自动比例/);
    assert.doesNotMatch(auto, /严格/);
});

test("FLOW-17 角色版构图对齐参考图：左侧大幅面部特写 + 正面/侧面/背面三格全身；脸身分离只有正面与侧面去头", () => {
    const project = freshProject();
    const asset: StudioAsset = { ...createAsset("character", "沈砚"), layer: "identity", generationForm: "sheet", imageRatio: "16:9" };
    project.assets = [asset];
    const sheet = buildAssetPrompt(project, asset);
    assert.match(sheet, /面部特写/);
    assert.match(sheet, /正面全身/);
    assert.match(sheet, /侧面全身/);
    assert.match(sheet, /背面全身/);
    assert.match(sheet, /三分之一宽/);
    assert.match(sheet, /三等分并排/);
    assert.doesNotMatch(sheet, /不生成头部/, "基础角色版三格都要有头");

    const split = buildAssetPrompt(project, { ...asset, generationForm: "split" });
    assert.match(split, /脸身分离角色版/);
    assert.match(split, /正面全身：只画颈部以下/);
    assert.match(split, /侧面全身：只画颈部以下/);
    assert.match(split, /背面全身：背面平视站姿，头部与全身完整/, "背面必须保留完整头部");
    assert.match(split, /面部特写：正脸肩部以上特写/, "特写保留");
    assert.match(split, /严禁出现头、脸、头发、脖子/);
});

test("FLOW-18 请求参数与提示词用同一个比例：资产未单独选择时跟随项目，选了就用资产自己的值", async () => {
    const { id, project } = projectAt("applied");
    const asset = project().assets[0];
    useStudioStore.getState().updateAsset(id, asset.id, { generationForm: "portrait" });
    useStudioStore.getState().updateProject(id, { settings: { ...project().settings, imageModel: "mock-image-model", imageRatio: "16:9" } });
    assert.equal(assetRatioOf(project(), project().assets[0]), "16:9");
    assert.match(buildAssetPrompt(project(), project().assets[0]), /严格 16:9/);
    useStudioStore.getState().updateAsset(id, asset.id, { imageRatio: "3:4" });
    assert.equal(assetRatioOf(project(), project().assets[0]), "3:4", "资产比例必须覆盖项目默认");
    assert.match(buildAssetPrompt(project(), project().assets[0]), /严格 3:4/);
    // 业务层在本地模型校验处停下，不会替用户发请求、也不会落任何版本。
    const result = await runAssetImage(id, asset.id);
    assert.equal(result.ok, false);
    assert.equal(project().assets[0].versions.length, 0);
});

test("FLOW-19 生产动作层门禁：资产未确认时图片 / 声音入口一律拦下且不建任务", async () => {
    const { id, project } = projectAt("applied");
    const episodeId = useStudioStore.getState().createEpisode(id, "第一集", 30);
    assert.ok(episodeId);
    const shot = defaultShot(episodeId!, "", "1");
    useStudioStore.setState((state) => ({
        projects: state.projects.map((item) => (item.id === id
            ? { ...item, episodes: item.episodes.map((episode) => (episode.id === episodeId ? { ...episode, shots: [shot] } : episode)) }
            : item)),
    }));
    const reason = productionGateReason(project());
    assert.ok(reason, "未确认资产必须给出拦截原因");
    assert.match(reason, /资产/);
    const blockedImage = await runShotImage(id, episodeId!, shot.id);
    assert.equal(blockedImage.ok, false);
    assert.equal(blockedImage.blocked, true);
    const blockedAudio = await runShotAudio(id, episodeId!, shot.id, "audio");
    assert.equal(blockedAudio.ok, false);
    assert.equal(blockedAudio.blocked, true);
    assert.equal(useStudioTasks.getState().tasks.length, 0, "拦截时不得创建任何任务");
});