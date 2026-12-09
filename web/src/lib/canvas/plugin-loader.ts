import { PACKAGED_PLUGIN_DIRECTORY } from "@/constant/env";
import { parseCanvasDeclaration } from "./plugin-declaration";
import { canMoveOfficialPlugin, computePluginIntegrity, identityMismatch, integrityEquals, isPluginIntegrity, PluginIntegrityError } from "@/lib/canvas/plugin-integrity";
import { assertPluginNodeOwnership, registerNodeDefinitions, unregisterPluginNodes } from "@/lib/canvas/node-registry";
import { getPluginRuntime } from "@/lib/canvas/plugin-runtime";
import { usePluginStore, type InstalledPlugin } from "@/stores/canvas/use-plugin-store";
import type { CanvasPlugin } from "@/types/canvas-plugin";
import i18n from "@/i18n";

const cleanups = new Map<string, () => void>();

// Only the same-origin release manifest may select a module from this reserved directory.
let packagedDigests: Promise<Set<string>> | undefined;
async function packagedModuleUrl(source: string) {
    const path = PACKAGED_PLUGIN_DIRECTORY;
    packagedDigests ??= fetch(path + "official-plugins.json", { mode: "same-origin", redirect: "error" })
        .then(async response => {
            if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return new Set<string>();
            const manifest = await response.json();
            return new Set<string>(manifest.plugins.map((entry: { integrity: string }) => entry.integrity));
        }).catch(() => { packagedDigests = undefined; return new Set<string>(); });
    const entries = await packagedDigests;
    if (!entries.size) return;
    const integrity = await computePluginIntegrity(source);
    if (!entries.has(integrity)) return;
    const url = path + integrity.slice("sha512-".length).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") + ".js";
    // Pin the bytes in the browser module map before import, including for cached installations.
    const link = document.createElement("link");
    if (!link.relList.supports("modulepreload")) throw new Error("浏览器不支持插件模块预加载校验");
    link.rel = "modulepreload";
    link.href = url;
    link.crossOrigin = "anonymous";
    link.integrity = integrity;
    try {
        await new Promise<void>((resolve, reject) => {
            link.onload = () => resolve();
            link.onerror = () => reject(new Error("随包插件模块完整性校验或加载失败"));
            document.head.appendChild(link);
        });
    } finally {
        link.remove();
    }
    return url;
}

// Executable code is reserved for manifest-pinned, same-origin release modules.
async function evaluatePluginSource(source: string): Promise<CanvasPlugin> {
    if (source.trimStart().startsWith("{")) return parseCanvasDeclaration(source);
    const url = await packagedModuleUrl(source);
    if (!url) throw new Error("此 JavaScript 插件需要迁移到 SDK 2 的 JSON 节点声明，原安装记录已保留");
    const mod = (await import(/* @vite-ignore */ url)) as { default?: unknown; plugin?: unknown };
    const exported = mod.default ?? mod.plugin;
    const plugin = typeof exported === "function" ? exported(getPluginRuntime()) : exported;
    assertPlugin(plugin);
    return plugin;
}

function assertPlugin(plugin: unknown): asserts plugin is CanvasPlugin {
    const value = plugin as Partial<CanvasPlugin> | null;
    if (!value || typeof value !== "object") throw new Error(i18n.t("canvas.pluginErrors.invalidExport"));
    if (!value.id || !Array.isArray(value.nodes) || !value.nodes.length) throw new Error(i18n.t("canvas.pluginErrors.missingFields"));
}

export function activatePlugin(plugin: CanvasPlugin) {
    assertPluginNodeOwnership(plugin.id, plugin.nodes);
    registerNodeDefinitions(plugin.nodes, plugin.id);
    const runtime = getPluginRuntime();
    const disposers: Array<() => void> = [];
    // Inject declared styles when enabled and remove them when disabled or uninstalled.
    if (plugin.css) disposers.push(runtime.injectCSS(plugin.css, plugin.id));
    const cleanup = plugin.setup?.(runtime);
    if (typeof cleanup === "function") disposers.push(cleanup);
    if (disposers.length) cleanups.set(plugin.id, () => disposers.forEach((dispose) => dispose()));
}

export function deactivatePlugin(pluginId: string) {
    if (pluginId === "builtin" || pluginId === "lihuo") return;
    cleanups.get(pluginId)?.();
    cleanups.delete(pluginId);
    unregisterPluginNodes(pluginId);
}

async function fetchPluginSource(url: string) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(i18n.t("canvas.pluginErrors.downloadFailed", { status: response.status }));
    return response.text();
}

/** 激活前复核缓存源码的摘要；缺失摘要的旧记录放行一次，下次更新时补写。 */
async function assertCachedSourceIntact(record: InstalledPlugin, source: string) {
    if (!record.integrity) return;
    if (!integrityEquals(await computePluginIntegrity(source), record.integrity)) throw new Error(i18n.t("canvas.pluginErrors.integrityCached"));
}

// Add a cache-busting parameter so watch builds load the latest output.
function withCacheBust(url: string) {
    return `${url}${url.includes("?") ? "&" : "?"}t=${Date.now()}`;
}

// Install or replace a plugin from a URL and enable it immediately.
// bustCache bypasses HTTP/CDN caches during upgrades while persisting a clean URL without the timestamp query.
// integrity: when the caller has a digest from an independent channel (plugin index / release note), the download
// must match it; a mismatch aborts the install instead of caching a possibly swapped bundle.
export type PluginInstallExpectation = { id?: string; version?: string };

function assertIntegrityDeclaration(integrity: string | null | undefined) {
    if (integrity !== undefined && !isPluginIntegrity(integrity)) throw new Error(i18n.t("canvas.pluginErrors.integrityMismatch"));
}

export async function installPluginFromUrl(url: string, opts?: { official?: boolean; bustCache?: boolean; integrity?: string | null; expect?: PluginInstallExpectation }) {
    assertIntegrityDeclaration(opts?.integrity);
    const source = await fetchPluginSource(opts?.bustCache ? withCacheBust(url) : url);
    const actualIntegrity = await computePluginIntegrity(source);
    if (opts?.integrity && !integrityEquals(actualIntegrity, opts.integrity)) throw new PluginIntegrityError("mismatch", actualIntegrity, opts.integrity);
    return commitPlugin(url, source, { official: opts?.official, integrity: actualIntegrity, verified: Boolean(opts?.integrity), expect: opts?.expect });
}

/**
 * 发布清单校验：注册表声明的是"哪个插件的哪个版本"，安装包必须真的是它。
 * 只有摘要还不够——一份被换掉的插件可以自带合法摘要，但 id/版本对不上就说明发布方和安装包不是一回事。
 */
function assertDeclaredIdentity(plugin: CanvasPlugin, expect?: PluginInstallExpectation) {
    const mismatch = identityMismatch({ id: plugin.id, version: plugin.version }, expect);
    if (!mismatch) return;
    throw new Error(
        i18n.t(mismatch.field === "id" ? "canvas.pluginErrors.manifestMismatch" : "canvas.pluginErrors.versionMismatch", {
            expected: mismatch.expected,
            actual: mismatch.actual,
        }),
    );
}

function assertPluginSourceOwner(plugin: CanvasPlugin, url: string, migrateFrom?: string) {
    assertPluginNodeOwnership(plugin.id, plugin.nodes);
    const existing = usePluginStore.getState().plugins.find(item => item.id === plugin.id);
    if (existing && existing.url !== migrateFrom && new URL(existing.url, document.baseURI).href !== new URL(url, document.baseURI).href) {
        throw new Error("此插件标识已绑定其他安装来源");
    }
}

async function commitPlugin(url: string, source: string, opts: { official?: boolean; integrity: string; verified: boolean; expect?: PluginInstallExpectation; migrateFrom?: string }) {
    const plugin = await evaluatePluginSource(source);
    assertDeclaredIdentity(plugin, opts.expect);
    assertPluginSourceOwner(plugin, url, opts.migrateFrom);
    deactivatePlugin(plugin.id); // Replace the previous version.
    usePluginStore.getState().upsert({ id: plugin.id, name: plugin.name || plugin.id, version: plugin.version || "0.0.0", description: plugin.description, url, source, enabled: true, official: opts.official, integrity: opts.integrity, verified: opts.verified });
    activatePlugin(plugin);
    return plugin;
}

// Upgrades always bypass caches. A URL is not a trust anchor: when the new bundle differs from the installed
// digest the caller has to pass acceptIntegrityChange, which the UI only does after the user confirms the change.
export async function updatePlugin(record: InstalledPlugin, opts?: { acceptIntegrityChange?: boolean; integrity?: string | null; verified?: boolean; expect?: PluginInstallExpectation; officialUrl?: string }) {
    assertIntegrityDeclaration(opts?.integrity);
    const officialUrl = opts?.officialUrl;
    const migrated = record.official === true && officialUrl && isPluginIntegrity(opts.integrity) &&
        canMoveOfficialPlugin(record.id, record.url, officialUrl, PACKAGED_PLUGIN_DIRECTORY, location.origin);
    const url = migrated ? officialUrl : record.url;
    const source = await fetchPluginSource(withCacheBust(url));
    const actualIntegrity = await computePluginIntegrity(source);
    // 注册表声明了摘要时按声明的校验（升级路径同样不能只信 URL）。
    if (opts?.integrity && !integrityEquals(actualIntegrity, opts.integrity)) {
        throw new PluginIntegrityError("mismatch", actualIntegrity, opts.integrity);
    }
    if (record.integrity && !integrityEquals(record.integrity, actualIntegrity) && !opts?.acceptIntegrityChange) {
        throw new PluginIntegrityError("changed", actualIntegrity, record.integrity);
    }
    // 用户确认内容变更只授权更新，旧版本的校验状态只能沿用到相同字节。
    const verified = Boolean(opts?.integrity) || (opts?.verified !== false && record.verified === true && record.integrity === actualIntegrity);
    if (opts?.expect?.id && opts.expect.id !== record.id) throw new Error("更新清单与已安装插件标识不符");
    return commitPlugin(url, source, { official: record.official, integrity: actualIntegrity, verified, migrateFrom: migrated ? record.url : undefined, expect: { ...opts?.expect, id: record.id } });
}

export async function setPluginEnabled(record: InstalledPlugin, enabled: boolean) {
    if (!enabled) {
        usePluginStore.getState().setEnabled(record.id, false);
        deactivatePlugin(record.id);
        return;
    }
    // Reload local plugins from their URL when enabled because the cached source may be stale.
    const source = record.local ? await fetchPluginSource(withCacheBust(record.url)) : record.source;
    await assertCachedSourceIntact(record, source);
    const plugin = await evaluatePluginSource(source);
    assertDeclaredIdentity(plugin, { id: record.id });
    activatePlugin(plugin);
    usePluginStore.getState().setEnabled(record.id, true);
}

export function uninstallPlugin(id: string) {
    deactivatePlugin(id);
    usePluginStore.getState().remove(id);
}

let loaded = false;

// Load installed and enabled plugins at application startup.
export async function ensurePluginsLoaded() {
    if (loaded) return;
    loaded = true;
    await usePluginStore.persist.rehydrate();
    await loadLocalPlugins(); // Discover disabled local plugins first, then activate all enabled records.
    const records = usePluginStore.getState().plugins.filter((record) => record.enabled);
    await Promise.all(
        records.map(async (record) => {
            try {
                // Local plugins use the latest output; other plugins use their cached source.
                const source = record.local ? await fetchPluginSource(withCacheBust(record.url)) : record.source;
                await assertCachedSourceIntact(record, source);
                const plugin = await evaluatePluginSource(source);
                assertDeclaredIdentity(plugin, { id: record.id });
                activatePlugin(plugin);
            } catch (error) {
                console.error(`[plugin] Failed to load: ${record.id}`, error);
            }
        }),
    );
    await loadDevPlugins();
}

// Discover local plugins from web/public/plugins, add them disabled, and expose them in the manager without a URL.
// Refresh metadata and source for existing records while preserving the enabled flag so persisted versions stay current.
async function loadLocalPlugins() {
    let urls: unknown;
    try {
        const response = await fetch("/plugins/index.json");
        if (!response.ok) return;
        urls = await response.json();
    } catch {
        return; // Skip when no local manifest exists, such as production builds without plugins.
    }
    if (!Array.isArray(urls) || !urls.length) return;
    const store = usePluginStore.getState();
    await Promise.all(
        urls.map(async (url: string) => {
            try {
                const source = await fetchPluginSource(withCacheBust(url));
                const plugin = await evaluatePluginSource(source);
                assertPluginSourceOwner(plugin, url);
                const existing = store.plugins.find((item) => item.id === plugin.id);
                store.upsert({
                    id: plugin.id,
                    name: plugin.name || plugin.id,
                    version: plugin.version || "0.0.0",
                    description: plugin.description,
                    url,
                    source,
                    enabled: existing?.enabled ?? false, // Preserve the user setting; new discoveries default to disabled.
                    local: true,
                    integrity: await computePluginIntegrity(source),
                });
            } catch (error) {
                console.error(`[plugin] Failed to discover local plugin: ${url}`, error);
            }
        }),
    );
}

// During local development, refetch VITE_DEV_PLUGINS URLs without caching or persistence on every startup.
// Together with watch builds, refreshing the page loads code changes without reinstalling the plugin.
async function loadDevPlugins() {
    const raw = import.meta.env.VITE_DEV_PLUGINS;
    if (!raw) return;
    const urls = raw.split(",").map((item) => item.trim()).filter(Boolean);
    await Promise.all(
        urls.map(async (url) => {
            try {
                const source = await fetchPluginSource(withCacheBust(url));
                const plugin = await evaluatePluginSource(source);
                assertPluginSourceOwner(plugin, url);
                deactivatePlugin(plugin.id);
                activatePlugin(plugin);
                console.info(`[plugin] Dev plugin loaded: ${plugin.id} (${url})`);
            } catch (error) {
                console.error(`[plugin] Failed to load dev plugin: ${url}`, error);
            }
        }),
    );
}
