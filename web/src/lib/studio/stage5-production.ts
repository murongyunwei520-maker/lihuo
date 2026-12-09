import { builtinProviderName } from "@/constants/doubao-builtin";
import { effectiveProjectConfig, projectModelOption } from "@/lib/studio/model-profile";
import type { AiConfig } from "@/stores/use-config-store";
import type { DoubaoAccount } from "@/services/api/doubao-bridge";
import type { StudioEpisode, StudioProject } from "@/types/studio";
import type { StudioStoryboardHandoff } from "@/types/studio-production";

import { stage5ModelMeta, stage5ScopeLabel, stage5ScopeTargets, stage5VideoEffectiveParamValues, stage5VideoParamFields, stage5VideoParamSummary, stage5VideoPlanForShot, stage5VideoRequestOptions, type Stage5Preflight, type Stage5Scope } from "./stage5-workbench";

/**
 * Stage 5.2 视频正式生产计划：只在预检通过后生成。
 * 纯函数只读项目 / 交接快照 / 账号状态，不创建任务、不请求网络。
 */

export type Stage5VideoProductionTarget = {
    episodeId: string;
    episodeNumber: number;
    shotId: string;
    shotNumber: string;
    handoffId: string;
    storyboardVersion: number;
    storyboardSnapshotId: string;
    promptVersion: string;
    prompt: string;
    model: string;
    accountId: string;
    accountName: string;
    seconds: number;
    ratio: string;
    quality: string;
    params: Record<string, string>;
    requestOptions: Record<string, string>;
    references: string[];
    firstFrameRef: string;
    lastFrameRef: string;
    signature: string;
    warnings: string[];
};

export type Stage5VideoProductionPlan = {
    ready: boolean;
    blockers: string[];
    warnings: string[];
    scopeLabel: string;
    expectedCount: number;
    model: string;
    modelName: string;
    channelName: string;
    provider: "builtin" | "channel";
    accountId: string;
    accountName: string;
    accountPool: string;
    targets: Stage5VideoProductionTarget[];
    signature: string;
    estimate: string;
    checkedAt: string;
};

function stableHash(value: string) {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
}

function productionSignature(input: {
    projectId: string;
    episodeId: string;
    shotId: string;
    handoffId: string;
    storyboardVersion: number;
    promptVersion: string;
    model: string;
    accountId: string;
    params: Record<string, string>;
    references: string[];
}) {
    return `stage5-video-${stableHash(JSON.stringify(input))}`;
}

/** 显式核对 4F 交接中的镜头组、场景与资产绑定；缺字段就阻断，不从可编辑 StudioShot 补。 */
export function stage5ProductionHandoffBlockers(project: StudioProject, handoff: StudioStoryboardHandoff, episode: StudioEpisode, shotId: string): string[] {
    const reasons: string[] = [];
    if (handoff.projectId !== project.id) reasons.push("交接 projectId 与当前项目不一致");
    if (handoff.episodeId !== episode.id) reasons.push("交接 episodeId 与当前分集不一致");
    if (handoff.storyboardVersion !== episode.production?.storyboard?.storyboardVersion) reasons.push("交接 storyboardVersion 与当前正式分镜不一致");
    if (handoff.finalStatus.status !== "ready") reasons.push("交接最终状态不是 ready");
    const approved = handoff.shots.find((item) => item.shotId === shotId);
    if (!approved) return [...reasons, "镜头不在正式交接中"];
    if (approved.reviewStatus !== "approved") reasons.push("交接镜头审核状态不是 approved");
    if (!approved.shotGroupId) reasons.push("交接镜头缺少 shotGroupId");
    else if (!handoff.groups.some((group) => group.shotGroupId === approved.shotGroupId && group.shotIds.includes(shotId))) {
        reasons.push("交接镜头组缺失或未登记该镜头");
    }
    if (!approved.sceneId) reasons.push("交接镜头缺少 sceneId");
    else if (!handoff.scenes.some((scene) => scene.sceneId === approved.sceneId)) reasons.push("交接场景不在正式场景清单中");
    if (!approved.sceneBindings?.locationId) reasons.push("交接镜头缺少 sceneId / locationId");
    if (!approved.sceneBindings?.locationVariantId) reasons.push("交接镜头缺少 sceneVariantId");
    const scene = handoff.scenes.find((item) => item.sceneId === approved.sceneId);
    if (scene && approved.sceneBindings?.locationId && scene.locationId !== approved.sceneBindings.locationId) reasons.push("镜头场景与交接场景不一致");
    if (scene && approved.sceneBindings?.locationVariantId && scene.locationVariantId !== approved.sceneBindings.locationVariantId) reasons.push("镜头场景变体与交接场景不一致");
    if (approved.characterBindings?.some((binding) => !binding.characterId)) reasons.push("交接镜头存在未绑定 characterId 的人物");
    if (approved.outfitBindings?.some((binding) => !binding.characterId || !binding.outfitId)) reasons.push("交接镜头存在未绑定 outfitId 的服装");
    if (approved.propBindings?.some((binding) => !binding.propId)) reasons.push("交接镜头存在未绑定 propId 的道具");
    if (!handoff.generation?.shots?.[shotId]) reasons.push("交接缺少该镜头的生成快照");
    if (!approved.videoPrompt?.trim() && !handoff.generation?.shots?.[shotId]?.prompt?.trim()) reasons.push("交接缺少正式镜头提示词");
    const latestContinuity = handoff.continuity?.latestRun;
    if (latestContinuity) {
        if (latestContinuity.storyboardVersion !== handoff.storyboardVersion) reasons.push("连续性检查版本与交接分镜版本不一致");
        if (latestContinuity.counts?.error > 0) reasons.push(`连续性检查仍有 ${latestContinuity.counts.error} 个 error`);
    }
    if (handoff.continuity?.openIssues?.some((issue) => issue.level === "error")) reasons.push("交接连续性仍有未解决的 error");
    return [...new Set(reasons)];
}

function accountBlockers(input: {
    project: StudioProject;
    accounts: DoubaoAccount[];
    provider: "builtin" | "channel";
    builtinProvider: "doubao" | "dola" | null;
    accountPool: string;
}) {
    if (input.provider !== "builtin") return [] as string[];
    const accountId = input.project.settings.videoAccountId || "";
    if (!accountId) return [`项目还没有绑定${input.accountPool}账号；不会继承全局账号或自动换号。`];
    const overrides = input.project.episodes.flatMap((episode) => episode.shots.map((shot) => shot.videoAccountId || "")).filter(Boolean);
    if (overrides.some((id) => id !== accountId)) return ["部分镜头存在独立账号覆盖，与项目绑定账号不一致。"];
    const account = input.accounts.find((item) => item.id === accountId);
    if (!account) return [`项目绑定账号 ${accountId} 不在${input.accountPool}账号池中。`];
    if (!input.builtinProvider || account.provider !== input.builtinProvider) return [`账号「${account.name}」不属于当前模型的${input.accountPool}账号池。`];
    if (account.state.loggedIn !== true) return [`账号「${account.name}」登录状态${account.state.loggedIn === false ? "为未登录" : "未知"}；不会自动切换账号。`];
    const quota = [...(account.state.quotaBlocks ?? []), ...(account.state.quotaBlock ? [account.state.quotaBlock] : [])].find((item) => /video|视频/i.test(item.capability ?? ""));
    if (quota) return [`账号「${account.name}」视频额度受限：${quota.message}`];
    return [] as string[];
}

export function buildStage5VideoProductionPlan(input: {
    project: StudioProject;
    currentEpisode: StudioEpisode;
    config: AiConfig;
    scope: Stage5Scope;
    selectedEpisodeIds?: string[];
    selectedShotIds?: string[];
    currentShotId?: string;
    preflight: Stage5Preflight;
    accounts: DoubaoAccount[];
    handoffs: Record<string, StudioStoryboardHandoff>;
    unsavedReason?: string;
}): Stage5VideoProductionPlan {
    const option = projectModelOption(input.project, "video", input.config);
    const modelConfig = effectiveProjectConfig(input.project, "video", input.config);
    const meta = stage5ModelMeta(modelConfig, "video", option);
    const fields = stage5VideoParamFields(option);
    const targets = stage5ScopeTargets(input);
    const scopeLabel = stage5ScopeLabel({ ...input, count: targets.length, episodeCount: new Set(targets.map(({ episode }) => episode.id)).size });
    const blockers = [...input.preflight.blockers];
    const warnings = [...input.preflight.warnings];
    const accountId = input.project.settings.videoAccountId || "";
    const accountName = input.accounts.find((item) => item.id === accountId)?.name || "";
    blockers.push(...accountBlockers({ project: input.project, accounts: input.accounts, provider: meta.provider, builtinProvider: meta.builtinProvider, accountPool: meta.accountPool }));
    if (!input.preflight.ready) blockers.push("预检未通过，不能生成正式生产计划。");
    if (!targets.length) blockers.push(`${scopeLabel} 中没有可提交的镜头。`);
    if (input.preflight.expectedCount !== targets.length) blockers.push("预检镜头数量与当前生产范围不一致，请重新预检。");

    const productionTargets: Stage5VideoProductionTarget[] = [];
    for (const { episode, shot } of targets) {
        const handoff = input.handoffs[episode.id];
        if (!handoff) {
            blockers.push(`镜 ${shot.no}：正式交接缺失`);
            continue;
        }
        if (handoff.projectId !== input.project.id || handoff.episodeId !== episode.id) {
            blockers.push(`镜 ${shot.no}：交接项目或分集身份不一致`);
            continue;
        }
        const handoffBlockers = stage5ProductionHandoffBlockers(input.project, handoff, episode, shot.id);
        if (handoffBlockers.length) {
            blockers.push(`镜 ${shot.no}：${handoffBlockers.join(" / ")}`);
            continue;
        }
        const approved = handoff.shots.find((item) => item.shotId === shot.id);
        if (!approved) {
            blockers.push(`镜 ${shot.no}：交接缺少当前镜头`);
            continue;
        }
        const values = stage5VideoEffectiveParamValues({ project: input.project, option, fields, shot, handoff });
        const plan = stage5VideoPlanForShot({ project: input.project, episode, shot, model: option, values, fields, handoff });
        if (plan.blocked) {
            blockers.push(`镜 ${shot.no}：${plan.blocked}`);
            continue;
        }
        const handoffShot = handoff.generation?.shots?.[shot.id];
        if (!handoffShot?.prompt?.trim()) {
            blockers.push(`镜 ${shot.no}：交接缺少冻结提示词`);
            continue;
        }
        if (!handoffShot.firstFrameRef) {
            blockers.push(`镜 ${shot.no}：交接缺少首帧`);
            continue;
        }
        if (plan.references.some((ref) => !ref)) {
            blockers.push(`镜 ${shot.no}：参考图列表包含空引用`);
            continue;
        }
        const signature = productionSignature({
            projectId: input.project.id,
            episodeId: episode.id,
            shotId: shot.id,
            handoffId: handoff.handoffId,
            storyboardVersion: handoff.storyboardVersion,
            promptVersion: handoffShot.promptVersion,
            model: option,
            accountId: meta.provider === "builtin" ? accountId : "",
            params: plan.params,
            references: plan.references,
        });
        productionTargets.push({
            episodeId: episode.id,
            episodeNumber: episode.no ?? 0,
            shotId: shot.id,
            shotNumber: shot.no,
            handoffId: handoff.handoffId,
            storyboardVersion: handoff.storyboardVersion,
            storyboardSnapshotId: handoff.storyboardSnapshotId,
            promptVersion: handoffShot.promptVersion,
            prompt: plan.prompt,
            model: option,
            accountId: meta.provider === "builtin" ? accountId : "",
            accountName,
            seconds: plan.seconds,
            ratio: plan.ratio,
            quality: plan.quality,
            params: plan.params,
            requestOptions: stage5VideoRequestOptions(fields, values),
            references: plan.references,
            firstFrameRef: handoffShot.firstFrameRef,
            lastFrameRef: handoffShot.lastFrameRef,
            signature,
            warnings: plan.warnings,
        });
        warnings.push(...plan.warnings.map((warning) => `镜 ${shot.no}：${warning}`));
    }

    const signatures = new Set(productionTargets.map((target) => target.signature));
    if (signatures.size !== productionTargets.length) blockers.push("生产计划中存在重复镜头签名，已阻断。");
    const planSignature = `stage5-plan-${stableHash(JSON.stringify({
        projectId: input.project.id,
        scope: input.scope,
        selectedEpisodeIds: input.selectedEpisodeIds ?? [],
        selectedShotIds: input.selectedShotIds ?? [],
        currentShotId: input.currentShotId ?? "",
        model: option,
        accountId: meta.provider === "builtin" ? accountId : "",
        targets: productionTargets.map((target) => target.signature),
    }))}`;

    return {
        ready: blockers.length === 0,
        blockers: [...new Set(blockers)],
        warnings: [...new Set(warnings)],
        scopeLabel,
        expectedCount: targets.length,
        model: option,
        modelName: meta.modelName,
        channelName: meta.channelName,
        provider: meta.provider,
        accountId,
        accountName,
        accountPool: meta.accountPool,
        targets: productionTargets,
        signature: planSignature,
        estimate: meta.provider === "builtin"
            ? "额度未知：桥接没有余额查询接口；提交前需在账号后台人工确认，系统不会显示为充足。"
            : "渠道模型由对应服务结算，本计划不伪造预计消耗。",
        checkedAt: input.preflight.checkedAt,
    };
}

/** 确认弹窗展示用的稳定摘要；不包含任何认证信息。 */
export function stage5VideoProductionSummary(plan: Stage5VideoProductionPlan) {
    return [
        `${plan.modelName || plan.model || "未选择模型"} · ${plan.channelName || "未声明渠道"}`,
        plan.provider === "builtin" ? `${plan.accountPool} · ${plan.accountName || "未绑定项目账号"}` : "渠道凭证（不读取浏览器账号池）",
        `${plan.expectedCount} 镜 · ${plan.scopeLabel}`,
        plan.estimate,
    ];
}

export function stage5VideoProductionParams(plan: Stage5VideoProductionPlan) {
    const target = plan.targets[0];
    if (!target) return "无";
    return stage5VideoParamSummary({
        model: target.model,
        values: { ratio: target.ratio, duration: target.seconds },
        fields: [{ key: "ratio", label: "比例", type: "select", defaultValue: "自动", group: "视频" }, { key: "duration", label: "时长", type: "slider", defaultValue: 5, group: "视频" }],
        referenceCount: target.references.length,
    });
}
