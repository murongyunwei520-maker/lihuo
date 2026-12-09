import { PLUGIN_REGISTRY_URL } from "@/constant/env";
import { isPluginIntegrity } from "@/lib/canvas/plugin-integrity";

// An official registry item whose entry has been resolved to an absolute URL.
export type OfficialPluginEntry = {
    id: string;
    name: string;
    version: string;
    description?: string;
    icon?: string;
    url: string;
    /** undefined 表示未声明，null 表示声明无效、安装和更新均须拒绝。 */
    integrity?: string | null;
};

type RawEntry = { id?: string; name?: string; version?: string; description?: string; icon?: string; entry?: string; url?: string; integrity?: unknown; sha512?: unknown };
type RawManifest = { plugins?: RawEntry[] };

// Fetch the official registry and resolve relative entries against its URL for the existing URL installation flow.
export async function fetchOfficialPlugins(registryUrl: string = PLUGIN_REGISTRY_URL): Promise<OfficialPluginEntry[]> {
    const response = await fetch(registryUrl, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(i18n.t("canvas.pluginErrors.registryFailed", { status: response.status }));
    const data = (await response.json()) as RawManifest;
    const list = Array.isArray(data?.plugins) ? data.plugins : [];
    return list
        .filter((item): item is RawEntry & { id: string } => Boolean(item && item.id && (item.entry || item.url)))
        .map((item) => ({
            id: item.id,
            name: item.name || item.id,
            version: item.version || "0.0.0",
            description: item.description,
            icon: item.icon,
            url: item.url ? item.url : new URL(item.entry as string, response.url).toString(),
            integrity: declaredIntegrity(item),
        }));
}

function declaredIntegrity(item: RawEntry): string | null | undefined {
    let digest: string | undefined;
    for (const value of [item.integrity, item.sha512]) {
        if (value === undefined) continue;
        if (typeof value !== "string") return null;
        const raw = value.trim();
        const normalized = raw.startsWith("sha512-") ? raw : `sha512-${raw}`;
        if (!isPluginIntegrity(normalized) || (digest !== undefined && digest !== normalized)) return null;
        digest = normalized;
    }
    return digest;
}

// Compare semantic versions: positive means a is newer, negative means b is newer, and zero means equal.
// Compare numeric major.minor.patch components only and ignore non-numeric parts such as prerelease labels.
function compareSemver(a: string, b: string): number {
    const parse = (v: string) => v.split(".").map((part) => parseInt(part, 10) || 0);
    const [pa, pb] = [parse(a), parse(b)];
    for (let i = 0; i < 3; i++) {
        const diff = (pa[i] || 0) - (pb[i] || 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

// Return whether the remote version is newer than the installed version.
export function hasUpgrade(installedVersion: string, remoteVersion: string): boolean {
    return compareSemver(remoteVersion, installedVersion) > 0;
}
import i18n from "@/i18n";
