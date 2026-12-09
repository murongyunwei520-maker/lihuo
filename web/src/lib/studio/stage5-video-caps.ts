import type { DoubaoVideoCapsSnapshot } from "@/services/api/doubao-bridge";

/**
 * Stage 5.2.1 能力快照校验：缓存、stale、真实刷新必须是三种不同的事实。
 * 正式提交前要求 source=live；旧缓存只能展示，不能冒充实时能力。
 */

export type Stage5VideoCapsTarget = {
    model: string;
    ratio: string;
    seconds: number;
    quality: string;
};

export type Stage5VideoCapsCheck = {
    ok: boolean;
    status: "pass" | "warn" | "block";
    message: string;
    warnings: string[];
};

function modelOptionName(value: string) {
    const trimmed = value.trim();
    return trimmed.includes("::") ? trimmed.split("::").pop()!.trim() : trimmed;
}

function displayTime(value: string | null | undefined) {
    if (!value) return "未知时间";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

export function checkStage5VideoCaps(input: {
    snapshot?: DoubaoVideoCapsSnapshot;
    targets: Stage5VideoCapsTarget[];
    requireLive: boolean;
}): Stage5VideoCapsCheck {
    const warnings: string[] = [];
    const snapshot = input.snapshot;
    if (!snapshot) {
        return { ok: false, status: "block", message: "未取得视频能力快照：无法确认豆包页面能力，已阻断新任务提交。", warnings };
    }
    if (snapshot.stale) {
        return {
            ok: false,
            status: "block",
            message: `视频能力快照已过期（readAt ${displayTime(snapshot.caps.readAt)}）：刷新失败时保留旧快照，但不能用于新任务提交。`,
            warnings,
        };
    }
    if (input.requireLive && snapshot.source !== "live") {
        return {
            ok: false,
            status: "block",
            message: `视频能力快照来自${snapshot.source === "cache" ? "缓存" : "旧快照"}，不是本次真实刷新：正式提交前必须刷新成功。`,
            warnings,
        };
    }
    if (snapshot.source !== "live") {
        warnings.push(`能力快照来自${snapshot.source === "cache" ? "缓存" : "旧快照"}（readAt ${displayTime(snapshot.caps.readAt)}），不是实时能力。`);
    }
    if (!input.targets.length) {
        return { ok: false, status: "block", message: "没有可核对的镜头参数：已阻断新任务提交。", warnings };
    }
    for (const target of input.targets) {
        const modelName = modelOptionName(target.model);
        if (!snapshot.caps.model.options.includes(modelName)) {
            return { ok: false, status: "block", message: `模型 ${modelName} 不在当前豆包视频能力快照中（可选：${snapshot.caps.model.options.join(" / ") || "无"}）。`, warnings };
        }
        if (target.ratio !== "自动" && !snapshot.caps.ratio.options.includes(target.ratio)) {
            return { ok: false, status: "block", message: `比例 ${target.ratio} 不在当前豆包视频能力快照中（可选：${snapshot.caps.ratio.options.join(" / ") || "无"}）。`, warnings };
        }
        const min = snapshot.caps.duration.min;
        const max = snapshot.caps.duration.max;
        if (!Number.isFinite(target.seconds) || min == null || max == null || target.seconds < min || target.seconds > max) {
            return {
                ok: false,
                status: "block",
                message: `时长 ${Number.isFinite(target.seconds) ? `${target.seconds}s` : "无效"} 不在当前豆包视频能力快照范围 ${min ?? "?"}–${max ?? "?"}s 内。`,
                warnings,
            };
        }
        if (target.quality !== "自动") {
            const supported = snapshot.caps.resolution?.supported === true;
            const options = snapshot.caps.resolution?.options ?? [];
            if (!supported || !options.some((option) => option.toLowerCase() === target.quality.toLowerCase())) {
                return {
                    ok: false,
                    status: "block",
                    message: `分辨率 ${target.quality} 无法由豆包视频面板确认${supported ? `（可选：${options.join(" / ")}）` : "（面板没有分辨率控件）"}：不能把未生效的分辨率当成实际请求参数。`,
                    warnings,
                };
            }
        }
    }
    return {
        ok: true,
        status: warnings.length ? "warn" : "pass",
        message: `能力快照与 ${input.targets.length} 个镜头的模型 / 比例 / 时长一致；来源 ${snapshot.source}，readAt ${displayTime(snapshot.caps.readAt)}。`,
        warnings: [...new Set(warnings)],
    };
}
