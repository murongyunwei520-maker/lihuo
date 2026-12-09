import type { DoubaoJob } from "@/services/api/doubao-bridge";
import type { StudioTask } from "@/types/studio";

/** 结果与请求不一致：远端任务本身可能成功，但产物不能进入正式分镜。 */
export class Stage5ResultInvalidError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "Stage5ResultInvalid";
    }
}

export function isStage5ResultInvalidError(error: unknown): error is Stage5ResultInvalidError {
    return error instanceof Stage5ResultInvalidError || (error instanceof Error && error.name === "Stage5ResultInvalid");
}

export type Stage5VideoExpectation = {
    ratio?: string;
    seconds?: number;
    requestId?: string;
    prompt?: string;
    accountId?: string;
    model?: string;
};

function ratioText(value: unknown) {
    return String(value ?? "").trim().replace(/：/g, ":").replace(/[x×]/gi, ":");
}

/** 「自动」不锁定比例；只把显式的 W:H 当作可校验目标。 */
export function normalizeStage5Ratio(value: unknown) {
    const text = ratioText(value);
    if (!text || /^(自动|auto)$/i.test(text)) return "";
    const match = text.match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/);
    return match ? `${Number(match[1])}:${Number(match[2])}` : text;
}

export function stage5VideoExpectation(input: {
    ratio?: unknown;
    seconds?: unknown;
    requestId?: unknown;
    prompt?: unknown;
    accountId?: unknown;
    model?: unknown;
}): Stage5VideoExpectation {
    const ratio = normalizeStage5Ratio(input.ratio);
    const seconds = Number(input.seconds);
    return {
        ...(ratio ? { ratio } : {}),
        ...(Number.isFinite(seconds) && seconds > 0 ? { seconds } : {}),
        ...(String(input.requestId ?? "").trim() ? { requestId: String(input.requestId).trim() } : {}),
        ...(String(input.prompt ?? "").trim() ? { prompt: String(input.prompt).trim() } : {}),
        ...(String(input.accountId ?? "").trim() ? { accountId: String(input.accountId).trim() } : {}),
        ...(String(input.model ?? "").trim() ? { model: String(input.model).trim() } : {}),
    };
}

export function stage5VideoExpectationFromTask(task: Pick<StudioTask, "params" | "prompt" | "accountId" | "model">) {
    const params = task.params ?? {};
    return stage5VideoExpectation({
        ratio: params.ratio ?? params.size,
        seconds: params.seconds ?? params.duration,
        requestId: params.idempotencyKey ?? params.reservationSignature,
        prompt: task.prompt,
        accountId: task.accountId ?? params.accountId,
        model: task.model,
    });
}

/** 画幅按交叉相乘判断，容差 1 像素；时长容差 1 秒，超出即视为错误产物。 */
export function stage5VideoMetadataMismatch(
    probe: { width?: number; height?: number; durationMs?: number },
    expected: Stage5VideoExpectation,
) {
    const width = Number(probe.width);
    const height = Number(probe.height);
    const reason: string[] = [];
    if (expected.ratio) {
        const [wantW, wantH] = expected.ratio.split(":").map(Number);
        if (Number.isFinite(wantW) && Number.isFinite(wantH) && wantW > 0 && wantH > 0 && width > 0 && height > 0) {
            const diff = Math.abs(width * wantH - height * wantW);
            if (diff > Math.max(width, height)) reason.push(`画幅要求 ${expected.ratio}，实际 ${width}×${height}`);
        }
    }
    if (expected.seconds) {
        const actual = Number(probe.durationMs);
        if (Number.isFinite(actual) && actual > 0 && Math.abs(actual - expected.seconds * 1000) > 1000) {
            reason.push(`时长要求 ${expected.seconds} 秒，实际 ${(actual / 1000).toFixed(1)} 秒`);
        }
    }
    return reason.join("；");
}

function normalizedPrompt(value: unknown) {
    return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** 模型可能带内置渠道前缀（builtin-doubao::），只比较展示名。 */
function normalizedModel(value: unknown) {
    return String(value ?? "").replace(/^builtin-[^:]+::/i, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** 生成请求与 Bridge job 的身份绑定：requestId、账号、提示词、模型、请求参数与已应用参数。 */
export function stage5RemoteJobMismatch(job: DoubaoJob, expected: Stage5VideoExpectation, remoteTaskId?: string) {
    const reason: string[] = [];
    if (remoteTaskId && job.id !== remoteTaskId) reason.push(`远端任务 ID 不一致（要求 ${remoteTaskId}，实际 ${job.id}）`);
    if (job.status !== "succeeded") reason.push(`远端任务状态不是 succeeded（实际 ${job.status}）`);
    if (expected.requestId && job.requestId !== expected.requestId) {
        reason.push(job.requestId ? "生成请求身份不一致（requestId 不匹配）" : "远端任务缺少 requestId，无法证明属于本次请求");
    }
    if (expected.accountId && job.accountId !== expected.accountId) {
        reason.push(job.accountId ? `账号不一致（要求 ${expected.accountId}，实际 ${job.accountId}）` : "远端任务缺少账号，无法证明属于本次请求");
    }
    if (expected.prompt && normalizedPrompt(job.prompt) !== normalizedPrompt(expected.prompt)) {
        reason.push(job.prompt ? "提示词与本次请求不一致" : "远端任务缺少提示词，无法证明属于本次请求");
    }
    if (expected.model && job.modelName && normalizedModel(job.modelName) !== normalizedModel(expected.model)) {
        reason.push(`模型与本次请求不一致（要求 ${expected.model}，Bridge 记录 ${job.modelName}）`);
    }
    const paramSets: Array<[string, Partial<DoubaoJob["requestedParams"]> | null | undefined]> = [
        ["请求", job.requestedParams],
        ["实际应用", job.appliedParams],
    ];
    for (const [label, params] of paramSets) {
        if (!params) continue;
        const jobRatio = normalizeStage5Ratio(params.ratio);
        if (expected.ratio && jobRatio && jobRatio !== expected.ratio) {
            reason.push(`${label}画幅不一致（要求 ${expected.ratio}，Bridge 记录 ${jobRatio}）`);
        }
        if (expected.seconds && params.duration != null && Number(params.duration) !== expected.seconds) {
            reason.push(`${label}时长不一致（要求 ${expected.seconds} 秒，Bridge 记录 ${String(params.duration)} 秒）`);
        }
    }
    return reason.join("；");
}

export function assertStage5RemoteJobIdentity(job: DoubaoJob, expected: Stage5VideoExpectation, remoteTaskId?: string) {
    const mismatch = stage5RemoteJobMismatch(job, expected, remoteTaskId);
    if (mismatch) throw new Stage5ResultInvalidError(`结果身份校验失败：${mismatch}；不会写入正式版或候选版，也不会自动重新生成`);
}
