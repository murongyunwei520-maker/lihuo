/**
 * 插件包完整性校验（移植自上游 infinite-canvas v1.0.0 插件体系，`packages/shared/src/plugins.ts`）。
 *
 * 上游以 SRI 字符串 `sha512-<base64>` 描述安装包摘要，服务端按版本下发 tarball 后由客户端核对。
 * 离火当前是「URL 直装 + 整份源码缓存」模型，没有 tarball 与 registry 服务，因此这里只保留
 * 与模型无关的那一半能力：摘要计算、严格比对、以及"内容变了必须显式确认"的判定。
 *
 * 安全前提：**安装来源是 URL 并不等于可信**。同一 URL 可以在任何时刻返回不同内容，
 * 所以摘要必须由独立的可信渠道（插件市场索引 / 发布说明）给出，或由用户对内容变更做一次显式确认。
 */

export const PLUGIN_INTEGRITY_PREFIX = "sha512-";

/** 只接受 `sha512-<base64>`，且 base64 必须能解出 64 字节，避免拿 "sha256-…" 或空串蒙混过关。 */
export function isPluginIntegrity(value: unknown): value is string {
    if (typeof value !== "string" || !value.startsWith(PLUGIN_INTEGRITY_PREFIX)) return false;
    const encoded = value.slice(PLUGIN_INTEGRITY_PREFIX.length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
    try {
        return atob(encoded).length === 64;
    } catch {
        return false;
    }
}

function toBase64(bytes: Uint8Array) {
    let binary = "";
    // 分块拼接，避免 String.fromCharCode(...bytes) 在大包上爆栈。
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
    }
    return btoa(binary);
}

/**
 * 对插件源码求摘要。
 *
 * 口径统一为「文本的 UTF-8 编码」，而不是 HTTP 响应的原始字节：本地缓存里存的是解码后的字符串，
 * 只有同一口径才能在"启动时复核缓存"这一步复现出相同摘要（否则带 BOM 的响应会在复核时误判为篡改）。
 */
export async function computePluginIntegrity(input: string | ArrayBuffer | Uint8Array): Promise<string> {
    const view = typeof input === "string" ? new TextEncoder().encode(input) : input instanceof Uint8Array ? input : new Uint8Array(input);
    const bytes = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
    const digest = await crypto.subtle.digest("SHA-512", bytes);
    return `${PLUGIN_INTEGRITY_PREFIX}${toBase64(new Uint8Array(digest))}`;
}

/** 定长比较，避免按字节短路泄漏摘要前缀。 */
export function integrityEquals(left: string, right: string) {
    if (left.length !== right.length) return false;
    let diff = 0;
    for (let index = 0; index < left.length; index += 1) diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
    return diff === 0;
}

export type PluginIntegrityFailure = "missing" | "malformed" | "mismatch";

/**
 * 校验插件内容。返回 null 表示通过。
 * `expected` 缺失时视为失败（missing），而不是放行——没有摘要就等于没有校验。
 */
export async function checkPluginIntegrity(input: string | ArrayBuffer | Uint8Array, expected: string | undefined): Promise<PluginIntegrityFailure | null> {
    if (!expected) return "missing";
    if (!isPluginIntegrity(expected)) return "malformed";
    const actual = await computePluginIntegrity(input);
    return integrityEquals(actual, expected) ? null : "mismatch";
}

export type PluginIdentity = { id?: string; version?: string };

/**
 * 发布清单校验的判定部分（纯函数，便于单测）。
 * 摘要只能证明"内容没变"，证明不了"这是注册表说的那个插件的那个版本"。
 */
export function identityMismatch(actual: PluginIdentity, expected?: PluginIdentity): { field: "id" | "version"; expected: string; actual: string } | null {
    if (expected?.id && actual.id && actual.id !== expected.id) return { field: "id", expected: expected.id, actual: actual.id };
    if (expected?.version && actual.version && actual.version !== expected.version) return { field: "version", expected: expected.version, actual: actual.version };
    return null;
}

export class PluginIntegrityError extends Error {
    readonly code: "mismatch" | "changed";
    readonly expected?: string;
    readonly actual: string;

    constructor(code: "mismatch" | "changed", actual: string, expected?: string) {
        super(`plugin integrity ${code}`);
        this.name = "PluginIntegrityError";
        this.code = code;
        this.expected = expected;
        this.actual = actual;
    }
}

/** An already-installed official plugin can move from the old registry CDN to its own release bundle. */
export function canMoveOfficialPlugin(id: string, currentUrl: string, targetUrl: string, directory: string, origin: string) {
    if (!["html", "markdown", "panorama", "sticky-note", "svg"].includes(id)) return false;
    const entry = id + ".js";
    return new URL(currentUrl, origin).href === "https://cdn.jsdelivr.net/gh/basketikun/infinite-canvas@plugins-dist/" + entry &&
        new URL(targetUrl, origin).href === new URL(entry, new URL(directory, origin)).href;
}
