import type { DoubaoJob } from "@/services/api/doubao-bridge";
import type { StudioTask, StudioTaskRemoteCheck, StudioTaskStatus, StudioTaskSubmitState } from "@/types/studio";

/**
 * Stage 5.2.1 远端核对：只查询原远端任务，绝不创建新任务。
 * 这一层是纯映射，真实 getJob 调用在 actions.ts，便于单独验证状态迁移。
 */

export type RemoteTaskOutcome =
    | { kind: "active"; jobStatus: "queued" | "running"; message: string }
    | { kind: "succeeded"; jobStatus: "succeeded"; fileIndex: number; message: string }
    | { kind: "failed"; jobStatus: "failed"; message: string }
    | { kind: "unknown"; jobStatus: "not_found" | "query_failed"; message: string };

export function canCheckRemoteTask(task: Pick<StudioTask, "kind" | "status" | "remote">) {
    return task.kind === "video"
        && task.status === "unknown"
        && Boolean(task.remote?.taskId)
        && task.remote?.provider === "doubao";
}

/** 远端 ID 必须来自原任务记录；没有 ID 时不能伪造查询入口。 */
export function remoteCheckBlocker(task: Pick<StudioTask, "kind" | "status" | "remote">) {
    if (task.kind !== "video") return "只有视频任务可以核对远端。";
    if (!task.remote?.taskId) return "这条任务没有远端任务 ID；远端提交结果未知，需要人工确认，不能伪造核对入口。";
    if (task.remote.provider !== "doubao") return `当前没有 ${task.remote.provider} 的远端查询接口，无法核对。`;
    if (task.status !== "unknown") return "核对远端只用于 unknown 任务；其他状态请使用续查或重新生成。";
    return "";
}

export function mapRemoteJobToOutcome(job: DoubaoJob | null): RemoteTaskOutcome {
    if (!job) {
        return {
            kind: "unknown",
            jobStatus: "not_found",
            message: "远端查不到这个任务：可能是桥接重启或任务记录已丢失；无法确认结果，保持 unknown。",
        };
    }
    if (job.status === "queued" || job.status === "running") {
        return {
            kind: "active",
            jobStatus: job.status,
            message: job.status === "queued" ? "远端任务仍在排队，未创建新任务。" : "远端任务仍在运行，未创建新任务。",
        };
    }
    if (job.status === "failed") {
        return {
            kind: "failed",
            jobStatus: "failed",
            message: job.error?.message || "远端任务明确失败。",
        };
    }
    const fileIndex = job.files.findIndex((file) => file.kind === "video" || (file.contentType || "").startsWith("video/"));
    if (fileIndex < 0) {
        return {
            kind: "unknown",
            jobStatus: "query_failed",
            message: "远端任务显示成功，但没有可读取的视频产物；无法完成本地导入，保持 unknown。",
        };
    }
    return {
        kind: "succeeded",
        jobStatus: "succeeded",
        fileIndex,
        message: "远端任务已成功；将按原任务身份提取结果。",
    };
}

export function queryFailedOutcome(message: string): RemoteTaskOutcome {
    return {
        kind: "unknown",
        jobStatus: "query_failed",
        message: `远端查询失败：${message}；无法确认结果，保持 unknown。`,
    };
}

export function remoteCheckPatch(task: Pick<StudioTask, "remote" | "submitState">, outcome: RemoteTaskOutcome, checkedAt: string): {
    status: StudioTaskStatus;
    submitState: StudioTaskSubmitState;
    error?: string;
    finishedAt?: string;
    remoteCheck: StudioTaskRemoteCheck;
} {
    const remoteCheck: StudioTaskRemoteCheck = {
        checkedAt,
        action: "check",
        jobStatus: outcome.jobStatus,
        message: outcome.message,
    };
    if (outcome.kind === "active") {
        return { status: "running", submitState: "submitted", error: undefined, finishedAt: undefined, remoteCheck };
    }
    if (outcome.kind === "succeeded") {
        return { status: "succeeded", submitState: "submitted", error: undefined, finishedAt: checkedAt, remoteCheck };
    }
    if (outcome.kind === "failed") {
        return { status: "failed", submitState: "submitted", error: outcome.message, finishedAt: checkedAt, remoteCheck };
    }
    return {
        status: "unknown",
        // 有远端 ID 时提交已被确认，查询失败只说明结果未知，不能退回“未提交”。
        submitState: task.remote ? "submitted" : "unknown",
        error: outcome.message,
        finishedAt: undefined,
        remoteCheck,
    };
}

export function resumeCheckPatch(outcome: RemoteTaskOutcome, checkedAt: string, hasRemote = true): { status: StudioTaskStatus; submitState: StudioTaskSubmitState; error?: string; finishedAt?: string; remoteCheck: StudioTaskRemoteCheck } {
    const patch = remoteCheckPatch({ remote: hasRemote ? { provider: "doubao", taskId: "resume", model: "" } : undefined, submitState: "submitted" }, outcome, checkedAt);
    return { ...patch, remoteCheck: { ...patch.remoteCheck, action: "resume" } };
}

/** 旧 handoff 只允许候选；只有来源与当前 ready handoff 完全一致且当前没有正式视频时才可写正式。 */
export function remoteResultImportDecision(input: {
    sourceHandoffId?: string;
    sourceStoryboardVersion?: number;
    liveHandoffId?: string;
    liveStoryboardVersion?: number;
    shotHasVideo: boolean;
}) {
    const current = Boolean(input.liveHandoffId)
        && input.liveHandoffId === input.sourceHandoffId
        && input.liveStoryboardVersion === input.sourceStoryboardVersion;
    if (!current) {
        return { makeOfficial: false, note: "旧 handoff / 旧分镜版本结果只保留为候选，不覆盖当前正式视频。" };
    }
    if (input.shotHasVideo) {
        return { makeOfficial: false, note: "当前镜头已有正式视频；核对结果只保留为候选，不覆盖新 handoff 的正式视频。" };
    }
    return { makeOfficial: true, note: "当前 handoff 与提交身份一致；核对结果按原任务身份写入正式视频。" };
}
