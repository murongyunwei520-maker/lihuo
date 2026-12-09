import type { StudioTask, StudioTaskStatus } from "@/types/studio";

/** 旧数据里的 canceled 统一读为 cancelled；写入时只产生 cancelled。 */
export function normalizeStudioTaskStatus(status: StudioTaskStatus): StudioTaskStatus {
    return status === "canceled" ? "cancelled" : status;
}

/**
 * 旧版本在 runner 开始时就写 submitState=submitting，导致本地失败留下 failed + submitting + 无远端 ID。
 * 这里只修正“没有远端 ID、没有提交确认时间”的旧记录：本地失败转 failed_before_remote；
 * 错误明确指向超时 / 未知时转 unknown，不能把不确定性伪装成本地或远端失败。
 */
export function repairTaskSubmitSemantics(task: StudioTask): StudioTask {
    if (task.status === "failed_before_remote" && task.submitState !== "not_submitted" && !task.remote) {
        return { ...task, submitState: "not_submitted" };
    }
    // 新状态落地前写下的旧结果：远端已成功但产物与请求不符，刷新后不能退回普通 failed。
    if (task.status === "failed" && task.remote && /结果与请求不一致|结果身份校验失败|画幅要求|时长要求/.test(task.error ?? "")) {
        return {
            ...task,
            status: "result_invalid",
            submitState: "submitted",
            note: task.note ?? "已修正旧记录：远端结果与本次请求不一致，未写入正式分镜。",
        };
    }
    if (task.status !== "failed" || task.submitState !== "submitting" || task.remote || task.submitConfirmedAt) return task;
    if (/超时|未知|network|fetch|timed?\s*out|远端提交结果/i.test(task.error ?? "")) {
        return {
            ...task,
            status: "unknown",
            submitState: "unknown",
            note: task.note ?? "已修正旧记录：远端提交结果不确定，禁止自动重试，请核对远端。",
        };
    }
    return {
        ...task,
        status: "failed_before_remote",
        submitState: "not_submitted",
        note: task.note ?? "已修正旧记录：本地提交前失败，未创建远端任务。",
    };
}

/**
 * runner 结束时的状态判定：只有拿到 remote 之后的失败才算远端失败；
 * 请求结果不确定优先 unknown；本地准备/校验失败为 failed_before_remote。
 */
export function classifyTaskFailure(input: {
    task?: Pick<StudioTask, "kind" | "remote" | "submitState" | "submitConfirmedAt" | "error">;
    normalizedStatus?: StudioTaskStatus;
    uncertain: boolean;
    aborted: boolean;
    error: string;
    /** 错误类名：用于区分「结果无效」与普通失败，不靠文案匹配。 */
    errorName?: string;
}): { status: StudioTaskStatus; submitState?: StudioTask["submitState"]; error: string } {
    if (input.uncertain || input.normalizedStatus === "unknown") {
        // markRemoteUnknown 已经写入“无法确认是否已创建任务”的说明，不能被底层 fetch 文案覆盖。
        return { status: "unknown", submitState: "unknown", error: input.task?.error || input.error || "远端请求结果未知，请核对后处理" };
    }
    if (input.errorName === "Stage5ResultInvalid") {
        return { status: "result_invalid", submitState: "submitted", error: input.error || "结果与请求不一致，未写入正式分镜" };
    }
    if (input.normalizedStatus === "cancelling") {
        return { status: "cancelling", error: input.error || "取消请求已发出，远端尚未确认停止" };
    }
    if (input.aborted || input.normalizedStatus === "cancelled") {
        return { status: "cancelled", error: input.error || "已确认取消；远端任务未再继续" };
    }
    const task = input.task;
    // 本地等待超时不等于远端失败：远端可能仍在运行，必须转 unknown 并保留占位，禁止自动重试。
    if (input.errorName === "VideoWaitTimeout" && task?.remote) {
        return {
            status: "unknown",
            submitState: "submitted",
            error: input.error || "本地等待超时；远端任务可能仍在运行，禁止自动重试，请先核对远端结果",
        };
    }
    if (task?.kind === "video" && !task.remote && !task.submitConfirmedAt && task.submitState !== "submitted") {
        return { status: "failed_before_remote", submitState: "not_submitted", error: input.error || "本地提交前失败，未创建远端任务" };
    }
    return { status: "failed", error: input.error || "任务失败" };
}

/**
 * 刷新/重开后的恢复语义：running/submitting 或已记录 remote 的任务可能已被远端接受，
 * 必须标 unknown 并禁止自动重试；只有仍在本标签页队列里、确认未提交的排队任务才可安全恢复。
 * cancelling 表示取消请求已发出但远端未确认，刷新后保留该状态，不能冒充已取消。
 */
export function recoverInterruptedTask(task: StudioTask, now = new Date().toISOString()): StudioTask {
    const repaired = repairTaskSubmitSemantics(task);
    const normalized = normalizeStudioTaskStatus(repaired.status);
    if (normalized === "cancelling") {
        return {
            ...repaired,
            status: "cancelling",
            error: repaired.error ?? "取消请求已发出，但远端尚未确认停止；刷新后请核对远端结果，不自动恢复",
            updatedAt: now,
        };
    }
    if (!["running", "submitting", "queued", "pending", "retrying"].includes(normalized)) {
        if (repaired === task && normalized === task.status) return task;
        return { ...repaired, status: normalized, updatedAt: now };
    }
    const mayHaveReachedRemote = normalized === "running" || normalized === "submitting" || Boolean(repaired.remote);
    return {
        ...repaired,
        status: mayHaveReachedRemote ? "unknown" : "interrupted",
        submitState: mayHaveReachedRemote ? "unknown" : "not_submitted",
        error: mayHaveReachedRemote
            ? "页面刷新或关闭时任务正在提交/运行；无法确认远端是否已接受，禁止自动重试，请先核对远端结果"
            : "任务在本地排队时页面刷新/关闭，已确认未提交远端；可安全重新执行",
        updatedAt: now,
    };
}
