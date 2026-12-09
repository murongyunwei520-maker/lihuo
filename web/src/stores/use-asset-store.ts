import { storageKey } from "@/constant/app";
import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { nanoid } from "nanoid";
import { localForageStorage } from "@/lib/localforage-storage";
import { ensureImagePreview, previewUrlFor, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { resolveMediaUrl } from "@/services/file-storage";
import type { AssetType } from "@/services/api/lihuo-server";

export type AssetKind = "text" | "image" | "video";
export type TextAsset = AssetBase<"text"> & { data: { content: string } };
export type ImageAsset = AssetBase<"image"> & { data: { dataUrl: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type VideoAsset = AssetBase<"video"> & { data: { url: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type Asset = TextAsset | ImageAsset | VideoAsset;

type AssetBase<T extends AssetKind> = {
    id: string;
    kind: T;
    title: string;
    coverUrl: string;
    tags: string[];
    source?: string;
    note?: string;
    createdAt: string;
    updatedAt: string;
    metadata?: Record<string, unknown>;
};

type AssetStore = {
    hydrated: boolean;
    assets: Asset[];
    addAsset: (asset: Omit<Asset, "id" | "createdAt" | "updatedAt">) => string;
    updateAsset: (id: string, patch: Partial<Omit<Asset, "id" | "createdAt">>) => void;
    removeAsset: (id: string) => void;
    replaceAssets: (assets: Asset[]) => void;
    cleanupImages: (extra?: unknown) => void;
};

// 卡片用缩略图渲染，自定义封面（远程地址或单独上传的封面）保持原样。
export function assetCoverUrl(asset: Asset) {
    const own = asset.kind === "image" ? asset.data.dataUrl : "";
    const cover = asset.coverUrl || own;
    return asset.kind === "image" && cover === own ? previewUrlFor(asset.data.storageKey) || cover : cover;
}

const ASSET_STORE_KEY = storageKey("asset_store");

const assetStorage: PersistStorage<AssetStore> = {
    getItem: async (name) => {
        const value = await localForageStorage.getItem(name);
        if (!value) return null;
        const parsed = JSON.parse(value) as StorageValue<AssetStore>;
        parsed.state.assets = await Promise.all(
            parsed.state.assets.map(async (asset) => {
                if (asset.kind === "video" && asset.data.storageKey) return { ...asset, data: { ...asset.data, url: await resolveMediaUrl(asset.data.storageKey, asset.data.url) } };
                if (asset.kind !== "image") return asset;
                if (asset.data.storageKey) {
                    void ensureImagePreview(asset.data.storageKey);
                    return {
                        ...asset,
                        coverUrl: asset.coverUrl.startsWith("blob:") ? await resolveImageUrl(asset.data.storageKey, asset.coverUrl) : asset.coverUrl,
                        data: { ...asset.data, dataUrl: await resolveImageUrl(asset.data.storageKey, asset.data.dataUrl) },
                    };
                }
                if (!asset.data.dataUrl.startsWith("data:image/")) return asset;
                const image = await uploadImage(asset.data.dataUrl);
                return { ...asset, coverUrl: asset.coverUrl.startsWith("data:image/") ? image.url : asset.coverUrl, data: { ...asset.data, dataUrl: image.url, storageKey: image.storageKey, bytes: image.bytes, mimeType: image.mimeType } };
            }),
        );
        return parsed;
    },
    setItem: (name, value) => localForageStorage.setItem(name, JSON.stringify(value)),
    removeItem: (name) => localForageStorage.removeItem(name),
};

export const useAssetStore = create<AssetStore>()(
    persist(
        (set, get) => ({
            hydrated: false,
            assets: [],
            addAsset: (asset) => {
                const now = new Date().toISOString();
                const id = nanoid();
                set((state) => ({ assets: [{ ...asset, id, createdAt: now, updatedAt: now } as Asset, ...state.assets] }));
                return id;
            },
            updateAsset: (id, patch) =>
                set((state) => ({
                    assets: state.assets.map((asset) => (asset.id === id ? ({ ...asset, ...patch, updatedAt: new Date().toISOString() } as Asset) : asset)),
                })),
            removeAsset: (id) =>
                set((state) => {
                    const assets = state.assets.filter((asset) => asset.id !== id);
                    get().cleanupImages({ assets });
                    return { assets };
                }),
            replaceAssets: (assets) => set({ assets }),
            cleanupImages: (extra) => {
                // 局部快照无法证明共享媒体不被其他项目、历史或进行中任务引用。
                void extra;
            },
        }),
        {
            name: ASSET_STORE_KEY,
            storage: assetStorage,
            partialize: (state) => ({ assets: state.assets }) as StorageValue<AssetStore>["state"],
            onRehydrateStorage: () => () => {
                useAssetStore.setState({ hydrated: true });
            },
        },
    ),
);

/* ------------------------ 本地 → 云端迁移（只读，不改动本地存储与导入导出） ------------------------ */

export type LocalMigrationSource = { localId: string; assetType: AssetType; content: Record<string, unknown> };

const LEGACY_TYPE_KEYWORDS: Array<[AssetType, string[]]> = [
    ["character", ["角色", "人物", "character"]],
    ["scene", ["场景", "scene"]],
    ["prop", ["道具", "prop"]],
    ["costume", ["服装", "造型", "costume"]],
    ["prompt", ["提示词", "prompt"]],
    ["storyboard", ["分镜", "storyboard"]],
];

function inferLegacyAssetType(asset: Asset): AssetType {
    if (asset.kind === "image" || asset.kind === "video") return asset.kind;
    const text = [asset.title, asset.source || "", ...(asset.tags || [])].join(" ").toLowerCase();
    return LEGACY_TYPE_KEYWORDS.find(([, words]) => words.some((word) => text.includes(word)))?.[0] || "other";
}

/** 把本地记录映射成后端 `/api/asset-center/migrate` 需要的载荷；同一记录多次调用结果一致，供后端做内容 hash 比对。 */
export function legacyAssetContent(asset: Asset): Record<string, unknown> {
    const base = { title: asset.title, tags: asset.tags || [], note: asset.note, source: asset.source };
    if (asset.kind === "text") return { ...base, metadata: { ...asset.metadata, kind: "text", content: asset.data.content } };
    // dataUrl / blob: 地址每次启动都会变，不进 hash，只保留稳定的 storageKey 与尺寸信息
    const rawUrl = asset.kind === "image" ? asset.data.dataUrl : asset.data.url;
    const remoteUrl = rawUrl.startsWith("http") ? rawUrl : undefined;
    return {
        ...base,
        coverMediaKey: asset.data.storageKey || remoteUrl,
        metadata: { ...asset.metadata, kind: asset.kind, storageKey: asset.data.storageKey, remoteUrl, width: asset.data.width, height: asset.data.height, bytes: asset.data.bytes, mimeType: asset.data.mimeType },
    };
}

/** 读取全部本地资产并映射为迁移载荷；只读，不写入、不删除本地记录。assetType 由 kind / 标题 / 标签推断，推断不出用 other。 */
export function collectLocalMigrationItems(): LocalMigrationSource[] {
    return useAssetStore.getState().assets.map((asset) => ({ localId: asset.id, assetType: inferLegacyAssetType(asset), content: legacyAssetContent(asset) }));
}
