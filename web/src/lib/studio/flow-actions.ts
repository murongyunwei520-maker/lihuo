import { createAsset, nowIso } from "./factory";
import { resolveStudioFlow } from "./flow";
import { findProject, useStudioStore } from "@/stores/use-studio-store";
import type { StudioAsset, StudioAssetPlan, StudioAssetPlanItem, StudioProject, StudioScriptOrigin } from "@/types/studio";

// 阶段确认动作：每个阶段都必须由用户显式确认后才写状态；这里不发起任何模型调用。

export type FlowActionResult = { ok: boolean; error?: string; created?: number; updated?: number; warning?: string };

function patchProject(projectId: string, patch: Partial<StudioProject>) {
    useStudioStore.setState((state) => ({
        projects: state.projects.map((project) => (project.id === projectId ? { ...project, ...patch, updatedAt: nowIso() } : project)),
    }));
}

export function updateScriptOrigin(projectId: string, updater: (current: StudioScriptOrigin | undefined) => StudioScriptOrigin | undefined) {
    const project = findProject(projectId);
    if (!project) return;
    patchProject(projectId, { scriptOrigin: updater(project.scriptOrigin) });
}

/** 确认当前剧本正文；原文变化后 hash 不再匹配，确认自动失效。 */
export function confirmScriptOrigin(projectId: string, kind: StudioScriptOrigin["kind"]): FlowActionResult {
    const project = findProject(projectId);
    const novel = project?.novel;
    if (!project) return { ok: false, error: "项目不存在" };
    if (!novel || novel.status !== "ready" || !novel.chapters.length) return { ok: false, error: "还没有可解析的剧本正文" };
    const now = nowIso();
    patchProject(projectId, {
        scriptOrigin: { ...(project.scriptOrigin ?? { updatedAt: now }), kind, confirmedAt: now, confirmedHash: novel.file.hash, updatedAt: now },
    });
    return { ok: true };
}

export function updateAssetPlan(projectId: string, updater: (current: StudioAssetPlan | undefined) => StudioAssetPlan | undefined) {
    const project = findProject(projectId);
    if (!project) return;
    patchProject(projectId, { assetPlan: updater(project.assetPlan) });
}

export function confirmAnalysis(projectId: string): FlowActionResult {
    const project = findProject(projectId);
    if (!project) return { ok: false, error: "项目不存在" };
    if (!project.novelAnalysis) return { ok: false, error: "还没有分析结果可确认" };
    patchProject(projectId, {
        flowConfirmations: { ...(project.flowConfirmations ?? {}), analysisConfirmedAt: nowIso(), analysisVersion: project.novelAnalysis.version },
    });
    return { ok: true };
}

function assetPatchFromItem(item: StudioAssetPlanItem, ownerId?: string): Partial<StudioAsset> {
    return {
        name: item.name,
        role: item.role,
        description: item.description,
        age: item.age,
        face: item.face,
        hair: item.hair,
        body: item.body,
        costume: item.costume,
        layout: item.layout,
        environment: item.environment,
        material: item.material,
        layer: item.kind === "character" ? item.layer ?? "identity" : undefined,
        ownerAssetId: ownerId,
        stageLabel: item.stageLabel,
        episodeNos: item.episodeNos,
        origin: item.origin === "manual" ? "manual" : "analysis",
        sourceId: item.source?.id,
        settingConfirmedAt: nowIso(),
    };
}

/**
 * 用户确认资产清单后落成正式资产：只写设定，不生成任何图片、不消耗额度。
 * 已存在的资产按清单更新设定，不会删除用户已生成的参考图与版本。
 */
export function applyAssetPlan(projectId: string): FlowActionResult {
    const project = findProject(projectId);
    if (!project) return { ok: false, error: "项目不存在" };
    const plan = project.assetPlan;
    if (!plan || !plan.items.length) return { ok: false, error: "资产清单为空" };
    const accepted = plan.items.filter((item) => item.decision !== "rejected" && item.name.trim());
    if (!accepted.length) return { ok: false, error: "清单里没有任何被采纳的资产" };

    const assets = [...project.assets];
    const idByItem = new Map<string, string>();
    let created = 0;
    let updated = 0;

    // 先建本体，再建造型/状态，保证 ownerAssetId 指向真实资产。
    const ordered = [...accepted].sort((left, right) => Number(Boolean(left.ownerItemId)) - Number(Boolean(right.ownerItemId)));
    for (const item of ordered) {
        const patch = assetPatchFromItem(item, item.ownerItemId ? idByItem.get(item.ownerItemId) : undefined);
        const existingIndex = assets.findIndex((asset) => (item.assetId && asset.id === item.assetId) || (asset.kind === item.kind && asset.name === item.name && (asset.layer ?? "identity") === (item.layer ?? "identity")));
        if (existingIndex >= 0) {
            const existing = assets[existingIndex];
            assets[existingIndex] = { ...existing, ...patch, layer: existing.layer ?? patch.layer, updatedAt: nowIso() };
            idByItem.set(item.id, existing.id);
            updated += 1;
            continue;
        }
        const asset = { ...createAsset(item.kind, item.name), ...patch } as StudioAsset;
        assets.push(asset);
        idByItem.set(item.id, asset.id);
        created += 1;
    }

    const now = nowIso();
    const nextPlan: StudioAssetPlan = {
        ...plan,
        appliedAt: now,
        updatedAt: now,
        items: plan.items.map((item) => (idByItem.has(item.id) ? { ...item, decision: "accepted", assetId: idByItem.get(item.id) } : item)),
    };
    patchProject(projectId, { assets, assetPlan: nextPlan });
    useStudioStore.getState().setStepState(projectId, "assets", "waiting_review");
    return { ok: true, created, updated };
}

/** 确认视觉资产，放行分集剧本、分镜与视频生产。 */
export function confirmAssets(projectId: string): FlowActionResult {
    const project = findProject(projectId);
    if (!project) return { ok: false, error: "项目不存在" };
    if (!project.assets.length) return { ok: false, error: "还没有任何资产" };
    const missing = project.assets.filter((asset) => !asset.archived && !asset.officialRef);
    patchProject(projectId, {
        flowConfirmations: { ...(project.flowConfirmations ?? {}), assetsConfirmedAt: nowIso() },
    });
    useStudioStore.getState().setStepState(projectId, "assets", "completed");
    return { ok: true, warning: missing.length ? `还有 ${missing.length} 个资产没有正式参考图，下游镜头会缺少一致性参考` : undefined };
}

/** 采纳模型给出的分集建议；只写改编设置，不触发任何生成。 */
export function acceptEpisodeSuggestion(projectId: string): FlowActionResult {
    const project = findProject(projectId);
    const suggestion = project?.assetPlan?.episodeSuggestion;
    if (!project || !suggestion) return { ok: false, error: "没有可采纳的分集建议" };
    const now = nowIso();
    useStudioStore.getState().updateAdaptation(projectId, (current) => ({
        ...current,
        settings: { ...current.settings, targetEpisodes: suggestion.count, updatedAt: now },
        updatedAt: now,
    }));
    patchProject(projectId, {
        assetPlan: { ...project.assetPlan!, episodeSuggestion: { ...suggestion, acceptedAt: now }, updatedAt: now },
    });
    return { ok: true };
}

/** 旧项目显式豁免新门禁；只记录决定，不改任何既有内容。 */
export function bypassFlowForLegacyProject(projectId: string): FlowActionResult {
    const project = findProject(projectId);
    if (!project) return { ok: false, error: "项目不存在" };
    patchProject(projectId, { flowConfirmations: { ...(project.flowConfirmations ?? {}), legacyBypassAt: nowIso() } });
    return { ok: true };
}

export function flowOf(projectId: string) {
    const project = findProject(projectId);
    return project ? resolveStudioFlow(project) : undefined;
}