// 豆包账号池 + 视频生成的本地桥接客户端。
// 所有数据都来自 doubao-bridge（它再调用 doubao-brain 的 dbb CLI），读不到就返回 unknown，不编造。
import { useDoubaoAccountStore } from "@/stores/use-doubao-account-store";
import { RUNTIME_DESKTOP_BRIDGE_URL } from "@/constant/runtime-config";
import { request as businessRequest, ServerApiError } from "./lihuo-server";
import { useBridgeProject } from "@/stores/use-bridge-project";
import type { DoubaoVideoReference } from "@/types/doubao-video";
import type { DoubaoGenerationMode, DoubaoRequestedParams } from "./doubao-request-params";

export const DOUBAO_BRIDGE_URL = (RUNTIME_DESKTOP_BRIDGE_URL
    ? new URL(RUNTIME_DESKTOP_BRIDGE_URL, window.location.origin).href
    : import.meta.env?.VITE_DOUBAO_BRIDGE_URL || "http://127.0.0.1:9091").replace(/\/+$/, "");

export type DoubaoAccountState = {
    busy: boolean;
    loginRunning: boolean;
    loggedIn: boolean | null;
    checkedAt: string | null;
    models: string[] | null;
    capabilities: string[] | null;
    error: { reason?: string; message?: string } | null;
    /** 上一次因套餐/额度被豆包拒绝的能力（同能力成功一次就清掉） */
    quotaBlock?: { capability?: string; message: string; at?: string } | null;
    /** 每个能力各有一条（一个号可能同时卡住视频和图片） */
    quotaBlocks?: { capability?: string; message: string; at?: string }[];
};

export type DoubaoAccount = {
    id: string;
    name: string;
    /** 账号所属站点：豆包（国内）或 Dola（国际版） */
    provider?: BridgeProvider;
    providerName?: string;
    createdAt: string;
    lastLoginAt: string | null;
    state: DoubaoAccountState;
};

export type DoubaoJobFile = {
    videoSource?: { assetId: string; accountId: string; upgradeSupported?: boolean } | null;
    index: number;
    sha256?: string | null;
    path: string;
    name: string;
    bytes: number | null;
    kind: string;
    contentType: string | null;
};

export type DoubaoJobStatus = "queued" | "running" | "succeeded" | "failed";

// 任务执行阶段：只用于展示「卡在哪一步」，不参与状态判断
export type DoubaoJobStage =
    | "queued"
    | "starting_browser"
    | "submitting"
    | "generating"
    | "downloading"
    | "collecting"
    | "returning"
    | "succeeded"
    | "failed";

export type DoubaoUnsupportedParam = {
    key: string;
    value?: unknown;
    reason: string;
};

export type DoubaoJob = {
    id: string;
    /** 应用侧生成请求身份：用于把 Bridge job 与本次提交绑定，旧 job 可能为空。 */
    requestId?: string | null;
    nodeId?: string | null;
    accountId: string;
    accountName: string;
    prompt: string;
    capability: string;
    mode: string;
    status: DoubaoJobStatus;
    stage?: DoubaoJobStage | null;
    stageTimestamps?: Record<string, string> | null;
    createdAt: string;
    startedAt?: string | null;
    finishedAt?: string | null;
    elapsedMs?: number | null;
    progress?: string;
    modelName?: string | null;
    requestedParams?: Partial<DoubaoRequestedParams> | null;
    /** 桥接实际交给执行器的参数（已按网页端能力收敛） */
    appliedParams?: Partial<DoubaoRequestedParams> | null;
    /** 网页端没有对应控件、因此没有提交的参数；不会静默丢弃 */
    unsupportedParams?: DoubaoUnsupportedParam[] | null;
    actualParams?: { model: string | null; ratio: string | null; duration: number | null; resolution: string | null; source: string } | null;
    files: DoubaoJobFile[];
    error: { reason?: string; message?: string } | null;
    text?: string;
    stderr?: string[];
    modes?: { model?: string | null; capability?: string | null } | null;
    confirmRounds?: number | null;
};

export type DoubaoModelInfo = {
    current: string | null;
    options: string[];
    capabilities: string[];
};

export class BridgeRequestError extends Error {
    status: number;
    /** 请求是否可能已经被桥接/上游接受：网络中断、5xx、响应体损坏时为 true。 */
    ambiguous: boolean;

    constructor(message: string, status: number, ambiguous: boolean) {
        super(message);
        this.name = "BridgeRequestError";
        this.status = status;
        this.ambiguous = ambiguous;
    }
}

export function isAmbiguousBridgeError(error: unknown) {
    return error instanceof BridgeRequestError && error.ambiguous;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response;
    try {
        response = await fetch(`${DOUBAO_BRIDGE_URL}${path}`, {
            ...init,
            headers: { "content-type": "application/json", ...(init?.headers || {}) },
        });
    } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new BridgeRequestError(error instanceof Error ? error.message : "桥接网络请求失败", 0, true);
    }
    const text = await response.text();
    let data: unknown = null;
    try {
        data = JSON.parse(text);
    } catch {
        throw new BridgeRequestError(text || `请求失败（${response.status}）`, response.status, response.ok || response.status >= 500);
    }
    const record = data as { ok?: boolean; error?: unknown };
    if (!response.ok || record?.ok === false) {
        const error = record?.error;
        const message = typeof error === "string" ? error : (error as { message?: string })?.message || `请求失败（${response.status}）`;
        throw new BridgeRequestError(message, response.status, response.status >= 500);
    }
    return data as T;
}

export async function bridgeHealth() {
    return request<{ ok: boolean; cliExists: boolean; accounts: number; running: number; bridgeDeviceId?: string }>("/api/health");
}

/** 豆包账号池的站点：doubao = 国内豆包，dola = 国际版 Dola */
export type BridgeProvider = "doubao" | "dola";

export async function listAccounts(provider?: BridgeProvider) {
    const query = provider ? `?provider=${provider}` : "";
    const data = await request<{ ok: boolean; accounts: DoubaoAccount[] }>(`/api/accounts${query}`);
    return data.accounts;
}

export async function createAccount(name: string, provider: BridgeProvider = "doubao") {
    const data = await request<{ ok: boolean; account: DoubaoAccount }>("/api/accounts", { method: "POST", body: JSON.stringify({ name, provider }) });
    return data.account;
}

export async function deleteAccount(id: string) {
    await request(`/api/accounts/${id}`, { method: "DELETE" });
}

/** 打开真实豆包浏览器等人工扫码；耗时可能到几分钟。 */
export async function loginAccount(id: string) {
    const data = await request<{ ok: boolean; account: DoubaoAccount }>(`/api/accounts/${id}/login`, { method: "POST", body: "{}" });
    return data.account;
}

/** 应用内扫码：助手在后台开真实浏览器，我们只把二维码截图取回来。 */
export async function startQrLogin(id: string, refresh = false) {
    return request<{ ok: boolean; started: boolean; message?: string }>(`/api/accounts/${id}/qr-login`, { method: "POST", body: JSON.stringify({ refresh }) });
}

export type DoubaoQrStatus = {
    state: "idle" | "starting" | "waiting" | "logged_in" | "timeout" | "closed" | "cancel" | "canceled" | "error" | "unknown";
    message?: string;
    updatedAt?: string;
    shot?: string;
};

export async function fetchQrStatus(id: string) {
    return request<{ ok: boolean; status: DoubaoQrStatus; loggedIn: boolean | null }>(`/api/accounts/${id}/qr-login/status`);
}

export async function cancelQrLogin(id: string) {
    await request(`/api/accounts/${id}/qr-login/cancel`, { method: "POST", body: "{}" });
}

export function qrImageUrl(id: string, bust: number) {
    return `${DOUBAO_BRIDGE_URL}/api/accounts/${id}/qr-login.png?t=${bust}`;
}

/** 弹窗登录：窗口不会自己关，检测到真实登录态才保存并关闭。 */
export type DoubaoWindowStatus = {
    state: "idle" | "starting" | "waiting" | "saving" | "logged_in" | "timeout" | "closed" | "cancel" | "canceled" | "error" | "unknown";
    message?: string;
    updatedAt?: string;
    cookies?: string[];
};

export async function startWindowLogin(id: string) {
    return request<{ ok: boolean; started: boolean }>(`/api/accounts/${id}/window-login`, { method: "POST", body: "{}" });
}

export async function fetchWindowStatus(id: string) {
    return request<{ ok: boolean; status: DoubaoWindowStatus; loggedIn: boolean | null }>(`/api/accounts/${id}/window-login/status`);
}

export async function cancelWindowLogin(id: string) {
    await request(`/api/accounts/${id}/window-login/cancel`, { method: "POST", body: "{}" });
}

/** 打开（或前置）该账号唯一的豆包窗口；不会重复开窗。 */
export async function openAccountWindow(id: string) {
    return request<{ ok: boolean; reused: boolean; focused?: boolean; port?: number }>(`/api/accounts/${id}/open`, { method: "POST", body: "{}" });
}

export async function closeAccountWindow(id: string) {
    await request(`/api/accounts/${id}/close`, { method: "POST", body: "{}" });
}

export async function fetchAccountWindowStatus(id: string) {
    return request<{ ok: boolean; running: boolean; status: { state?: string; message?: string } }>(`/api/accounts/${id}/open/status`);
}

export async function logoutAccount(id: string) {
    await request(`/api/accounts/${id}/logout`, { method: "POST", body: "{}" });
}

export async function checkAccount(id: string) {
    const data = await request<{ ok: boolean; doctor: { loggedIn: boolean | null; models: string[] | null; capabilities: string[] | null; checkedAt: string } }>(`/api/accounts/${id}/doctor`);
    return data.doctor;
}

/** 读豆包网页端真实可用的模型与能力栏。 */
export async function fetchAccountModels(id: string) {
    const data = await request<{ ok: boolean; current: string | null; options: string[]; capabilities: string[] }>(`/api/accounts/${id}/models`);
    return { current: data.current, options: data.options, capabilities: data.capabilities } satisfies DoubaoModelInfo;
}

/** 豆包「视频生成」面板的真实参数（模型 / 比例 / 时长），只读。 */
export type DoubaoVideoCaps = {
    ok?: boolean;
    capability: string;
    labels?: string[];
    model: { current: string | null; options: string[] };
    ratio: { current: string | null; options: string[] };
    duration: { current: number | null; min: number | null; max: number | null };
    /** 网页端如果没有分辨率控件，必须显式写 supported=false；不能凭经验假定 720p 已生效。 */
    resolution?: { current: string | null; options: string[]; supported: boolean };
    readAt: string;
};

/** 能力快照来源：live=本次真实刷新；cache=12 小时内缓存；stale-cache=刷新失败后的旧快照。 */
export type DoubaoVideoCapsSnapshot = {
    caps: DoubaoVideoCaps;
    cached: boolean;
    stale: boolean;
    source: "live" | "cache" | "stale-cache";
    fetchedAt: string;
    error?: string;
};

export async function fetchVideoCaps(id: string, refresh = false): Promise<DoubaoVideoCapsSnapshot> {
    const data = await request<{ ok: boolean; caps: DoubaoVideoCaps; cached?: boolean; stale?: boolean; source?: "live" | "cache" | "stale-cache"; fetchedAt?: string; error?: string }>(`/api/accounts/${id}/video-caps${refresh ? "?refresh=1" : ""}`);
    const stale = Boolean(data.stale);
    const cached = Boolean(data.cached) || stale;
    const source = data.source ?? (stale ? "stale-cache" : cached ? "cache" : "live");
    return {
        caps: data.caps,
        cached,
        stale,
        source,
        fetchedAt: data.fetchedAt ?? new Date().toISOString(),
        error: data.error,
    };
}

/** 图片生成面板的真实参数（模型 / 比例）。 */
export type DoubaoImageCaps = {
    capability: string;
    model: { current: string | null; options: string[] };
    ratio: { current: string | null; options: string[] };
    readAt: string;
};

export async function fetchImageCaps(id: string, refresh = false) {
    const data = await request<{ ok: boolean; caps: DoubaoImageCaps; cached?: boolean }>(`/api/accounts/${id}/image-caps${refresh ? "?refresh=1" : ""}`);
    return data.caps;
}

type BridgeAction = "create" | "status" | "cancel" | "file" | "upload" | "upgrade-options" | "upgrade-submit" | "upgrade-status" | "upgrade-resume" | "upgrade-file";

async function bridgeScope() {
    const projectId = useBridgeProject.getState().projectId;
    if (!projectId) throw new Error("请先在豆包账号中心选择已登记的服务端项目");
    const { bridgeDeviceId: deviceId } = await bridgeHealth();
    if (!deviceId) throw new Error("请先为本机 Bridge 完成设备配对");
    return { projectId, deviceId };
}

export async function registerBridgeTask(requestId?: string): Promise<string> {
    const scope = await bridgeScope();
    const task = await businessRequest<{ taskId: string; localJobId: string; deviceId: string; projectId: string }>("/api/bridge-tasks", {
        method: "POST", body: JSON.stringify({ ...scope, requestId: requestId || crypto.randomUUID() }),
    });
    if (!task.taskId || task.localJobId !== task.taskId || task.deviceId !== scope.deviceId || task.projectId !== scope.projectId) throw new Error("服务端任务登记与所选项目或设备不一致");
    return task.taskId;
}

async function sha256(bytes: ArrayBuffer) {
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), value => value.toString(16).padStart(2, "0")).join("");
}

async function taskHeaders(taskId: string, operation: BridgeAction, path: string, method: string, body: string) {
    if (!taskId) throw new Error("缺少已登记的服务端任务");
    const resource = await sha256(new TextEncoder().encode(JSON.stringify([method, path, body])).buffer);
    const { grant } = await businessRequest<{ grant: string }>(`/api/bridge-tasks/${encodeURIComponent(taskId)}/grants`, {
        method: "POST", body: JSON.stringify({ operation, resource }),
    });
    return { "X-Movra-Bridge-Task": taskId, "X-Movra-Bridge-Grant": grant };
}

async function taskRequest<T>(taskId: string, operation: BridgeAction, path: string, init?: { method: string; body: string }) {
    const headers = await taskHeaders(taskId, operation, path, init?.method || "GET", init?.body || "");
    return request<T>(path, { ...init, headers, redirect: "error" });
}

export async function readBridgeFile(taskId: string, path: string, range?: string) {
    const operation = /^\/api\/video-upgrades\/[\w-]+\/file$/.test(path) ? "upgrade-file" : "file";
    const match = /^\/api\/jobs\/([\w-]+)\/files\/\d+$/.exec(path);
    if (operation === "file" && (!match || match[1] !== taskId)) throw new Error("无效的任务文件地址");
    const headers = await taskHeaders(taskId, operation, path, "GET", "");
    const response = await fetch(DOUBAO_BRIDGE_URL + path, { headers: { ...headers, ...(range ? { Range: range } : {}) }, redirect: "error" });
    if (!response.ok) throw new Error(`读取任务文件失败（${response.status}）`);
    return response;
}

/** 把素材字节上传到账号目录，返回本地路径（真正的 --attach 入参）。 */
export async function uploadAttachment(taskId: string, accountId: string, file: Blob, name: string) {
    const path = `/api/uploads?accountId=${encodeURIComponent(accountId)}&name=${encodeURIComponent(name)}`;
    const headers = await taskHeaders(taskId, "upload", path, "POST", await sha256(await file.arrayBuffer()));
    const response = await fetch(DOUBAO_BRIDGE_URL + path, {
        headers, redirect: "error",
        method: "POST",
        body: file,
    });
    const data = (await response.json()) as { ok?: boolean; path?: string; error?: string };
    if (!response.ok || !data.ok || !data.path) throw new Error(data.error || "素材上传失败");
    return data.path;
}

export async function createVideoJob(taskId: string, input: {
    accountId?: string;
    /** 本次任务走哪个站点（由模型决定）：桥接只会调度同站点的账号 */
    provider?: BridgeProvider;
    accountSelectionMode?: "auto" | "manual" | "round-robin";
    prompt: string;
    attachments?: string[];
    mode?: DoubaoGenerationMode;
    capability?: string;
    expectedArtifactKind?: "image" | "video" | "text";
    modelName?: string;
    requestedParams?: DoubaoRequestedParams;
    /** 应用侧每次正式提交的请求身份；Bridge 原样记录，导入前必须核对。 */
    requestId?: string;
    nodeId?: string;
    /** 本次任务是否同账号并发执行；缺省沿用画布设置（排队）。 */
    executionMode?: "serial" | "parallel";
}) {
    const data = await taskRequest<{ ok: boolean; job: { id: string; status: DoubaoJobStatus } }>(taskId, "create", "/api/jobs", {
        method: "POST",
        body: JSON.stringify({ executionMode: useDoubaoAccountStore.getState().executionMode, ...input, capability: input.capability || "视频生成" }),
    }).catch(async (error: unknown) => {
        if (error instanceof BridgeRequestError && error.ambiguous) {
            // POST 的响应可能丢失。只查询原登记任务，避免再次派发。
            const existing = await getJob(taskId).catch(() => null);
            if (existing?.id === taskId) return { ok: true, job: existing };
        }
        throw error;
    });
    if (data.job.id !== taskId) throw new Error("桥接任务与服务端登记不一致");
    return data.job;
}

export async function getJob(id: string): Promise<DoubaoJob | null> {
    try {
        const data = await taskRequest<{ ok: boolean; job: DoubaoJob }>(id, "status", `/api/jobs/${encodeURIComponent(id)}`);
        return data.job;
    } catch (error) {
        // 桥接重启后极老的任务可能连磁盘产物都没了：这不是错误弹窗，是「查不到」，
        // 交给调用方决定（检查器留空、生成流程重新开始），不要一打开画布就弹「任务不存在」。
        const message = error instanceof Error ? error.message : String(error);
        if ((error instanceof BridgeRequestError || error instanceof ServerApiError) && error.status === 404) return null;
        if (/任务不存在/.test(message) || /file not found/i.test(message)) return null;
        throw error;
    }
}

export function verifiedVideoReference(job: DoubaoJob, index: number): DoubaoVideoReference | undefined {
    const file = job.files.find((item) => item.index === index);
    const source = file?.videoSource;
    if (!source || source.accountId !== job.accountId || !source.assetId.startsWith(`${job.id}:`)) return;
    return { jobId: job.id, index, assetId: source.assetId, accountId: source.accountId, upgradeSupported: source.upgradeSupported === true };
}

export function bridgeVideoFile(value: string) {
    const prefix = `${DOUBAO_BRIDGE_URL}/api/jobs/`;
    if (!value.startsWith(prefix)) return null;
    const match = /^([\w-]+)\/files\/(\d+)$/.exec(value.slice(prefix.length));
    return match ? { jobId: match[1], index: Number(match[2]) } : null;
}

/** 取消桥接里的任务：前端中断/重新生成时必须真正停掉后台 Runner，否则旧产物会晚到并覆盖新卡片。 */
export async function cancelJob(id: string) {
    await taskRequest(id, "cancel", `/api/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST", body: "{}" });
}

export type VideoUpgradeTask = { id: string; status: "running" | "paused" | "succeeded"; error?: string; quality: string; result?: { width: number; height: number } };
export async function videoUpgradeOptions(source: { jobId: string; index: number }) {
    return (await taskRequest<{ options: { value: string; label: string }[] }>(source.jobId, "upgrade-options", "/api/video-upgrades/options", { method: "POST", body: JSON.stringify(source) })).options;
}
export async function createVideoUpgrade(source: { jobId: string; index: number }, quality: string) {
    return (await taskRequest<{ task: VideoUpgradeTask }>(source.jobId, "upgrade-submit", "/api/video-upgrades", { method: "POST", body: JSON.stringify({ ...source, quality }) })).task;
}
export async function getVideoUpgrade(parentId: string, id: string, resume = false) {
    return (await taskRequest<{ task: VideoUpgradeTask }>(parentId, resume ? "upgrade-resume" : "upgrade-status", `/api/video-upgrades/${encodeURIComponent(id)}${resume ? "/resume" : ""}`, resume ? { method: "POST", body: "{}" } : undefined)).task;
}

/** 按画布节点找最近一次任务：结果只回这个节点。 */
export async function findJobForNode(nodeId: string) {
    return (await listJobs()).find(job => job.nodeId === nodeId) || null;
}

export async function listJobs(limit = 50): Promise<DoubaoJob[]> {
    if (!useBridgeProject.getState().projectId) return [];
    const scope = await bridgeScope();
    const { items } = await businessRequest<{ items: { taskId: string }[] }>("/api/bridge-tasks?" + new URLSearchParams({ ...scope, limit: String(limit) }));
    const jobs = await Promise.all(items.slice(0, limit).map(item => getJob(item.taskId)));
    return jobs.filter((job): job is DoubaoJob => Boolean(job));
}

export function jobFileUrl(jobId: string, index: number) {
    return `${DOUBAO_BRIDGE_URL}/api/jobs/${jobId}/files/${index}`;
}

/** 不同阶段用不同间隔：排队别太勤，下载阶段要快，生成阶段 2 秒刚好。 */
function pollGapFor(job: DoubaoJob | null, fallback: number) {
    if (!job) return fallback;
    switch (job.stage) {
        case "queued":
            return 3000;
        case "downloading":
        case "collecting":
        case "returning":
            return 1500;
        case "starting_browser":
        case "submitting":
        case "generating":
            return 2000;
        default:
            return fallback;
    }
}

/** 轮询到任务结束（供节点与页面复用）。 */
export async function waitJob(id: string, onProgress?: (job: DoubaoJob) => void, intervalMs = 2000, timeoutMs = 45 * 60 * 1000, signal?: AbortSignal) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        const job = await getJob(id);
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        // 任务真的没了（连磁盘产物都不在）：明确失败，别让界面一直「生成中」
        if (!job) throw new Error("任务已在桥接重启后失效，请重新生成");
        onProgress?.(job);
        if (job.status === "succeeded" || job.status === "failed") return job;
        // 后端图片最长 25 分钟、视频 35 分钟才判失败；这里只做兜底，超时也不要把节点标成失败，
        // 任务仍在后台跑，刷新页面还能继续查询同一个 jobId。
        if (Date.now() > deadline) return job;
        const gap = pollGapFor(job, intervalMs);
        await new Promise<void>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout>;
            const onAbort = () => {
                clearTimeout(timer);
                reject(new DOMException("Aborted", "AbortError"));
            };
            timer = setTimeout(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
            }, gap);
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
        });
    }
}
