import type {
    StudioAsset,
    StudioAssetPlan,
    StudioAssetPlanItem,
    StudioFlowConfirmations,
    StudioProject,
    StudioScriptOrigin,
} from "@/types/studio";

// 剧本起点 → AI 分析 → 资产确认 → 分集分镜生产 的纯判定层。
// 这里不读 store、不发请求；页面和业务动作共用同一套门禁，避免各处各判一次。

export type StudioFlowNextAction =
    | "import_script"
    | "confirm_script"
    | "analyze"
    | "confirm_analysis"
    | "extract_assets"
    | "apply_assets"
    | "generate_assets"
    | "confirm_assets"
    | "produce";

export type StudioFlowGate = {
    /** 旧项目豁免：沿用既有生产流程，不强制重走剧本起点。 */
    legacy: boolean;
    scriptReady: boolean;
    scriptConfirmed: boolean;
    analysisReady: boolean;
    analysisConfirmed: boolean;
    planReady: boolean;
    assetsApplied: boolean;
    assetsConfirmed: boolean;
    /** 已有正式参考图的资产数。 */
    assetImageCount: number;
    productionAllowed: boolean;
    nextAction: StudioFlowNextAction;
    reasons: string[];
};

export const STUDIO_FLOW_ACTION_LABEL: Record<StudioFlowNextAction, string> = {
    import_script: "上传剧本或写一段灵感",
    confirm_script: "确认剧本",
    analyze: "开始 AI 剧本分析",
    confirm_analysis: "确认分析结果",
    extract_assets: "提取资产清单",
    apply_assets: "确认资产设定并建档",
    generate_assets: "生成资产参考图",
    confirm_assets: "确认资产，放行生产",
    produce: "进入分镜与制作",
};

export function emptyScriptOrigin(kind: StudioScriptOrigin["kind"] = "upload"): StudioScriptOrigin {
    return { kind, updatedAt: new Date().toISOString() };
}

export function emptyFlowConfirmations(): StudioFlowConfirmations {
    return {};
}

/** 人物本体资产：造型与状态都挂在它下面。旧资产没有 layer，按本体处理。 */
export function identityAssets(project: StudioProject): StudioAsset[] {
    return project.assets.filter((asset) => asset.kind === "character" && (asset.layer ?? "identity") === "identity" && !asset.archived);
}

export function childAssetsOf(project: StudioProject, ownerAssetId: string): StudioAsset[] {
    return project.assets.filter((asset) => asset.ownerAssetId === ownerAssetId && !asset.archived);
}

/** 生成造型 / 状态图时要继承的本体参考图。 */
export function ownerReferenceKey(project: StudioProject, asset: StudioAsset): string | undefined {
    if (!asset.ownerAssetId || asset.ownerAssetId === asset.id) return undefined;
    return project.assets.find((item) => item.id === asset.ownerAssetId)?.officialRef || undefined;
}

export function scriptConfirmed(project: StudioProject): boolean {
    const origin = project.scriptOrigin;
    const novel = project.novel;
    if (!origin?.confirmedAt || !novel || novel.status !== "ready" || !novel.chapters.length) return false;
    return origin.confirmedHash === novel.file.hash;
}

export function resolveStudioFlow(project: StudioProject): StudioFlowGate {
    const confirmations = project.flowConfirmations ?? {};
    const novel = project.novel;
    const legacy = Boolean(confirmations.legacyBypassAt) || Boolean(project.legacySequenceId);
    const scriptReady = Boolean(novel && novel.status === "ready" && novel.chapters.length);
    const confirmedScript = scriptConfirmed(project);
    const analysis = project.novelAnalysis;
    const analysisReady = Boolean(analysis && (analysis.characters.length || analysis.scenes.length || analysis.events.length));
    const analysisConfirmed = Boolean(confirmations.analysisConfirmedAt && analysis && confirmations.analysisVersion === analysis.version);
    const plan = project.assetPlan;
    const planReady = Boolean(plan && plan.items.length);
    const assetsApplied = Boolean(plan?.appliedAt);
    const assetImageCount = project.assets.filter((asset) => !asset.archived && asset.officialRef).length;
    const assetsConfirmed = Boolean(confirmations.assetsConfirmedAt);

    const reasons: string[] = [];
    let nextAction: StudioFlowNextAction = "produce";
    if (!scriptReady) {
        nextAction = "import_script";
        reasons.push("还没有可解析的剧本正文：上传 DOCX / PDF / TXT，或用灵感创作生成一份。");
    } else if (!confirmedScript) {
        nextAction = "confirm_script";
        reasons.push("剧本尚未确认；确认前不会发起任何分析调用。");
    } else if (!analysisReady) {
        nextAction = "analyze";
        reasons.push("还没有 AI 分析结果：人物、场景、道具与世界观都来自完整剧本分析。");
    } else if (!analysisConfirmed) {
        nextAction = "confirm_analysis";
        reasons.push("分析结果尚未确认；可以直接修改、添加或删除后再确认。");
    } else if (!planReady) {
        nextAction = "extract_assets";
        reasons.push("还没有资产清单：先从分析结果提取人物本体、场景与道具。");
    } else if (!assetsApplied) {
        nextAction = "apply_assets";
        reasons.push("资产清单尚未确认建档；建档只写设定，不会生成图片。");
    } else if (!assetImageCount) {
        nextAction = "generate_assets";
        reasons.push("资产还没有任何正式参考图；先选择生成形式再出图。");
    } else if (!assetsConfirmed) {
        nextAction = "confirm_assets";
        reasons.push("资产尚未确认；确认后才放行分集剧本、分镜与视频生产。");
    }

    return {
        legacy,
        scriptReady,
        scriptConfirmed: confirmedScript,
        analysisReady,
        analysisConfirmed,
        planReady,
        assetsApplied,
        assetsConfirmed,
        assetImageCount,
        productionAllowed: legacy || assetsConfirmed,
        nextAction,
        reasons,
    };
}

/**
 * 业务动作层的生产门禁：任何会消耗额度的分集 / 分镜 / 首帧 / 视频 / 声音入口都先问这里。
 * 返回空串表示放行；旧项目与已确认资产的项目一律放行，不重复拦截。
 */
export function productionGateReason(project: StudioProject): string {
    const flow = resolveStudioFlow(project);
    if (flow.productionAllowed) return "";
    const detail = flow.reasons[0] ?? "";
    return `资产尚未确认，不能进入生产：请先「${STUDIO_FLOW_ACTION_LABEL[flow.nextAction]}」。${detail}`;
}

/** 归一化资产清单；只补默认字段，不丢用户已做的增删改。 */
export function normalizeAssetPlan(value: StudioAssetPlan | undefined): StudioAssetPlan | undefined {
    if (!value || typeof value !== "object" || !Array.isArray(value.items)) return undefined;
    const items = value.items
        .filter((item) => item && typeof item.id === "string" && typeof item.name === "string")
        .map<StudioAssetPlanItem>((item) => ({
            id: item.id,
            kind: item.kind === "scene" || item.kind === "prop" || item.kind === "costume" ? item.kind : "character",
            layer: item.layer === "look" || item.layer === "state" ? item.layer : item.kind === "character" ? "identity" : undefined,
            name: item.name,
            role: item.role ?? "",
            description: item.description ?? "",
            age: item.age ?? "",
            face: item.face ?? "",
            hair: item.hair ?? "",
            body: item.body ?? "",
            costume: item.costume ?? "",
            layout: item.layout ?? "",
            environment: item.environment ?? "",
            material: item.material ?? "",
            stageLabel: item.stageLabel,
            episodeNos: Array.isArray(item.episodeNos) ? item.episodeNos.filter((no) => Number.isFinite(no)) : undefined,
            ownerItemId: item.ownerItemId,
            source: item.source,
            origin: item.origin === "manual" ? "manual" : "analysis",
            decision: item.decision === "accepted" || item.decision === "rejected" ? item.decision : "pending",
            assetId: item.assetId,
        }));
    return {
        version: Number(value.version) || 1,
        analysisVersion: value.analysisVersion,
        updatedAt: value.updatedAt ?? new Date().toISOString(),
        appliedAt: value.appliedAt,
        episodeSuggestion: value.episodeSuggestion && Number.isFinite(value.episodeSuggestion.count) ? value.episodeSuggestion : undefined,
        items,
    };
}

export function normalizeScriptOrigin(value: StudioScriptOrigin | undefined): StudioScriptOrigin | undefined {
    if (!value || typeof value !== "object") return undefined;
    const inspiration = value.inspiration;
    return {
        kind: value.kind === "inspiration" ? "inspiration" : "upload",
        confirmedAt: value.confirmedAt,
        confirmedHash: value.confirmedHash,
        updatedAt: value.updatedAt ?? new Date().toISOString(),
        inspiration: inspiration && typeof inspiration === "object"
            ? {
                  ...inspiration,
                  idea: inspiration.idea ?? "",
                  requirements: inspiration.requirements ?? "",
                  text: inspiration.text ?? "",
                  versions: Array.isArray(inspiration.versions) ? inspiration.versions : [],
                  // 刷新后浏览器内的请求已经不存在；只标中断，不自动重提。
                  status: inspiration.status === "running" ? "cancelled" : inspiration.status ?? "idle",
                  error: inspiration.status === "running" ? "页面刷新后生成中断；请重新生成或改用上传剧本" : inspiration.error,
              }
            : undefined,
    };
}

export function normalizeFlowConfirmations(value: StudioFlowConfirmations | undefined): StudioFlowConfirmations {
    if (!value || typeof value !== "object") return {};
    return {
        analysisConfirmedAt: value.analysisConfirmedAt,
        analysisVersion: value.analysisVersion,
        assetsConfirmedAt: value.assetsConfirmedAt,
        legacyBypassAt: value.legacyBypassAt,
    };
}