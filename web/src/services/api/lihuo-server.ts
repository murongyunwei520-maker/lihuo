/**
 * 离火后端客户端
 * ------------------------------------------------------------
 * 前端与模型服务的唯一通道。所有请求都带 Cookie 会话，
 * **不持有、不传输任何上游 API Key**。
 *
 * 环境变量：VITE_LIHUO_SERVER_URL，默认 http://127.0.0.1:3100
 */

const rawServerUrl = RUNTIME_LIHUO_SERVER_URL || (import.meta.env?.VITE_LIHUO_SERVER_URL as string | undefined);
/**
 * 未配置时走本地；显式配成空串表示同源部署（前端与 /api 同一个域名）。
 * 桌面端由 scripts/serve.mjs 动态注入 /config.js，普通用户不需要自行启动后端。
 */
/**
 * 未显式配置时的本地后端地址：跟随页面主机名。
 * 页面是 localhost 就用 localhost:3100，是 127.0.0.1 就用 127.0.0.1:3100。
 * 否则两个主机名会被浏览器视为跨站，SameSite=Lax 的会话 Cookie 不会随请求发送，
 * 表现为「登录成功但立刻提示登录已过期」。
 */
function fallbackServerUrl(): string {
    if (typeof window === "undefined") return "http://127.0.0.1:3100";
    return `${window.location.protocol}//${window.location.hostname}:3100`;
}

export const LIHUO_SERVER_URL = rawServerUrl === undefined ? fallbackServerUrl() : rawServerUrl.replace(/\/+$/, "");



import { RUNTIME_LIHUO_SERVER_URL } from "@/constant/runtime-config";
import { getAdminAssertion, registerAdminFactor, encodeAdminProof } from "./admin-webauthn";
import { normalizeCloudPayload } from "@/lib/cloud-channel";

export class ServerApiError extends Error {
    code: string;
    status: number;
    details: unknown;
    constructor(code: string, message: string, status: number, details?: unknown) {
        super(status === 0 || status >= 500 || !message.trim() || /(?:https?:\/\/[^\s"'<>]*:\d+|localhost:\d+|127\.0\.0\.1:\d+|Failed to fetch|ECONNREFUSED)/i.test(message)
            ? "服务暂不可用，请稍后重试。"
            : message);
        this.name = "ServerApiError";
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

export interface SessionUser {
    id: number;
    username: string;
    role: "admin" | "user";
    status: "active" | "banned";
    quotaCents: number;
    /** 虚拟积分，独立于额度 */
    points?: number;
    displayName?: string | null;
    email?: string | null;
    emailVerified?: boolean;
    avatarMediaKey?: string | null;
    createdAt?: number;
}

export interface RegistryModel {
    modelId: string;
    displayName: string;
    provider: string;
    description: string;
    capability: "text" | "image" | "video" | "audio" | "embedding";
    contextLength: number | null;
    maxOutputTokens: number | null;
    accessTier?: "free" | "member" | "admin";
    streaming: boolean;
    toolCalling: boolean;
    vision: boolean;
    supportedParameters: string[];
    defaultParameters: Record<string, unknown>;
    enabled: boolean;
    /** 能力位：有渠道绑定时由渠道取并集，否则用模型自身声明 */
    supportsVision?: boolean;
    supportsTools?: boolean;
    supportsVideo?: boolean;
    channelCount?: number;
    availableChannels?: number;
    capabilitySource?: "channels" | "declared";
    price: { inCentsPer1k: number; outCentsPer1k: number } | null;
    /** 按次价（生图/视频/语音），管理端列表才会返回 */
    generationPrice?: { centsPerCall: number; enabled: boolean } | null;
    available: boolean;
    usable: boolean;
}

export interface ChatResult {
    content: string;
    model: string;
    requestId: string | null;
    usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
    costCents: number;
    balanceCents: number;
    latencyMs?: number;
    replayed?: boolean;
}

/* ------------------------------ CSRF ------------------------------ */

const CSRF_COOKIE = "lihuo_csrf";
const CSRF_HEADER = "x-csrf-token";

function readCsrfCookie(): string | null {
    if (typeof document === "undefined") return null;
    const hit = document.cookie
        .split(";")
        .map((item) => item.trim())
        .find((item) => item.startsWith(`${CSRF_COOKIE}=`));
    return hit ? decodeURIComponent(hit.slice(CSRF_COOKIE.length + 1)) : null;
}

/** 写操作前确保有 CSRF 令牌：优先读 Cookie，缺失时向后端申领一次 */
async function csrfTokenFor(method: string): Promise<string | null> {
    if (method === "GET" || method === "HEAD") return null;
    const existing = readCsrfCookie();
    if (existing) return existing;
    try {
        await fetch(`${LIHUO_SERVER_URL}/api/auth/csrf`, { credentials: "include" });
    } catch {
        return null;
    }
    return readCsrfCookie();
}

/** 统一的带会话请求（CSRF 自动处理）；BYOK 等模块也复用它 */
export async function requestResponse(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (init.body && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
    }
    const csrf = await csrfTokenFor((init.method ?? "GET").toUpperCase());
    if (csrf) headers.set(CSRF_HEADER, csrf);

    let res: Response;
    try {
        res = await fetch(`${LIHUO_SERVER_URL}${path}`, {
            ...init,
            headers,
            credentials: "include", // 会话 Cookie
        });
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new ServerApiError("network_error", "", 0);
    }

    if (res.status === 428 && path.startsWith("/api/admin/") && init.method && !["GET", "HEAD"].includes(init.method.toUpperCase())) {
        const result = await res.clone().json().catch(() => null);
        if (result?.error?.code === "admin_step_up_required" && result.error.options) {
            const options: PublicKeyCredentialRequestOptionsJSON = result.error.options;
            headers.set("X-Movra-Admin-Proof", encodeAdminProof(options.challenge, await getAdminAssertion(options)));
            return fetch(`${LIHUO_SERVER_URL}${path}`, { ...init, headers, credentials: "include" });
        }
    }
    return res;
}

export async function decodeResponse<T>(res: Response): Promise<T> {
    const text = await res.text();
    let body: unknown = null;
    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        /* 非 JSON */
    }

    const payload = body as { ok?: boolean; data?: T; error?: { code?: string; message?: string; details?: unknown } } | null;

    if (!res.ok || !payload?.ok) {
        throw new ServerApiError(
            payload?.error?.code ?? `http_${res.status}`,
            payload?.error?.message ?? "请求未完成，请重试。",
            res.status,
            payload?.error?.details,
        );
    }
    return payload.data as T;
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    return decodeResponse<T>(await requestResponse(path, init));
}

/* ------------------------------ 会话 ------------------------------ */

type AdminLoginStep =
    | { step: "register"; options: PublicKeyCredentialCreationOptionsJSON }
    | { step: "authenticate"; options?: PublicKeyCredentialRequestOptionsJSON };

export async function login(username: string, password: string, initializationToken?: string): Promise<SessionUser> {
    const post = (extra?: object) => request<SessionUser | AdminLoginStep>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password, ...extra }),
    });
    let result = await post({ initializationToken });
    if ("step" in result && result.step === "register") {
        const registration = await registerAdminFactor(result.options);
        result = await post({ initializationToken, registration, challenge: result.options.challenge });
        if ("step" in result && result.step === "authenticate" && !result.options) result = await post();
    }
    if ("step" in result && result.step === "authenticate" && result.options) {
        const assertion = await getAdminAssertion(result.options);
        result = await post({ challenge: result.options.challenge, assertion });
    }
    if ("step" in result || !result.id) throw new Error("管理员身份验证尚未完成，请重新登录。");
    return result;
}

export function register(input: { username: string; password: string; email: string; inviteCode?: string }): Promise<SessionUser> {
    return request<SessionUser>("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({ ...input, inviteCode: input.inviteCode || undefined }),
    });
}

export function verifyEmail(token: string): Promise<{ verified: boolean }> {
    return request("/api/auth/verify-email", { method: "POST", body: JSON.stringify({ token }) });
}

export function resendVerification(): Promise<{ sent: boolean }> {
    return request("/api/auth/resend-verification", { method: "POST" });
}

export function logout(): Promise<{ loggedOut: boolean }> {
    return request("/api/auth/logout", { method: "POST" });
}

export function me(): Promise<SessionUser> {
    return request<SessionUser>("/api/me");
}

export function forgotPassword(email: string): Promise<{ sent: boolean }> {
    return request("/api/auth/forgot-password", { method: "POST", body: JSON.stringify({ email }) });
}

export function resetPassword(token: string, password: string): Promise<{ reset: boolean; revokedSessions: number }> {
    return request("/api/auth/reset-password", { method: "POST", body: JSON.stringify({ token, password }) });
}

/** 账户概览：余额、今日/本月消费 */
export interface AccountSummary {
    balanceCents: number;
    todayCostCents: number;
    todayCalls: number;
    monthCostCents: number;
}

export function accountSummary(): Promise<AccountSummary> {
    return request("/api/me/summary");
}

/* ------------------------------ 积分 ------------------------------ */

export interface PointLedgerItem {
    id: number;
    kind: string;
    amount: number;
    balance_after: number;
    reason: string;
    created_at: number;
}

export function myPoints(): Promise<{ balance: number }> {
    return request("/api/me/points");
}

export function myPointLedger(limit = 20, offset = 0): Promise<{ items: PointLedgerItem[]; total: number; limit: number; offset: number }> {
    return request(`/api/me/point-ledger?limit=${limit}&offset=${offset}`);
}

/* ------------------------------ 积分套餐与充值 ------------------------------ */

export interface PointPackage {
    id: string;
    name: string;
    subtitle: string;
    priceCents: number;
    points: number;
    bonusPoints: number;
    totalPoints: number;
    creditCents: number;
    badge: string | null;
    highlights: string[];
    recommended: boolean;
    enabled: boolean;
    sortOrder: number;
}

export type PointOrderStatus = "pending" | "paid" | "cancelled" | "refund_pending" | "refunded";

export interface PointOrder {
    id: string;
    packageId: string;
    packageName: string;
    priceCents: number;
    points: number;
    status: PointOrderStatus;
    paymentMethod: string | null;
    paidAt: number | null;
    remark: string | null;
    createdAt: number;
    username?: string;
}

/** paymentDriver=mock 表示点击即到账；manual 表示下单后由管理员确认 */
export type PaymentDriver = "mock" | "manual" | "alipay" | "unavailable";

export function listPointPackages(): Promise<{ items: PointPackage[]; paymentDriver: PaymentDriver }> {
    return request("/api/point-packages");
}

export function createPointOrder(packageId: string): Promise<{ order: PointOrder; paymentDriver: PaymentDriver }> {
    return request("/api/point-orders", { method: "POST", body: JSON.stringify({ packageId }) });
}

export function payPointOrder(id: string): Promise<{ order: PointOrder; balance: number }> {
    return request(`/api/point-orders/${encodeURIComponent(id)}/pay`, { method: "POST" });
}

export function cancelPointOrder(id: string): Promise<{ cancelled: string }> {
    return request(`/api/point-orders/${encodeURIComponent(id)}/cancel`, { method: "POST" });
}

export function myPointOrders(page = 1, limit = 10): Promise<{ items: PointOrder[]; total: number; page: number; limit: number }> {
    return request(`/api/me/point-orders?page=${page}&limit=${limit}`);
}

export interface LedgerItem {
    id: number;
    kind: string;
    amount_cents: number;
    balance_after: number;
    reason: string;
    created_at: number;
}

export function updateProfile(patch: { displayName?: string; email?: string; avatarMediaKey?: string }): Promise<SessionUser> {
    return request<SessionUser>("/api/me", { method: "PATCH", body: JSON.stringify(patch) });
}

export function changePassword(oldPassword: string, newPassword: string): Promise<{ changed: boolean; revokedSessions: number }> {
    return request("/api/me/password", { method: "POST", body: JSON.stringify({ oldPassword, newPassword }) });
}

export interface LoginSession {
    id: string;
    ip: string | null;
    userAgent: string | null;
    createdAt: number;
    lastSeenAt: number;
    expiresAt: number;
    current: boolean;
}

export function listSessions(): Promise<{ items: LoginSession[] }> {
    return request("/api/me/sessions");
}

export function revokeSession(id: string): Promise<{ revoked: boolean }> {
    return request(`/api/me/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function revokeOtherSessions(): Promise<{ revoked: number }> {
    return request("/api/me/sessions", { method: "DELETE" });
}

export function deleteAccount(password: string): Promise<{ deleted: boolean; cooldownDays: number }> {
    return request("/api/me", { method: "DELETE", body: JSON.stringify({ password }) });
}

export function listLedger(page = 1, limit = 20): Promise<{ items: LedgerItem[]; total: number; page: number; limit: number }> {
    return request(`/api/me/ledger?page=${page}&limit=${limit}`);
}

/* ------------------------------ 模型 ------------------------------ */

export function listModels(): Promise<{ items: RegistryModel[]; gatewayError?: string | null }> {
    return request("/api/models");
}

/* ------------------------------ 对话 ------------------------------ */

export interface ChatPayload {
    model: string;
    messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
    temperature?: number;
    maxTokens?: number;
    traceId?: string;
    /** 计费来源：平台额度 / 用户自己的 Key（由模型编码自动推导，也可显式指定） */
    keySource?: "platform" | "byok";
    /** BYOK 渠道 ID（只传 ID，不传密钥） */
    byokChannelId?: string;
}

export function chat(payload: ChatPayload, idempotencyKey?: string): Promise<ChatResult> {
    return request<ChatResult>("/api/chat", {
        method: "POST",
        body: JSON.stringify(normalizeCloudPayload(payload as unknown as Record<string, unknown>)),
        headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined,
    });
}

export interface Usage {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
}

export interface StreamHandlers {
    onDelta: (delta: string) => void;
    onDone: (result: {
        requestId: string | null;
        usage: Usage | null;
        costCents: number;
        balanceCents: number;
    }) => void;
}

/**
 * 流式对话
 * 后端返回的帧：{delta} … {done:true, requestId, usage, costCents} … [DONE]
 */
export async function chatStream(
    payload: ChatPayload,
    handlers: StreamHandlers,
    signal?: AbortSignal,
): Promise<void> {
    let res: Response;
    try {
        const csrf = await csrfTokenFor("POST");
        res = await fetch(`${LIHUO_SERVER_URL}/api/chat/stream`, {
            method: "POST",
            credentials: "include",
            headers: {
                "Content-Type": "application/json",
                Accept: "text/event-stream",
                ...(csrf ? { [CSRF_HEADER]: csrf } : {}),
            },
            body: JSON.stringify(normalizeCloudPayload(payload as unknown as Record<string, unknown>)),
            signal,
        });
    } catch (e) {
        if ((e as Error).name === "AbortError") return;
        throw new ServerApiError("network_error", "", 0);
    }

    if (!res.ok) {
        const text = await res.text().catch(() => "");
        let code = `http_${res.status}`;
        let message = text;
        try {
            const body = JSON.parse(text) as { error?: { code?: string; message?: string } };
            code = body.error?.code ?? code;
            message = body.error?.message ?? message;
        } catch {
            /* 非 JSON */
        }
        throw new ServerApiError(code, message || res.statusText, res.status);
    }
    if (!res.body) throw new ServerApiError("empty_stream", "流式响应没有内容", 500);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            let idx: number;
            while ((idx = buffer.indexOf("\n\n")) >= 0) {
                const frame = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 2);

                for (const line of frame.split("\n")) {
                    if (!line.startsWith("data:")) continue;
                    const raw = line.slice(5).trim();
                    if (!raw) continue;
                    if (raw === "[DONE]") return;

                    let evt: Record<string, unknown>;
                    try {
                        evt = JSON.parse(raw) as Record<string, unknown>;
                    } catch {
                        continue;
                    }
                    if (typeof evt.delta === "string" && evt.delta) {
                        handlers.onDelta(evt.delta);
                    }
                    if (evt.done === true) {
                        handlers.onDone({
                            requestId: (evt.requestId as string | null) ?? null,
                            usage: (evt.usage as Usage | null) ?? null,
                            costCents: Number(evt.costCents ?? 0),
                            balanceCents: Number(evt.balanceCents ?? 0),
                        });
                    }
                }
            }
        }
    } finally {
        // 提前 return 时也要断开上游，避免后端继续生成
        try {
            await reader.cancel();
        } catch {
            /* 已关闭 */
        }
    }
}

/* ------------------------------ 生成代理 ------------------------------ */

export type GenerationEndpoint = "image-generations" | "image-edits" | "audio-speech" | "embeddings";

export interface GenerationPrice {
    model: string;
    centsPerCall: number;
    enabled: boolean;
}

/** 账单信息由后端放在响应头，不混入上游响应体 */
export interface GenerationBilling {
    costCents: number;
    balanceCents: number;
    requestId: string | null;
    model: string;
}

export interface GenerationJsonResult<T> {
    data: T;
    billing: GenerationBilling;
}

export interface GenerationBlobResult {
    blob: Blob;
    contentType: string;
    billing: GenerationBilling;
}

/**
 * 生成代理成功时后端**原样透传上游响应体**（不是 { ok, data } 包装），
 * 所以不能复用 request()。这里只做「连不上 / 非 2xx」的归一化。
 */
async function requestRaw(path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    if (typeof init.body === "string" && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
    }
    const csrf = await csrfTokenFor((init.method ?? "GET").toUpperCase());
    if (csrf) headers.set(CSRF_HEADER, csrf);

    let res: Response;
    try {
        res = await fetch(`${LIHUO_SERVER_URL}${path}`, {
            ...init,
            headers,
            credentials: "include",
        });
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new ServerApiError("network_error", "", 0);
    }

    if (!res.ok) {
        const text = await res.text().catch(() => "");
        let code = `http_${res.status}`;
        let message = text;
        try {
            const body = JSON.parse(text) as { error?: { code?: string; message?: string } };
            code = body.error?.code ?? code;
            message = body.error?.message ?? message;
        } catch {
            /* 非 JSON，保留原文 */
        }
        throw new ServerApiError(code, message || res.statusText, res.status);
    }
    return res;
}

function billingOf(res: Response): GenerationBilling {
    return {
        costCents: Number(res.headers.get("X-Lihuo-Cost-Cents") ?? 0),
        balanceCents: Number(res.headers.get("X-Lihuo-Balance-Cents") ?? 0),
        requestId: res.headers.get("X-Lihuo-Request-Id") || null,
        model: res.headers.get("X-Lihuo-Model") ?? "",
    };
}

export interface GenerateOptions {
    /** 同一键只扣费一次；后端对重放返回 409 */
    idempotencyKey?: string;
    signal?: AbortSignal;
}

/** JSON 类生成（生图 / 向量），data 是上游原始结构 */
export async function generate<T = unknown>(
    endpoint: GenerationEndpoint,
    payload: Record<string, unknown>,
    opts: GenerateOptions = {},
): Promise<GenerationJsonResult<T>> {
    const res = await requestRaw(`/api/generate/${endpoint}`, {
        method: "POST",
        body: JSON.stringify(normalizeCloudPayload(payload)),
        headers: opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : undefined,
        signal: opts.signal,
    });
    const text = await res.text();
    let data: T;
    try {
        data = (text ? JSON.parse(text) : null) as T;
    } catch {
        throw new ServerApiError("invalid_response", "生成结果不是合法 JSON，二进制端点请改用 generateBlob()", res.status);
    }
    return { data, billing: billingOf(res) };
}

/** 二进制生成（语音），原样给 Blob，由调用方决定下载或播放 */
export async function generateBlob(
    endpoint: GenerationEndpoint,
    payload: Record<string, unknown>,
    opts: GenerateOptions = {},
): Promise<GenerationBlobResult> {
    const res = await requestRaw(`/api/generate/${endpoint}`, {
        method: "POST",
        body: JSON.stringify(normalizeCloudPayload(payload)),
        headers: opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : undefined,
        signal: opts.signal,
    });
    return {
        blob: await res.blob(),
        contentType: res.headers.get("content-type") ?? "application/octet-stream",
        billing: billingOf(res),
    };
}

export function getGenerationPrices(): Promise<{ items: GenerationPrice[] }> {
    return request("/api/generation-prices");
}

/* ------------------------------ 管理端 ------------------------------ */

export interface AdminUser {
    id: number;
    username: string;
    role: "admin" | "user";
    status: "active" | "banned";
    quotaCents: number;
    /** 虚拟积分 */
    points: number;
    displayName?: string | null;
    email?: string | null;
    createdAt: number;
    updatedAt?: number;
    lastLoginAt?: number | null;
}

export interface UsageRecord {
    id: number;
    model: string;
    status: string;
    costCents: number | null;
    promptTokens: number | null;
    completionTokens: number | null;
    gatewayQuota: number | null;
    gatewayRequestId: string | null;
    isStream: boolean;
    createdAt: number | null;
}

function nullableNumber(value: unknown): number | null {
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

export interface AuditLog {
    id: number;
    userId: number | null;
    username: string | null;
    action: string;
    target: string | null;
    detail: unknown;
    ip: string | null;
    createdAt: number;
}

export type CommerceOrder = {
    id: string; kind: "points" | "membership"; userId: number; username: string | null; name: string;
    priceCents: number; points: number; creditCents: number; status: string; provider: string | null;
    environment: string | null; createdAt: number; paidAt: number | null; refundedAt: number | null;
    days: number | null; entitlements: Record<string, number>;
};
type AlipayConfig = { appId: string; sellerId: string; callback: string | null; checks: Record<string, boolean>; ready: boolean; driver: string; environment: "sandbox" | "live"; enabled: boolean };
type FinanceTotal = { kind: string; grossCents: number; refundedCents: number; pendingCents: number; netCents: number };
export type FinanceEntry = { id: string; label: string | null; kind: string; amount: number; reference: string | null; createdAt: number };
export type CallbackEntry = { id: string; target: string; createdAt: number; environment: string; result: string; status?: string; amountCents?: number };

const commerce = "/api/admin/commerce";
const commerceOrder = (id: string) => `${commerce}/orders/${encodeURIComponent(id)}`;

export const commerceApi = {
    configuration: () => request<AlipayConfig>(`${commerce}/alipay`),
    toggle: (enabled: boolean) => request<AlipayConfig>(`${commerce}/alipay`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
    configCheck: () => request<AlipayConfig>(`${commerce}/alipay/check`, { method: "POST", body: "{}" }),
    test: (orderId: string) => request<{ found: boolean; environment: string; status: string | null; amountCents: number | null }>(`${commerce}/alipay/test`, { method: "POST", body: JSON.stringify({ orderId }) }),
    sandboxCheckout: (orderId: string) => request<{ checkoutUrl: string; environment: "sandbox" }>(`${commerce}/alipay/sandbox-checkout`, { method: "POST", body: JSON.stringify({ orderId }) }),
    callbacks: (page: number, limit: number, q: string) => request<{ items: CallbackEntry[]; total: number }>(`${commerce}/alipay/callbacks?${new URLSearchParams({ page: String(page), limit: String(limit), q })}`),
    orders: (query: Record<string, string>) => request<{ items: CommerceOrder[]; total: number }>(`${commerce}/orders?${new URLSearchParams(query)}`),
    detail: (id: string) => request<CommerceOrder>(commerceOrder(id)),
    check: (id: string) => request<{ order: CommerceOrder; found: boolean; source: string; status: string }>(`${commerceOrder(id)}/check`, { method: "POST", body: "{}" }),
    refund: (id: string, reason: string, queryOnly = false) => request<CommerceOrder>(`${commerceOrder(id)}/refund`, { method: "POST", body: JSON.stringify({ reason, queryOnly }) }),
    finance: () => request<{ items: FinanceTotal[] }>(`${commerce}/finance`),
    entries: (type: string, page: number, limit: number, q: string) => request<{ items: FinanceEntry[]; total: number }>(`${commerce}/finance/entries?${new URLSearchParams({ type, page: String(page), limit: String(limit), q })}`),
};

export interface AdminModelList {
    gatewayError: string | null;
    capabilities: string[];
    parameterWhitelist: Record<string, string[]>;
    items: RegistryModel[];
    unregistered: string[];
}

export interface AdminModelRow extends RegistryModel {
    price: { inCentsPer1k: number; outCentsPer1k: number } | null;
    generationPrice: { centsPerCall: number; enabled: boolean } | null;
}

export interface ModelPrice {
    model: string;
    inCentsPer1k: number;
    outCentsPer1k: number;
    enabled: boolean;
}

export interface ModelWrite {
    modelId?: string;
    displayName?: string;
    provider?: string;
    description?: string;
    capability?: RegistryModel["capability"];
    enabled?: boolean;
    streaming?: boolean;
    toolCalling?: boolean;
    vision?: boolean;
    contextLength?: number | null;
    maxOutputTokens?: number | null;
    accessTier?: RegistryModel["accessTier"];
    supportsVision?: boolean;
    supportsTools?: boolean;
    price?: { inCentsPer1k: number; outCentsPer1k: number };
}

export interface GatewayHealth {
    ok?: boolean;
    version?: string;
    latencyMs?: number;
    [key: string]: unknown;
}

/* ------------------------------ 渠道管理（P1） ------------------------------ */

export type ChannelProvider = "openai" | "anthropic" | "gemini" | "newapi" | "custom" | "mock";
export type ChannelHealthStatus = "unknown" | "healthy" | "degraded" | "unhealthy";

export interface ChannelBinding {
    id: number;
    channelId: string;
    modelId: string;
    providerModel: string;
    enabled: boolean;
    contextLength: number | null;
    maxOutputTokens: number | null;
    supportsStreaming: boolean;
    supportsVision: boolean;
    supportsTools: boolean;
    supportsVideo: boolean;
    upstreamInMicrosPer1k: number;
    upstreamOutMicrosPer1k: number;
    upstreamCallMicros: number;
    paramsOverride: Record<string, unknown>;
    createdAt: number;
    updatedAt: number;
}

export interface ChannelUsageSummary {
    channelId?: string;
    requests: number;
    success: number;
    failed: number;
    promptTokens?: number;
    completionTokens?: number;
    upstreamCostMicros: number;
    salesCents: number;
    avgLatencyMs: number;
    grossMarginMicros: number;
}

export interface ChannelRow {
    id: string;
    name: string;
    providerType: ChannelProvider;
    baseUrl: string;
    status: "enabled" | "disabled";
    priority: number;
    weight: number;
    maxConcurrency: number;
    timeoutMs: number;
    connectTimeoutMs: number;
    extraHeaders: Record<string, string>;
    providerOptions: Record<string, unknown>;
    healthStatus: ChannelHealthStatus;
    consecutiveFailures: number;
    lastHealthCheckAt: number | null;
    lastError: string | null;
    hasApiKey: boolean;
    apiKeyHint: string;
    apiKeyVersion: number;
    apiKeyUpdatedAt: number | null;
    source: string;
    bindingCount: number;
    createdAt: number;
    updatedAt: number;
    today: ChannelUsageSummary;
    bindings?: ChannelBinding[];
    healthChecks?: Array<{ ok: boolean; status: number | null; latencyMs: number; error: string | null; checkedAt: number }>;
}

export interface RouteDecision {
    id: number;
    request_id: string | null;
    user_id: number | null;
    endpoint: string;
    model_id: string;
    channel_id: string | null;
    provider_model: string | null;
    attempt: number;
    reason: string;
    candidates: Array<{ channelId: string; channelName: string; reason: string; eligible: boolean }>;
    status: string;
    error_code: string | null;
    key_source?: "platform" | "byok";
    byok_key_id?: string | null;
    latency_ms: number;
    created_at: number;
}

export interface ChannelWrite {
    name?: string;
    providerType?: ChannelProvider;
    baseUrl?: string;
    apiKey?: string;
    status?: "enabled" | "disabled";
    priority?: number;
    weight?: number;
    maxConcurrency?: number;
    timeoutMs?: number;
    connectTimeoutMs?: number;
    extraHeaders?: Record<string, string>;
    providerOptions?: Record<string, unknown>;
}

export interface ChannelBindingWrite {
    modelId?: string;
    providerModel?: string;
    enabled?: boolean;
    contextLength?: number | null;
    maxOutputTokens?: number | null;
    supportsStreaming?: boolean;
    supportsVision?: boolean;
    supportsTools?: boolean;
    supportsVideo?: boolean;
    upstreamInMicrosPer1k?: number;
    upstreamOutMicrosPer1k?: number;
    upstreamCallMicros?: number;
    paramsOverride?: Record<string, unknown>;
}


/**
 * 管理端接口。前端只做展示与交互，权限由后端 requireAdmin 强制校验；
 * 即使绕过这个客户端直接调 /api/admin/*，没有管理员会话也会被 401/403 拦下。
 */
export interface AdminQuotaPlan {
    id: string;
    name: string;
    description: string;
    enabled: boolean;
    isDefault: boolean;
    version: number;
    qps: number;
    burst: number;
    maxConcurrent: number;
    dailyRequests: number;
    imageDaily: number;
    imageConcurrent: number;
    audioDaily: number;
    audioConcurrent: number;
    streamConcurrent: number;
    streamIdleTimeoutMs: number;
    streamMaxDurationMs: number;
    requestTimeoutMs: number;
    maxChatRequestBytes: number;
    maxImageRequestBytes: number;
    maxAudioRequestBytes: number;
    maxResponseBytes: number;
    createdAt: number;
    updatedAt: number;
}

export interface AdminQuotaUser {
    userId: number;
    planId: string | null;
    plan: AdminQuotaPlan;
    limits: Omit<AdminQuotaPlan, "id" | "name" | "description" | "enabled" | "isDefault" | "version" | "createdAt" | "updatedAt">;
    overrides: Record<string, number>;
    usage: { requests: number; chat: number; image: number; audio: number; stream: number; concurrent: number; streams: number };
    resetAt: number;
}

export const adminApi = {
    quotaPlans(): Promise<{ items: AdminQuotaPlan[] }> {
        return request("/api/admin/byok-quota/plans");
    },
    createQuotaPlan(payload: Partial<AdminQuotaPlan> & { id: string; name: string }): Promise<AdminQuotaPlan> {
        return request("/api/admin/byok-quota/plans", { method: "POST", body: JSON.stringify(payload) });
    },
    updateQuotaPlan(id: string, payload: Partial<AdminQuotaPlan>): Promise<AdminQuotaPlan> {
        return request(`/api/admin/byok-quota/plans/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(payload) });
    },
    deleteQuotaPlan(id: string): Promise<{ deleted: string }> {
        return request(`/api/admin/byok-quota/plans/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    userQuota(id: number): Promise<AdminQuotaUser> {
        return request(`/api/admin/users/${id}/byok-quota`);
    },
    assignUserQuota(id: number, payload: { planId: string | null; overrides?: Record<string, number> }): Promise<AdminQuotaUser> {
        return request(`/api/admin/users/${id}/byok-quota`, { method: "PUT", body: JSON.stringify(payload) });
    },


    users(page = 1, limit = 20, keyword = ""): Promise<{ total: number; items: AdminUser[] }> {
        return request(`/api/admin/users?${new URLSearchParams({ page: String(page), limit: String(limit), q: keyword })}`);
    },
    createUser(payload: {
        username: string;
        password: string;
        role: "admin" | "user";
        quotaCents: number;
    }): Promise<{ id: number; username: string; role: string; quotaCents: number }> {
        return request("/api/admin/users", { method: "POST", body: JSON.stringify(payload) });
    },
    updateUser(
        id: number,
        payload: {
            status?: "active" | "banned";
            role?: "admin" | "user";
            quotaCents?: number;
            password?: string;
        },
    ): Promise<{ id: number; changed: Record<string, unknown> }> {
        return request(`/api/admin/users/${id}`, { method: "PATCH", body: JSON.stringify(payload) });
    },
    models(): Promise<AdminModelList> {
        return request("/api/admin/models?includeDisabled=true");
    },
    createModel(payload: ModelWrite): Promise<RegistryModel> {
        return request("/api/admin/models", { method: "POST", body: JSON.stringify(payload) });
    },
    updateModel(modelId: string, payload: ModelWrite): Promise<RegistryModel> {
        return request(`/api/admin/models/${encodeURIComponent(modelId)}`, {
            method: "PATCH",
            body: JSON.stringify(payload),
        });
    },
    deleteModel(modelId: string): Promise<{ deleted: string }> {
        return request(`/api/admin/models/${encodeURIComponent(modelId)}`, { method: "DELETE" });
    },
    prices(): Promise<{ items: ModelPrice[] }> {
        return request("/api/model-prices");
    },
    generationPrices(): Promise<{ items: GenerationPrice[] }> {
        return request("/api/generation-prices");
    },
    /** 调积分：虚拟点数，正数发放 / 负数扣减，必须带原因 */
    creditPoints(
        id: number,
        payload: { amount: number; reason: string; kind?: "grant" | "task" | "reward" | "redeem" | "adjust" | "revoke"; refId?: string },
    ): Promise<{ balance: number; transactionId: number }> {
        return request(`/api/admin/users/${id}/points`, { method: "POST", body: JSON.stringify(payload) });
    },
    /** 套餐管理：全部（含下架） */
    pointPackages(): Promise<{ items: PointPackage[] }> {
        return request("/api/admin/point-packages");
    },
    createPointPackage(payload: {
        name: string;
        subtitle?: string;
        priceCents: number;
        points: number;
        bonusPoints?: number;
        creditCents?: number;
        badge?: string;
        highlights?: string[];
        recommended?: boolean;
        enabled?: boolean;
        sortOrder?: number;
    }): Promise<PointPackage> {
        return request("/api/admin/point-packages", { method: "POST", body: JSON.stringify(payload) });
    },
    updatePointPackage(id: string, payload: Partial<{
        name: string;
        subtitle: string;
        priceCents: number;
        points: number;
        bonusPoints: number;
        creditCents: number;
        badge: string;
        highlights: string[];
        recommended: boolean;
        enabled: boolean;
        sortOrder: number;
    }>): Promise<PointPackage> {
        return request(`/api/admin/point-packages/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(payload) });
    },
    deletePointPackage(id: string): Promise<{ deleted?: string; disabled?: string; reason?: string }> {
        return request(`/api/admin/point-packages/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    pointOrders(query: { status?: string; q?: string; page?: number; limit?: number } = {}): Promise<{
        items: PointOrder[];
        total: number;
        page: number;
        limit: number;
        stats: { revenueCents: number; pendingOrders: number };
    }> {
        const params = new URLSearchParams();
        if (query.status) params.set("status", query.status);
        if (query.q) params.set("q", query.q);
        params.set("page", String(query.page ?? 1));
        params.set("limit", String(query.limit ?? 20));
        return request(`/api/admin/point-orders?${params.toString()}`);
    },
    confirmPointOrder(id: string, remark?: string): Promise<PointOrder> {
        return request(`/api/admin/point-orders/${encodeURIComponent(id)}/confirm`, { method: "POST", body: JSON.stringify({ remark }) });
    },
    refundPointOrder(id: string, reason?: string): Promise<PointOrder> {
        return request(`/api/admin/point-orders/${encodeURIComponent(id)}/refund`, { method: "POST", body: JSON.stringify({ reason }) });
    },
    /** 调额度：唯一入口，必须带原因；后端会写额度流水 */
    creditUser(
        id: number,
        payload: { amountCents: number; reason: string; kind?: "grant" | "recharge" | "redeem" | "refund" | "adjust"; refId?: string },
    ): Promise<{ balanceCents: number; transactionId: number }> {
        return request(`/api/admin/users/${id}/credit`, { method: "POST", body: JSON.stringify(payload) });
    },
    stats(): Promise<{
        users: { total: number; active: number };
        today: { calls: number; costCents: number; refunded: number };
        balanceCents: number;
        tasks: { running: number; failed: number };
    }> {
        return request("/api/admin/stats");
    },

    /* ------------------------------ 渠道管理（P1） ------------------------------ */

    channels(): Promise<{ items: ChannelRow[]; providers: ChannelProvider[]; mockAllowed: boolean }> {
        return request("/api/admin/channels");
    },
    channel(id: string): Promise<ChannelRow> {
        return request(`/api/admin/channels/${encodeURIComponent(id)}`);
    },
    createChannel(payload: ChannelWrite): Promise<ChannelRow> {
        return request("/api/admin/channels", { method: "POST", body: JSON.stringify(payload) });
    },
    updateChannel(id: string, payload: ChannelWrite): Promise<ChannelRow> {
        return request(`/api/admin/channels/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(payload) });
    },
    /** 换钥：只写不读，返回新的 hint 与版本 */
    rotateChannelKey(id: string, apiKey: string): Promise<{ id: string; keyVersion: number; apiKeyHint: string }> {
        return request(`/api/admin/channels/${encodeURIComponent(id)}/key`, { method: "PUT", body: JSON.stringify({ apiKey }) });
    },
    deleteChannel(id: string): Promise<{ deleted: string }> {
        return request(`/api/admin/channels/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    testChannel(id: string, modelId?: string): Promise<{
        ok: boolean;
        status: number;
        latencyMs: number;
        billable: boolean;
        modelId: string | null;
        error: string | null;
    }> {
        return request(`/api/admin/channels/${encodeURIComponent(id)}/test`, { method: "POST", body: JSON.stringify({ modelId }) });
    },
    healthCheckChannel(id: string, force = true): Promise<{
        channelId: string;
        ok: boolean;
        status: number;
        latencyMs: number;
        error: string | null;
        checkedAt: number;
        healthStatus: ChannelHealthStatus;
    }> {
        return request(`/api/admin/channels/${encodeURIComponent(id)}/health-check`, { method: "POST", body: JSON.stringify({ force }) });
    },
    channelUsage(id: string, days = 7): Promise<{
        days: number;
        summary: ChannelUsageSummary;
        models: Array<{ modelId: string; requests: number; success: number; failed: number; upstreamCostMicros: number; salesCents: number; promptTokens: number; completionTokens: number }>;
    }> {
        return request(`/api/admin/channels/${encodeURIComponent(id)}/usage?days=${days}`);
    },
    channelUsageOverview(days = 7): Promise<{
        days: number;
        items: Array<ChannelUsageSummary & { channelName: string }>;
        totals: { requests: number; success: number; failed: number; upstreamCostMicros: number; salesCents: number; grossMarginMicros: number };
    }> {
        return request(`/api/admin/channels/usage/overview?days=${days}`);
    },
    bindChannelModel(channelId: string, payload: ChannelBindingWrite & { modelId: string; providerModel: string }): Promise<ChannelBinding> {
        return request(`/api/admin/channels/${encodeURIComponent(channelId)}/models`, { method: "POST", body: JSON.stringify(payload) });
    },
    updateChannelBinding(bindingId: number, payload: ChannelBindingWrite): Promise<ChannelBinding> {
        return request(`/api/admin/channel-models/${bindingId}`, { method: "PATCH", body: JSON.stringify(payload) });
    },
    deleteChannelBinding(bindingId: number): Promise<{ deleted: number }> {
        return request(`/api/admin/channel-models/${bindingId}`, { method: "DELETE" });
    },
    routeDecisions(query: { modelId?: string; channelId?: string; limit?: number } = {}): Promise<{ items: RouteDecision[] }> {
        const params = new URLSearchParams();
        if (query.modelId) params.set("modelId", query.modelId);
        if (query.channelId) params.set("channelId", query.channelId);
        params.set("limit", String(query.limit ?? 50));
        return request(`/api/admin/route-decisions?${params.toString()}`);
    },
    /** 后端自身健康（不是网关），用于系统设置页 */
    serverHealth(): Promise<{ service: string; status: string; time: number; gateway: string; storage: string }> {
        return request("/health");
    },
    setGenerationPrice(model: string, payload: { centsPerCall: number; enabled?: boolean }): Promise<GenerationPrice> {
        return request(`/api/admin/generation-prices/${encodeURIComponent(model)}`, {
            method: "PUT",
            body: JSON.stringify(payload),
        });
    },
    async usage(limit = 100, page = 1, keyword = ""): Promise<{ items: UsageRecord[]; total: number }> {
        const query = new URLSearchParams({ limit: String(limit), page: String(page), q: keyword });
        const { items, total } = await request<{ items: Record<string, unknown>[]; total: number }>(`/api/admin/usage?${query}`);
        return { total, items: items.map((row) => ({ id: Number(row.id), model: String(row.model ?? "—"), status: String(row.status ?? "—"),
            costCents: row.status === "settled" ? nullableNumber(row.cost_cents) : null,
            promptTokens: nullableNumber(row.prompt_tokens), completionTokens: nullableNumber(row.completion_tokens),
            gatewayQuota: nullableNumber(row.gateway_quota), gatewayRequestId: typeof row.gateway_request_id === "string" ? row.gateway_request_id : null,
            isStream: row.endpoint === "chat/stream", createdAt: nullableNumber(row.created_at) })) };
    },
    audit(limit = 100): Promise<{ total: number; items: AuditLog[] }> {
        return adminApi.auditPage(1, limit);
    },
    /** 分页版审计日志：后端支持 page/limit 并返回 total，供 CrudPage 使用。 */
    async auditPage(page: number, limit: number, filter: { action?: string; keyword?: string } = {}): Promise<{ items: AuditLog[]; total: number; page: number; limit: number }> {
        const params = new URLSearchParams({ page: String(page), limit: String(limit) });
        if (filter.action) params.set("action", filter.action);
        if (filter.keyword) params.set("keyword", filter.keyword);
        const result = await request<{ items: Array<Omit<AuditLog, "userId" | "createdAt"> & { user_id: number | null; created_at: number }>; total: number; page: number; limit: number }>(`/api/admin/audit-logs?${params.toString()}`);
        return { ...result, items: result.items.map(({ user_id, created_at, ...row }) => ({ ...row, userId: user_id == null ? null : Number(user_id), createdAt: Number(created_at) })) };
    },
    gatewayHealth(): Promise<GatewayHealth> {
        return request("/api/gateway/health");
    },
};

/* ------------------------------ 云端生成（P0-2） ------------------------------ */

/** multipart 上传（图生图 / 蒙版编辑）：后端转成上游 multipart 并计费 */
export async function generateForm<T = unknown>(
    endpoint: GenerationEndpoint,
    form: FormData,
    opts: GenerateOptions = {},
): Promise<GenerationJsonResult<T>> {
    const res = await requestRaw(`/api/generate/${endpoint}`, {
        method: "POST",
        body: form,
        headers: opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : undefined,
        signal: opts.signal,
    });
    const text = await res.text();
    let data: T;
    try {
        data = (text ? JSON.parse(text) : null) as T;
    } catch {
        throw new ServerApiError("invalid_response", "生成结果不是合法 JSON", res.status);
    }
    return { data, billing: billingOf(res) };
}

export interface CloudTaskResult {
    mediaKey?: string;
    mime?: string;
    bytes?: number;
}

export interface CloudTask {
    id: string;
    type: "video" | "image" | "audio" | "text" | string;
    model: string;
    status: "queued" | "running" | "cancel_requested" | "succeeded" | "failed" | "canceled";
    result: CloudTaskResult | null;
    errorCode: string | null;
    /** 成功后回填的资产 ID；旧任务或未产生资产时为 null */
    assetId: string | null;
    projectId: string | null;
    nodeId: string | null;
    attempts: number;
    createdAt: number;
    finishedAt: number | null;
}

export function listTasks(params: { status?: string; type?: string; page?: number; limit?: number } = {}): Promise<{ items: CloudTask[]; total: number }> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) q.set(k, String(v));
    return request(`/api/tasks?${q}`);
}

/** 重试失败/已取消的任务：服务端按原请求参数重新走统一提交入口 */
export function retryTask(id: string): Promise<{ taskId: string; status: string; retriedFrom: string }> {
    return request(`/api/tasks/${encodeURIComponent(id)}/retry`, { method: "POST" });
}

/** 视频任务：创建后由服务端 worker 轮询上游，前端只查我们的任务状态 */
export function createVideoTask(
    payload: Record<string, unknown>,
    opts: GenerateOptions = {},
): Promise<{ taskId: string; providerTaskId: string | null; status: string }> {
    return request("/api/generate/video-generations", {
        method: "POST",
        body: JSON.stringify(normalizeCloudPayload(payload)),
        headers: opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : undefined,
    });
}

export function getTask(id: string): Promise<CloudTask> {
    return request(`/api/tasks/${encodeURIComponent(id)}`);
}

/** 取消结论：与后端 `applyCancelOutcome` 的结果一一对应（Phase 5 P0-3） */
export interface CloudCancelResult {
    canceled: boolean;
    /** 上游取消结论；不代表费用为零 */
    outcome: "cancelled" | "already_finished" | "unsupported" | "failed" | "unknown";
    /** 上游是否明确确认任务已停 */
    verified: boolean;
    /** 费用结论（独立于取消结论） */
    chargeOutcome?: "no_charge_confirmed" | "partial_charge_confirmed" | "full_charge_confirmed" | "charge_unknown";
    /** refunded=已自动退款；settled=按实际费用结算；review=转人工；unchanged=未动账 */
    moneyStatus?: "refunded" | "settled" | "review" | "unchanged";
    chargedCents?: number | null;
}

export function cancelTask(id: string): Promise<CloudCancelResult> {
    return request(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" });
}

export function getMediaUrl(key: string): Promise<{ url: string; expiresAt: number; mime: string }> {
    return request(`/api/media/${encodeURIComponent(key)}/url`);
}

/** 直传签名：返回一次性上传地址，字节不经过业务 API */
export function signMediaUpload(input: { mime: string; bytes: number }): Promise<{
    key: string;
    uploadUrl: string;
    method: "PUT";
    headers?: Record<string, string>;
    expiresAt: number;
}> {
    return request("/api/media/sign", { method: "POST", body: JSON.stringify(input) });
}

/** 上传完成后登记：服务端会核对对象真实大小 */
export function commitMediaUpload(input: {
    key: string;
    bytes: number;
    mime: string;
    sha256?: string;
    width?: number;
    height?: number;
    durationMs?: number;
}): Promise<{ key: string; bytes: number; mime: string }> {
    return request("/api/media/commit", { method: "POST", body: JSON.stringify(input) });
}

/* ------------------------------ 项目（P0-3） ------------------------------ */

export interface ProjectSummary {
    id: string;
    title: string;
    revision: number;
    schemaVersion: number;
    nodeCount: number;
    connectionCount: number;
    coverMediaKey: string | null;
    createdAt: number;
    updatedAt: number;
    deletedAt?: number | null;
}

export interface ProjectDetail extends ProjectSummary {
    payload: Record<string, unknown>;
}

export function listProjects(page = 1, limit = 100): Promise<{ items: ProjectSummary[]; total: number; page: number; limit: number }> {
    return request(`/api/projects?page=${page}&limit=${limit}`);
}

export function getProject(id: string): Promise<ProjectDetail> {
    return request(`/api/projects/${encodeURIComponent(id)}`);
}

export function createProjectRemote(input: { id: string; title: string; payload: Record<string, unknown>; schemaVersion?: number }): Promise<{ id: string; revision: number; updatedAt: number }> {
    return request("/api/projects", { method: "POST", body: JSON.stringify(input) });
}

export function saveProjectRemote(
    id: string,
    input: { revision: number; title?: string; payload?: Record<string, unknown>; schemaVersion?: number; coverMediaKey?: string | null },
): Promise<{ id: string; revision: number; updatedAt: number }> {
    return request(`/api/projects/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(input) });
}

export function deleteProjectRemote(id: string): Promise<{ deleted: string }> {
    return request(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function importProjectsRemote(projects: Array<Record<string, unknown>>, overwrite = false): Promise<{ imported: number; skipped: number }> {
    return request("/api/projects/import", { method: "POST", body: JSON.stringify({ projects, overwrite }) });
}

export interface ProjectVersionSummary {
    id: number;
    revision: number;
    title: string;
    nodeCount: number;
    connectionCount: number;
    label: string | null;
    createdAt: number;
}

export function listProjectVersions(projectId: string): Promise<{ items: ProjectVersionSummary[] }> {
    return request(`/api/projects/${encodeURIComponent(projectId)}/versions`);
}

export function restoreProjectVersion(projectId: string, versionId: number, revision: number): Promise<{ restoredFrom: number; revision: number; updatedAt: number }> {
    return request(`/api/projects/${encodeURIComponent(projectId)}/versions/${versionId}/restore`, {
        method: "POST",
        body: JSON.stringify({ revision }),
    });
}

/* ------------------------------ 会员 ------------------------------ */

export interface MembershipPlan {
    id: string;
    name: string;
    subtitle: string;
    priceCents: number;
    days: number;
    creditCents: number;
    points: number;
    tier: "member" | "pro";
    entitlements: Record<string, number>;
    badge: string | null;
    enabled: boolean;
    sortOrder: number;
}

export interface ActiveMembership {
    id: string;
    tier: string;
    planId: string;
    startedAt: number;
    expiresAt: number;
    entitlements: Array<{ key: string; total: number; used: number; periodEnd: number }>;
}

export function membershipPlans(): Promise<{ items: MembershipPlan[]; paymentDriver: PaymentDriver }> {
    return request("/api/membership/plans");
}

export function myMembership(): Promise<{ membership: ActiveMembership | null }> {
    return request("/api/membership/me");
}

export function createMembershipOrder(planId: string): Promise<{ id: string; priceCents: number; status: string }> {
    return request("/api/membership/orders", { method: "POST", body: JSON.stringify({ planId }) });
}

export type MembershipOrder = { id: string; name: string; priceCents: number; status: string; provider: string; createdAt: number };

export function myMembershipOrders(page = 1): Promise<{ items: MembershipOrder[]; total: number }> {
    return request(`/api/membership/orders?page=${page}`);
}

export const paymentApi = {
    checkout: (kind: "membership" | "points", id: string) => request<{ checkoutUrl: string }>(`/api/${kind === "membership" ? "membership/orders" : "point-orders"}/${encodeURIComponent(id)}/checkout`, { method: "POST", body: "{}" }),
    check: (kind: "membership" | "points", id: string) => request<{ status: string }>(`/api/${kind === "membership" ? "membership/orders" : "point-orders"}/${encodeURIComponent(id)}/check`, { method: "POST", body: "{}" }),
};

export function mockPayMembershipOrder(orderId: string): Promise<{ orderId: string; status: string; duplicate: boolean }> {
    return request(`/api/membership/orders/${orderId}/mock-pay`, { method: "POST", body: "{}" });
}

export function cancelMembership(immediate = false): Promise<{ status: string }> {
    return request("/api/membership/cancel", { method: "POST", body: JSON.stringify({ immediate }) });
}

export function restoreMembership(): Promise<{ status: string }> {
    return request("/api/membership/restore", { method: "POST", body: "{}" });
}

/* ------------------------------ v1.0：资产中心 / 短剧 / 案例广场 / Agent-Skill ------------------------------ */

export type AssetType = "character" | "scene" | "prop" | "costume" | "image" | "video" | "audio" | "prompt" | "storyboard" | "text" | "other";

export interface AssetCenterItem {
    assetId: string;
    assetType: AssetType;
    title: string;
    projectId: string | null;
    coverMediaKey: string | null;
    storageLocation: string | null;
    tags: string[];
    note: string | null;
    metadata: Record<string, unknown>;
    version: number;
    legacyLocalId: string | null;
    createdAt: number;
    updatedAt: number;
}

export interface AssetMigrationItem {
    localId: string;
    assetId: string | null;
    action: "created" | "skipped" | "conflict" | "failed";
    detail?: string;
}

export const assetCenterApi = {
    list(params: { assetType?: string; projectId?: string; keyword?: string; page?: number; limit?: number } = {}) {
        const q = new URLSearchParams();
        for (const [k, v] of Object.entries(params)) if (v) q.set(k, String(v));
        return request<{ items: AssetCenterItem[]; total: number }>(`/api/asset-center?${q}`);
    },
    create: (body: Partial<AssetCenterItem> & { assetType: AssetType }) =>
        request<AssetCenterItem>("/api/asset-center", { method: "POST", body: JSON.stringify(body) }),
    update: (assetId: string, patch: Partial<AssetCenterItem>) =>
        request<AssetCenterItem>(`/api/asset-center/${assetId}`, { method: "PATCH", body: JSON.stringify(patch) }),
    versions: (assetId: string) => request<{ items: Array<{ version: number; snapshot: AssetCenterItem; createdAt: number }> }>(`/api/asset-center/${assetId}/versions`),
    restore: (assetId: string, version: number) =>
        request<AssetCenterItem>(`/api/asset-center/${assetId}/restore`, { method: "POST", body: JSON.stringify({ version }) }),
    refs: (assetId: string) =>
        request<{ items: Array<{ id: number; refType: string; refId: string; taskId: string | null; createdAt: number }> }>(`/api/asset-center/${assetId}/refs`),
    link: (assetId: string, ref: { refType: string; refId: string; taskId?: string }) =>
        request<{ linked: boolean }>(`/api/asset-center/${assetId}/refs`, { method: "POST", body: JSON.stringify(ref) }),
    /** 本地资产批量迁移：items 为 localforage 里的旧记录；dryRun 只看计划 */
    migrate: (items: Array<{ localId: string; assetType: AssetType; content: Record<string, unknown> }>, dryRun = false) =>
        request<{ batchId: string | null; dryRun: boolean; items: AssetMigrationItem[] }>("/api/asset-center/migrate", {
            method: "POST",
            body: JSON.stringify({ items, dryRun }),
        }),
    revertMigration: (batchId: string) => request<{ reverted: number }>(`/api/asset-center/migrations/${batchId}`, { method: "DELETE" }),
};

export interface DramaShot {
    id: string;
    episodeId: string;
    number: number;
    status: string;
    version: number;
    data: Record<string, unknown>;
    updatedAt: number;
}

export const dramaApi = {
    projects: (page = 1) => request<{ items: Array<Record<string, unknown>>; total: number }>(`/api/drama/projects?page=${page}`),
    createProject: (title: string, extra: Record<string, unknown> = {}) =>
        request<{ id: string }>(`/api/drama/projects`, { method: "POST", body: JSON.stringify({ title, ...extra }) }),
    project: (id: string) => request<Record<string, unknown>>(`/api/drama/projects/${id}`),
    updateProject: (id: string, patch: Record<string, unknown>) =>
        request<{ id: string }>(`/api/drama/projects/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
    deleteProject: (id: string) => request<{ deleted: string }>(`/api/drama/projects/${id}`, { method: "DELETE" }),
    importScript: (id: string, text: string, sourceType = "text") =>
        request<{ chars: number; episodes: number }>(`/api/drama/projects/${id}/import`, { method: "POST", body: JSON.stringify({ text, sourceType }) }),
    /** DOCX/PDF 服务端解析：mammoth / pdf-parse，返回提取出的剧本文本长度与估算集数 */
    importDocument: async (id: string, file: File) => {
        const form = new FormData();
        form.append("file", file);
        // request() 会自动补 CSRF；FormData 时不能手动设置 Content-Type
        return request<{ id: string; sourceType: string; chars: number; episodes: number }>(`/api/drama/projects/${id}/import-file`, { method: "POST", body: form });
    },
    episodes: (projectId: string) => request<{ items: Array<Record<string, unknown>> }>(`/api/drama/projects/${projectId}/episodes`),
    createEpisode: (projectId: string, body: Record<string, unknown> = {}) =>
        request<Record<string, unknown>>(`/api/drama/projects/${projectId}/episodes`, { method: "POST", body: JSON.stringify(body) }),
    updateEpisode: (episodeId: string, patch: Record<string, unknown>) =>
        request<Record<string, unknown>>(`/api/drama/episodes/${episodeId}`, { method: "PATCH", body: JSON.stringify(patch) }),
    assets: (projectId: string, kind?: string) => request<{ items: Array<Record<string, unknown>> }>(`/api/drama/projects/${projectId}/assets${kind ? `?kind=${kind}` : ""}`),
    createAsset: (projectId: string, body: { kind: string; name: string; description?: string; assetId?: string; traits?: Record<string, unknown> }) =>
        request<Record<string, unknown>>(`/api/drama/projects/${projectId}/assets`, { method: "POST", body: JSON.stringify(body) }),
    updateAsset: (rowId: string, patch: Record<string, unknown>) =>
        request<Record<string, unknown>>(`/api/drama/assets/${rowId}`, { method: "PATCH", body: JSON.stringify(patch) }),
    shots: (episodeId: string) => request<{ items: DramaShot[] }>(`/api/drama/episodes/${episodeId}/shots`),
    /** 写入分镜；expectedVersion 与服务端不一致会 409，调用方应刷新后重试 */
    saveShots: (episodeId: string, shots: Array<{ id?: string; number?: number; data: Record<string, unknown>; expectedVersion?: number; status?: string }>) =>
        request<{ saved: string[] }>(`/api/drama/episodes/${episodeId}/shots`, { method: "PUT", body: JSON.stringify({ shots }) }),
    shotVersions: (shotId: string) =>
        request<{ items: Array<{ version: number; data: Record<string, unknown>; createdAt: number }> }>(`/api/drama/shots/${shotId}/versions`),
    restoreShot: (shotId: string, version: number) =>
        request<DramaShot>(`/api/drama/shots/${shotId}/restore`, { method: "POST", body: JSON.stringify({ version }) }),
    generate: (episodeId: string, body: { model: string; shotIds: string[]; promptField?: string; params?: Record<string, unknown> }) =>
        request<{ items: Array<{ shotId: string; taskId?: string; recordId?: string; error?: string; code?: string }> }>(`/api/drama/episodes/${episodeId}/shots/generate`, {
            method: "POST",
            body: JSON.stringify(body),
        }),
    generations: (projectId: string, page = 1) =>
        request<{ items: Array<Record<string, unknown>>; total: number }>(`/api/drama/projects/${projectId}/generations?page=${page}`),
};

export type DiscoveryStatus = "pending" | "approved" | "rejected" | "taken_down";

export interface DiscoveryCase {
    id: string;
    title: string;
    description: string;
    category: string;
    coverMediaKey: string | null;
    videoMediaKey: string | null;
    prompt: string;
    model: string;
    params?: Record<string, unknown>;
    refAssets?: unknown[];
    status: DiscoveryStatus;
    favorited?: boolean;
    favoriteCount?: number;
    author?: string;
    reviewNote?: string | null;
}

export type DiscoveryPublication = { title: string; category?: string; description?: string; coverMediaKey?: string; videoMediaKey?: string; prompt?: string; model?: string; params?: Record<string, unknown>; refAssets?: unknown[]; workflow: { nodes: unknown[]; edges?: unknown[] } };

export const discoveryApi = {
    list: (params: { category?: string; keyword?: string; model?: string; page?: number } = {}) => {
        const q = new URLSearchParams();
        for (const [k, v] of Object.entries(params)) if (v) q.set(k, String(v));
        return request<{ items: DiscoveryCase[]; total: number }>(`/api/discovery/cases?${q}`);
    },
    detail: (id: string) => request<DiscoveryCase>(`/api/discovery/cases/${id}`),
    mediaUrl: (id: string, kind: "cover" | "video") => `${LIHUO_SERVER_URL}/api/discovery/cases/${encodeURIComponent(id)}/media/${kind}`,
    publish: (body: DiscoveryPublication) =>
        request<{ id: string; status: string }>("/api/discovery/cases", { method: "POST", body: JSON.stringify(body) }),
    mine: () => request<{ items: Array<{ id: string; title: string; status: DiscoveryStatus; reviewNote: string | null; createdAt: number }> }>("/api/discovery/me"),
    favorite: (id: string, on: boolean) =>
        request<{ favorited: boolean }>(`/api/discovery/cases/${id}/favorite`, { method: on ? "POST" : "DELETE", ...(on ? { body: "{}" } : {}) }),
    /** 一键复用：返回已脱敏、节点/连线 ID 重映射后的工作流快照 */
    reuse: (id: string) =>
        request<{ caseId: string; nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>>; model: string; params: Record<string, unknown>; prompt: string }>(`/api/discovery/cases/${id}/reuse`),
};

/* ------------------------------ Agent / Skill 云端运行时（v1.0 G） ------------------------------ */

/** 与后端 SKILL_PERMISSIONS 一一对应 */
export type SkillPermission = "canvas.read" | "canvas.write" | "assets.read" | "assets.write" | "models.generate" | "network.fetch" | "local.files" | "local.bridge";
export const SKILL_PERMISSIONS: readonly SkillPermission[] = ["canvas.read", "canvas.write", "assets.read", "assets.write", "models.generate", "network.fetch", "local.files", "local.bridge"];
export type SkillStatus = "draft" | "published" | "disabled";
export type AgentStatus = "draft" | "published" | "disabled";
export type RunStatus = "queued" | "running" | "waiting_approval" | "succeeded" | "failed" | "cancelled";
export type RunStepStatus = "succeeded" | "waiting_approval" | "rejected";
export type ApprovalStatus = "pending" | "approved" | "rejected";

/** 时间戳均为秒；金额为整数「分」 */
export interface Skill {
    id: string;
    name: string;
    description: string;
    permissions: SkillPermission[];
    scope: string[];
    budgetCents: number;
    status: SkillStatus;
    createdAt: number;
    updatedAt: number;
}
export type SkillPatch = Partial<Pick<Skill, "name" | "description" | "permissions" | "scope" | "budgetCents">>;
export interface SkillVersion {
    id: number;
    version: number;
    checksum: string;
    publishedAt: number | null;
    createdAt: number;
}
export interface AgentProfile {
    id: string;
    name: string;
    description: string;
    skillIds: string[];
    config: Record<string, unknown>;
    status: AgentStatus;
    createdAt: number;
    updatedAt: number;
}
export type AgentPatch = Partial<Pick<AgentProfile, "name" | "description" | "skillIds" | "status">>;
export interface AgentRun {
    id: string;
    agentId: string;
    status: RunStatus;
    budgetCents: number;
    spentCents: number;
    context: unknown;
    error: string | null;
    createdAt: number;
    finishedAt: number | null;
}
export interface RunStep {
    id: number;
    seq: number;
    kind: string;
    status: RunStepStatus;
    input: unknown;
    costCents: number;
    createdAt: number;
}
export interface RunApproval {
    id: number;
    stepId: number;
    status: ApprovalStatus;
    note: string | null;
    createdAt: number;
    decidedAt: number | null;
}
/** GET /api/agent-runs/:id 的完整返回 */
export interface AgentRunDetail extends AgentRun {
    steps: RunStep[];
    approvals: RunApproval[];
}
/** 执行器上报步骤的请求体 */
export interface RunStepReport {
    kind: string;
    input?: unknown;
    costCents?: number;
    requiresApproval?: boolean;
}

export const agentSkillApi = {
    skills: () => request<{ items: Array<Record<string, unknown>> }>("/api/skills"),
    createSkill: (body: { name: string; description?: string; permissions?: string[]; scope?: string[]; budgetCents?: number }) =>
        request<Record<string, unknown>>("/api/skills", { method: "POST", body: JSON.stringify(body) }),
    addVersion: (skillId: string, manifest: Record<string, unknown>, publish = false) =>
        request<{ id: number; checksum: string; published: boolean }>(`/api/skills/${skillId}/versions`, { method: "POST", body: JSON.stringify({ manifest, publish }) }),
    agents: () => request<{ items: Array<Record<string, unknown>> }>("/api/agents"),
    createAgent: (body: { name: string; description?: string; skillIds?: string[] }) =>
        request<Record<string, unknown>>("/api/agents", { method: "POST", body: JSON.stringify(body) }),
    createRun: (agentId: string, budgetCents = 0, context?: Record<string, unknown>) =>
        request<{ id: string; status: string }>("/api/agent-runs", { method: "POST", body: JSON.stringify({ agentId, budgetCents, context }) }),
    run: (id: string) => request<Record<string, unknown>>(`/api/agent-runs/${id}`),

    // ---- 以下为精确类型版本（上面几个 Record 方法保持原样，供旧调用方使用） ----
    /** Skill 列表：自己拥有的 + 他人已发布的 */
    skillList: (): Promise<{ items: Skill[] }> => request("/api/skills"),
    skill: (id: string): Promise<Skill> => request(`/api/skills/${encodeURIComponent(id)}`),
    updateSkill: (id: string, patch: SkillPatch): Promise<Skill> =>
        request(`/api/skills/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
    disableSkill: (id: string): Promise<{ id: string; status: "disabled" }> =>
        request(`/api/skills/${encodeURIComponent(id)}/disable`, { method: "POST" }),
    /** 版本列表：仅作者可见，非作者会 404 skill_not_found */
    versions: (id: string): Promise<{ items: SkillVersion[] }> => request(`/api/skills/${encodeURIComponent(id)}/versions`),
    agentList: (): Promise<{ items: AgentProfile[] }> => request("/api/agents"),
    updateAgent: (id: string, patch: AgentPatch): Promise<AgentProfile> =>
        request(`/api/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
    runDetail: (id: string): Promise<AgentRunDetail> => request(`/api/agent-runs/${encodeURIComponent(id)}`),
    reportStep: (id: string, body: RunStepReport): Promise<{ stepId: number; seq: number }> =>
        request(`/api/agent-runs/${encodeURIComponent(id)}/steps`, { method: "POST", body: JSON.stringify(body) }),
    /** 审批：通过后步骤计入预算并回到 running；拒绝则运行直接 failed */
    approve: (id: string, approvalId: number, decision: "approve" | "reject", note?: string): Promise<{ runStatus: RunStatus }> =>
        request(`/api/agent-runs/${encodeURIComponent(id)}/approvals/${approvalId}`, { method: "POST", body: JSON.stringify({ decision, note }) }),
    finish: (id: string, status: "succeeded" | "failed" | "cancelled", error?: string): Promise<{ id: string; status: RunStatus; spentCents: number }> =>
        request(`/api/agent-runs/${encodeURIComponent(id)}/finish`, { method: "POST", body: JSON.stringify({ status, error }) }),
    /** 失败 / 已取消的运行恢复为 queued，保留已花预算与步骤记录 */
    resume: (id: string): Promise<{ id: string; status: "queued" }> =>
        request(`/api/agent-runs/${encodeURIComponent(id)}/resume`, { method: "POST" }),
};

export const adminMembershipApi = {
    plans: () => request<{ items: MembershipPlan[] }>("/api/admin/membership/plans"),
    upsertPlan: (body: Pick<MembershipPlan, "id" | "name" | "priceCents" | "days"> & Partial<MembershipPlan>) =>
        request<Record<string, unknown>>("/api/admin/membership/plans", { method: "POST", body: JSON.stringify(body) }),
    orders: (page = 1, limit = 20) => request<{ items: Array<Record<string, unknown>>; total: number }>(`/api/admin/membership/orders?limit=${limit}&offset=${(page - 1) * limit}`),
    refund: (orderId: string, reason: string) =>
        request<{ status: string }>(`/api/admin/membership/orders/${orderId}/refund`, { method: "POST", body: JSON.stringify({ reason }) }),
    reclaim: () => request<{ memberships: number }>("/api/admin/membership/reclaim", { method: "POST", body: "{}" }),
};

export const adminDiscoveryApi = {
    publish: (body: DiscoveryPublication) => request<{ id: string; status: DiscoveryStatus }>("/api/admin/discovery", { method: "POST", body: JSON.stringify(body) }),
    cases: (status: string, page = 1) => request<{ items: DiscoveryCase[]; total: number }>(`/api/admin/discovery?status=${status}&page=${page}`),
    reviews: (id: string) => request<{ items: Array<{ id: number; reviewer: string; action: string; note: string | null; createdAt: number }> }>(`/api/admin/discovery/${id}/reviews`),
    review: (id: string, action: "approve" | "reject" | "takedown", note?: string) =>
        request<{ id: string; status: string }>(`/api/admin/discovery/${id}/review`, { method: "POST", body: JSON.stringify({ action, note }) }),
};

export const requestAdminRecovery = (username: string, password: string) =>
    request<{ requestId: string; claimSecret: string }>("/api/auth/login", {
        method: "POST", body: JSON.stringify({ username, password, recovery: "request" }),
    });

export const claimAdminRecovery = (username: string, password: string, requestId: string, claimSecret: string) =>
    request<{ initializationToken: string }>("/api/auth/login", {
        method: "POST", body: JSON.stringify({ username, password, requestId, claimSecret, recovery: "claim" }),
    });

export const reviewAdminRecovery = (requestId: string, credentialId: string) =>
    request<{ options: PublicKeyCredentialRequestOptionsJSON; target: string; requestId: string }>("/api/auth/admin-recovery/approval", {
        method: "POST", body: JSON.stringify({ requestId, credentialId }),
    });

export async function approveAdminRecovery(requestId: string, credentialId: string, options: PublicKeyCredentialRequestOptionsJSON) {
    const assertion = await getAdminAssertion(options);
    await request("/api/auth/admin-recovery/approval", {
        method: "POST", body: JSON.stringify({ requestId, credentialId, challenge: options.challenge, assertion }),
    });
}

