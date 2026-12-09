// 资产批量出图的纯计划层：只决定「这次要生成哪些资产、各自什么形式、什么比例、谁被拦下」，
// 不读任务队列、不发请求。业务动作层按这份计划逐个创建任务，产物仍写回各自资产。
import type { StudioAsset, StudioCharacterForm, StudioProject } from "@/types/studio";

import { assetRatioOf } from "./prompt";

/** 单次批量上限：任务记录本身还有 300 条上限，这里只防手滑全选。 */
export const ASSET_BATCH_MAX = 60;

export type AssetBatchBlocked = { assetId: string; name: string; reason: string };

export type AssetBatchItem = {
    assetId: string;
    name: string;
    kind: StudioAsset["kind"];
    layer: StudioAsset["layer"];
    /** 人物才有：本次批量使用的生成形式。 */
    form?: StudioCharacterForm;
    ratio: string;
    /** 还没有正式参考图：生成成功会自动设为正式，而不是只进候选。 */
    firstImage: boolean;
};

export type AssetBatchPlan = {
    items: AssetBatchItem[];
    blocked: AssetBatchBlocked[];
};

/**
 * 批量计划：去重、按资产类型校验、继承项目/资产比例。
 * 旧项目（已豁免新流程）没选生成形式时按立绘处理，与单张生成保持一致，避免旧资产被批量卡住。
 */
export function planAssetBatch(
    project: StudioProject,
    assetIds: string[],
    options?: { forms?: Record<string, StudioCharacterForm> },
): AssetBatchPlan {
    const legacyFlow = Boolean(project.flowConfirmations?.legacyBypassAt) || Boolean(project.legacySequenceId);
    const seen = new Set<string>();
    const items: AssetBatchItem[] = [];
    const blocked: AssetBatchBlocked[] = [];
    for (const assetId of assetIds) {
        if (seen.has(assetId)) continue;
        seen.add(assetId);
        const asset = project.assets.find((item) => item.id === assetId);
        if (!asset) {
            blocked.push({ assetId, name: assetId, reason: "资产不存在" });
            continue;
        }
        if (asset.archived) {
            blocked.push({ assetId, name: asset.name, reason: "资产已归档，不参与批量生成" });
            continue;
        }
        const layer = asset.layer ?? "identity";
        let form: StudioCharacterForm | undefined;
        if (asset.kind === "character") {
            form = options?.forms?.[asset.id] ?? asset.generationForm ?? (legacyFlow ? "portrait" : undefined);
            if (!form) {
                blocked.push({ assetId, name: asset.name, reason: "还没有选择人物生成形式（人物立绘 / 基础角色版 / 脸身分离角色版）" });
                continue;
            }
            if (layer !== "identity") {
                const owner = project.assets.find((item) => item.id === asset.ownerAssetId);
                if (!owner) {
                    blocked.push({ assetId, name: asset.name, reason: "造型 / 状态未绑定所属人物本体" });
                    continue;
                }
                if (!owner.officialRef) {
                    blocked.push({ assetId, name: asset.name, reason: `所属人物「${owner.name}」还没有正式参考图，换装会换脸` });
                    continue;
                }
            }
        }
        if (items.length >= ASSET_BATCH_MAX) {
            blocked.push({ assetId, name: asset.name, reason: `单次批量最多 ${ASSET_BATCH_MAX} 个资产` });
            continue;
        }
        items.push({
            assetId: asset.id,
            name: asset.name,
            kind: asset.kind,
            layer,
            ...(form ? { form } : {}),
            ratio: assetRatioOf(project, asset),
            firstImage: !asset.officialRef,
        });
    }
    return { items, blocked };
}
