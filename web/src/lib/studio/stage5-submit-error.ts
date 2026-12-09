// Stage 5.3.1 R2：远端视频创建失败的提交语义分类。
// Stage 5.3.2 P1：按 Adapter 收紧，不能因为 HTTP 4xx 就认为远端没有创建任务。
// 目标不是“猜错误文案”，而是回答一个问题：该 Adapter 的协议能否证明远端没有创建任务？
// - not_sent：请求一定没有发出（本地校验 / 参考素材读取失败）；
// - rejected：请求已发出，且 Adapter 明确返回协议定义的拒绝，没有创建任务；
// - unknown：请求可能已到达远端，或响应结构 / 代理层不可识别；只能核对原任务，禁止自动重试；
// - aborted：用户主动取消；走取消状态，不当作远端失败，也不自动重试。

import { BridgeRequestError } from "@/services/api/doubao-bridge";
import { isAdapterProtocolRejectStatus, isVideoSubmitErrorLike, type VideoSubmitAdapter, type VideoSubmitResponseSource } from "@/services/api/video-submit-error";

export { isAdapterProtocolRejectStatus };

export type Stage5SubmitVerdict = "not_sent" | "rejected" | "unknown" | "aborted";

export type Stage5SubmitClassification = {
    verdict: Stage5SubmitVerdict;
    reason: string;
    status?: number;
    adapter?: VideoSubmitAdapter;
};

/**
 * 可以证明“远端没有创建任务”的 HTTP 状态。
 * 408（请求超时）、409（冲突语义不明确）、425（过早）不在此列，必须保持 unknown。
 * 通用兜底也只能使用与 generic Adapter 相同的保守 allowlist，不能把 4xx 区间整体当成拒绝。
 */
export function isDefiniteRemoteRejectStatus(status: number) {
    return isAdapterProtocolRejectStatus("generic", status);
}

/**
 * Adapter 协议里能明确表示“请求没有创建任务”的状态，具体规则由 video-submit-error 统一维护。
 * 代理层常见的 401/403/404/407/413/414/431 等不进入 allowlist，避免代理改写被误判。
 */

function errorName(error: unknown) {
    return error && typeof error === "object" ? String((error as { name?: unknown }).name ?? "") : "";
}

function axiosLikeStatus(error: unknown) {
    const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
    return typeof status === "number" ? status : undefined;
}

function axiosLikeRequestSent(error: unknown) {
    if (!error || typeof error !== "object") return false;
    const record = error as { request?: unknown; code?: unknown };
    if (record.request !== undefined) return true;
    return ["ERR_NETWORK", "ECONNABORTED", "ETIMEDOUT", "ECONNRESET"].includes(String(record.code ?? ""));
}

export function classifyStage5SubmitError(error: unknown): Stage5SubmitClassification {
    if (isVideoSubmitErrorLike(error)) {
        const status = (error as { status?: unknown }).status;
        const statusValue = typeof status === "number" ? status : undefined;
        const adapter = (error as { adapter?: VideoSubmitAdapter }).adapter ?? "generic";
        if (error.phase === "before_request") {
            return {
                verdict: "not_sent",
                reason: "本地提交前失败：请求尚未发出",
                ...(statusValue ? { status: statusValue } : {}),
                adapter,
            };
        }
        // Adapter 已明确声明“不是协议拒绝”（例如代理层 4xx 改写）：无论状态码都不能判为未创建。
        if ((error as { protocolRejected?: unknown }).protocolRejected === false) {
            return {
                verdict: "unknown",
                reason: statusValue ? `请求已发出但 Adapter 未确认协议拒绝（HTTP ${statusValue}）` : "请求已发出但 Adapter 未确认协议拒绝",
                ...(statusValue ? { status: statusValue } : {}),
                adapter,
            };
        }
        // Stage 5.3.3：即使调用方声明 protocolRejected=true，只要明确标记响应来自代理 / 网关 /
        // Bridge / 未知层，也不能进入 failed_before_remote。只有 upstream 才能证明上游协议拒绝。
        const responseSource = (error as { responseSource?: VideoSubmitResponseSource }).responseSource;
        if (responseSource && responseSource !== "upstream") {
            return {
                verdict: "unknown",
                reason: statusValue
                    ? `请求已发出但响应来源为 ${responseSource}，不能证明上游未创建（HTTP ${statusValue}）`
                    : `请求已发出但响应来源为 ${responseSource}，不能证明上游未创建`,
                ...(statusValue ? { status: statusValue } : {}),
                adapter,
            };
        }
        const declaredProtocolRejected = (error as { protocolRejected?: unknown }).protocolRejected;
        const protocolRejected = declaredProtocolRejected === true;
        // 即使调用方声明 protocolRejected=true，也必须落在该 Adapter 的协议 allowlist 内；
        // 防止上游包装层把代理 403/404/407 或插件任意错误误标成“远端未创建”。
        const definitelyRejected = protocolRejected
            && typeof statusValue === "number"
            && isAdapterProtocolRejectStatus(adapter, statusValue);
        const statusCanReject = declaredProtocolRejected === undefined
            ? isAdapterProtocolRejectStatus(adapter, statusValue ?? 0)
            : definitelyRejected;
        if (statusValue && (definitelyRejected || statusCanReject)) {
            return { verdict: "rejected", reason: `${adapter} 明确拒绝（HTTP ${statusValue}）`, status: statusValue, adapter };
        }
        return {
            verdict: "unknown",
            reason: statusValue ? `请求已发出但结果不确定（HTTP ${statusValue}）` : "请求已发出但未拿到可判定的响应",
            ...(statusValue ? { status: statusValue } : {}),
            adapter,
        };
    }
    if (error instanceof BridgeRequestError) {
        if (error.ambiguous) {
            return {
                verdict: "unknown",
                reason: "桥接错误被标记为不确定：无法确认远端是否已创建任务",
                ...(error.status ? { status: error.status } : {}),
                adapter: "doubao-bridge",
            };
        }
        if (error.status === 0) {
            return { verdict: "unknown", reason: "桥接网络中断：无法确认远端是否已创建任务", adapter: "doubao-bridge" };
        }
        if (isAdapterProtocolRejectStatus("doubao-bridge", error.status)) {
            return {
                verdict: "rejected",
                reason: `桥接返回明确协议拒绝（HTTP ${error.status}）`,
                status: error.status,
                adapter: "doubao-bridge",
            };
        }
        return {
            verdict: "unknown",
            reason: `桥接请求结果不确定（HTTP ${error.status}）`,
            status: error.status,
            adapter: "doubao-bridge",
        };
    }
    if (errorName(error) === "AbortError") {
        return { verdict: "aborted", reason: "用户取消：请求可能已发出，交由取消状态处理" };
    }
    if (errorName(error) === "TimeoutError") {
        return { verdict: "unknown", reason: "请求超时：可能已到达远端" };
    }
    const status = axiosLikeStatus(error);
    if (typeof status === "number") {
        if (isDefiniteRemoteRejectStatus(status)) {
            return { verdict: "rejected", reason: `远端明确拒绝（HTTP ${status}）`, status, adapter: "generic" };
        }
        return { verdict: "unknown", reason: `远端响应不确定（HTTP ${status}）`, status, adapter: "generic" };
    }
    if (axiosLikeRequestSent(error)) {
        return { verdict: "unknown", reason: "网络请求已发出但没有可判定响应" };
    }
    // 未识别错误一律 fail-safe 到 unknown：不能因为错误文字像“本地失败”就允许自动重试。
    return { verdict: "unknown", reason: "未识别的提交错误：按结果不确定处理" };
}

/** 只有明确能证明远端没有创建任务时，才允许进入 failed_before_remote。 */
export function isDefiniteSubmitNotCreated(error: unknown) {
    const verdict = classifyStage5SubmitError(error).verdict;
    return verdict === "not_sent" || verdict === "rejected";
}
