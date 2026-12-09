// Stage 5.3.1 R2：视频提交错误类型单独放在中立模块，避免生产代码绕过 video.ts facade 直接依赖 video-core。
// Stage 5.3.2 P1：错误必须携带 Adapter 身份与“是否属于该 Adapter 协议定义的拒绝”，不能只看 HTTP 状态码。
// Stage 5.3.3 P1：还必须记录响应来自哪个协议层；只有可信上游协议响应才允许 rejected。
export type VideoSubmitAdapter = "generic" | "doubao-bridge" | "openai" | "gemini" | "plugin" | "cloud";

/** 响应来源层：upstream 才可能证明远端协议拒绝；proxy / bridge / gateway 一律只能 unknown。 */
export type VideoSubmitResponseSource = "upstream" | "bridge" | "proxy" | "gateway" | "unknown";

export class VideoSubmitError extends Error {
    readonly phase: "before_request" | "after_request";
    readonly status?: number;
    readonly adapter: VideoSubmitAdapter;
    /** true=Adapter 明确协议拒绝；false=Adapter 已确认不是明确拒绝；undefined=未声明，按保守规则。 */
    readonly protocolRejected?: boolean;
    /** 响应实际来自哪一层；未提供时兼容历史调用，但不能用于证明代理层。 */
    readonly responseSource?: VideoSubmitResponseSource;

    constructor(message: string, options: {
        phase: "before_request" | "after_request";
        status?: number;
        adapter?: VideoSubmitAdapter;
        protocolRejected?: boolean;
        responseSource?: VideoSubmitResponseSource;
        cause?: unknown;
    }) {
        super(message);
        this.name = "VideoSubmitError";
        this.phase = options.phase;
        this.adapter = options.adapter ?? "generic";
        if (typeof options.status === "number") this.status = options.status;
        if (typeof options.protocolRejected === "boolean") this.protocolRejected = options.protocolRejected;
        if (options.responseSource) this.responseSource = options.responseSource;
        if (options.cause !== undefined) (this as Error & { cause?: unknown }).cause = options.cause;
    }
}

function axiosResponseStatus(error: unknown): number | undefined {
    const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
    return typeof status === "number" ? status : undefined;
}

/**
 * Adapter 协议里能明确表示“请求没有创建任务”的状态。
 * 代理层常见的 401/403/404/407/413/414/431 等不进入 allowlist，避免代理改写被误判。
 */
export function isAdapterProtocolRejectStatus(adapter: VideoSubmitAdapter, status: number) {
    if (!Number.isInteger(status) || status < 400 || status > 499) return false;
    if ([408, 409, 425].includes(status)) return false;
    if (adapter === "doubao-bridge") return status === 400 || status === 422;
    if (adapter === "openai" || adapter === "gemini") return [400, 401, 403, 404, 422, 429].includes(status);
    if (adapter === "plugin") return false;
    // generic / cloud 只能使用保守 allowlist：未知 4xx 可能来自代理、网关或中间层，
    // 不能仅凭状态码区间就认定远端没有创建任务。
    return [400, 401, 403, 404, 422, 429].includes(status);
}

function requestOrigin(url: unknown) {
    if (typeof url !== "string" || !url.trim()) return undefined;
    try {
        const parsed = new URL(url);
        return `${parsed.protocol}//${parsed.host}`;
    } catch {
        return undefined;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** OpenAI 协议错误体：{ error: { message, type, code, param? } }。 */
function isOpenAIErrorPayload(value: unknown) {
    if (!isRecord(value) || !isRecord(value.error)) return false;
    const error = value.error;
    return ["message", "type", "code", "param"].some((key) => typeof error[key] === "string" || typeof error[key] === "number");
}

/** Gemini 协议错误体：{ error: { code, message, status } }。 */
function isGeminiErrorPayload(value: unknown) {
    if (!isRecord(value) || !isRecord(value.error)) return false;
    const error = value.error;
    return typeof error.code === "number" || typeof error.message === "string" || typeof error.status === "string";
}

/**
 * 判断视频创建失败的响应实际来自哪一层。
 * - 只有 OpenAI / Gemini 适配器，且实际请求 origin 与用户配置的 baseUrl origin 相同（未被本地代理前缀改写），
 *   并且响应体符合对应厂商的错误协议结构，才标记 upstream；
 * - 请求被代理前缀改写 → proxy；Bridge → bridge；5xx 网关 / 未知结构 → gateway / unknown；
 * - generic / cloud / plugin 没有可证明的统一上游协议，一律 unknown；
 * - 该函数只回答“来源层”，是否 rejected 仍必须再经过 Adapter allowlist。
 */
export function classifyVideoAdapterResponseSource(input: {
    adapter: VideoSubmitAdapter;
    baseUrl?: string;
    requestUrl?: string;
    status?: number;
    responseData?: unknown;
}): VideoSubmitResponseSource {
    if (input.adapter === "doubao-bridge") return "bridge";
    if (input.adapter === "plugin" || input.adapter === "generic" || input.adapter === "cloud") return "unknown";
    if (typeof input.status !== "number") return "unknown";
    if ([502, 503, 504].includes(input.status)) return "gateway";
    const baseOrigin = requestOrigin(input.baseUrl);
    const actualOrigin = requestOrigin(input.requestUrl);
    if (!baseOrigin || !actualOrigin) return "unknown";
    if (baseOrigin !== actualOrigin) return "proxy";
    const valid = input.adapter === "openai" ? isOpenAIErrorPayload(input.responseData) : isGeminiErrorPayload(input.responseData);
    return valid ? "upstream" : "unknown";
}

export function videoSubmitError(
    error: unknown,
    phase: "before_request" | "after_request",
    status?: number,
    options?: { adapter?: VideoSubmitAdapter; protocolRejected?: boolean; responseSource?: VideoSubmitResponseSource; cause?: unknown },
): VideoSubmitError {
    if (error instanceof VideoSubmitError) return error;
    const message = error instanceof Error ? error.message : String(error || "视频任务提交失败");
    return new VideoSubmitError(message, {
        phase,
        status: status ?? axiosResponseStatus(error),
        adapter: options?.adapter,
        protocolRejected: options?.protocolRejected,
        responseSource: options?.responseSource,
        cause: options?.cause ?? error,
    });
}

/** 跨模块副本（测试 runner / 动态 import）也要能识别，不能只依赖 instanceof。 */
export function isVideoSubmitErrorLike(error: unknown): error is VideoSubmitError {
    if (error instanceof VideoSubmitError) return true;
    if (!error || typeof error !== "object") return false;
    const record = error as { name?: unknown; phase?: unknown };
    return record.name === "VideoSubmitError" && (record.phase === "before_request" || record.phase === "after_request");
}
