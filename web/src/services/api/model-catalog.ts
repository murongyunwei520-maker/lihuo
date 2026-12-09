// 统一模型注册中心（前端侧）：所有「某模型支持哪些参数、范围多大」的判断都从这里取。
// 数据源是桥接的 GET /api/model-catalog，它把账号态里真实探测到的面板能力（image-caps / video-caps）
// 聚合起来。面板没有的能力会带 supported:false —— 前端据此隐藏参数，不在组件里写死选项。
import { DOUBAO_BRIDGE_URL } from "./doubao-bridge";

export type ModelChannel = "bridge" | "api";

export type ParamSpec =
    | { type: "enum"; options: string[]; default?: string | null; supported?: boolean }
    | { type: "range"; min: number; max: number; step?: number; default?: number };

export type CapabilitySpec = {
    models: string[];
    parameters: Record<string, ParamSpec>;
    defaults: Record<string, unknown>;
};

export type ProviderCatalog = {
    provider: string;
    name: string;
    channel: ModelChannel;
    capabilities: Record<string, CapabilitySpec | null>;
    probedAt: string | null;
};

const CACHE_KEY = "lihuo:model-catalog-cache:v1";
const CACHE_TTL_MS = 5 * 60 * 1000;
let memory: { at: number; providers: ProviderCatalog[] } | null = null;

function readCache(): ProviderCatalog[] | null {
    if (memory && Date.now() - memory.at < CACHE_TTL_MS) return memory.providers;
    try {
        const raw = localStorage.getItem(CACHE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as { at: number; providers: ProviderCatalog[] };
        if (!parsed?.providers || Date.now() - parsed.at > CACHE_TTL_MS) return null;
        memory = parsed;
        return parsed.providers;
    } catch {
        return null;
    }
}

/** 拉取注册中心（带 5 分钟缓存）。桥接没起来时返回 null，调用方回退到本地常量。 */
export async function loadModelCatalog(options: { refresh?: boolean } = {}): Promise<ProviderCatalog[] | null> {
    if (!options.refresh) {
        const cached = readCache();
        if (cached) return cached;
    }
    try {
        const response = await fetch(`${DOUBAO_BRIDGE_URL}/api/model-catalog`, { signal: AbortSignal.timeout(4000) });
        if (!response.ok) return readCache();
        const data = (await response.json()) as { ok: boolean; providers?: ProviderCatalog[] };
        if (!data?.ok || !Array.isArray(data.providers)) return readCache();
        memory = { at: Date.now(), providers: data.providers };
        try {
            localStorage.setItem(CACHE_KEY, JSON.stringify(memory));
        } catch {
            /* 配额满就只留内存缓存 */
        }
        return data.providers;
    } catch {
        return readCache();
    }
}

/** 取某个渠道 + 能力的规格（拿不到就返回 null）。 */
export async function getCapabilitySpec(provider: string, capability: "image" | "video" | "text"): Promise<CapabilitySpec | null> {
    const catalog = await loadModelCatalog();
    const target = catalog?.find((item) => item.provider === provider);
    return target?.capabilities?.[capability] ?? null;
}

/** 某参数是否被面板支持；规格缺失时按「支持」处理，避免误伤旧流程。 */
export function isParamSupported(spec: CapabilitySpec | null, key: string): boolean {
    if (!spec) return true;
    const param = spec.parameters?.[key];
    if (!param) return false;
    if (param.type === "enum" && param.supported === false) return false;
    return true;
}
