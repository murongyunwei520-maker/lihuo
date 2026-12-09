import { useCallback, useEffect, useState } from "react";
import dayjs from "dayjs";

import { resolveCloudUrl } from "@/services/cloud-media";
import { ServerApiError, assetCenterApi, request, type AssetCenterItem, type AssetMigrationItem, type AssetType } from "@/services/api/lihuo-server";
import { resolveStudioMediaUrl } from "@/pages/drama/use-media-urls";

/** 云端资产中心：资产管理页与画布资产选择弹窗共用的列表 / 详情 / 错误文案。 */

export const ASSET_TYPE_LABELS: Record<AssetType, string> = {
    character: "角色",
    scene: "场景",
    prop: "道具",
    costume: "服装",
    image: "图片",
    video: "视频",
    audio: "音频",
    prompt: "提示词",
    storyboard: "分镜",
    text: "文本",
    other: "其他",
};

export const ASSET_TYPES = Object.keys(ASSET_TYPE_LABELS) as AssetType[];

const MIGRATION_LABELS: Record<AssetMigrationItem["action"], string> = { created: "新建", skipped: "跳过", conflict: "冲突", failed: "失败" };

export function migrationActionLabel(action: AssetMigrationItem["action"]) {
    return MIGRATION_LABELS[action];
}

/** 文本类资产：正文存放在 metadata.content（本地迁移与手动新建共用这个位置） */
export function isTextLikeAsset(type: AssetType) {
    return type !== "image" && type !== "video" && type !== "audio";
}

export function assetCenterText(item: Pick<AssetCenterItem, "metadata">) {
    const content = item.metadata?.content;
    return typeof content === "string" ? content : "";
}

/** 后端时间戳是秒 */
export function formatAssetCenterTime(seconds: number) {
    return dayjs(seconds * 1000).format("YYYY-MM-DD HH:mm");
}

type InsertPayload =
    | { kind: "text"; content: string; title: string }
    | { kind: "image"; dataUrl: string; title: string }
    | { kind: "video"; url: string; title: string };

/** 云端资产 → 画布/工作台可插入的载荷；音频等暂不支持插入的类型返回 null。 */
export function assetCenterInsertPayload(item: AssetCenterItem, coverUrl: string): InsertPayload | null {
    if (isTextLikeAsset(item.assetType)) return { kind: "text", content: assetCenterText(item), title: item.title };
    if (!coverUrl) return null;
    return item.assetType === "image" ? { kind: "image", dataUrl: coverUrl, title: item.title } : item.assetType === "video" ? { kind: "video", url: coverUrl, title: item.title } : null;
}

export type AssetCenterFailure = { kind: "login" | "network" | "error"; message: string };

/** 未登录 / 后端不可达 / 其他后端错误，各自给出明确中文提示 */
export function describeAssetCenterError(e: unknown): AssetCenterFailure {
    if (e instanceof ServerApiError) {
        if (e.status === 401) return { kind: "login", message: "请先登录平台账号，再使用云端资产" };
        if (e.status === 0) return { kind: "network", message: e.message };
    }
    return { kind: "error", message: e instanceof Error ? e.message : String(e) };
}

export function useAssetCenterList(params: { assetType?: AssetType; keyword?: string; page: number; limit: number; enabled?: boolean }) {
    const { assetType, keyword, page, limit, enabled = true } = params;
    const [items, setItems] = useState<AssetCenterItem[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(false);
    const [failure, setFailure] = useState<AssetCenterFailure | null>(null);
    const [revision, setRevision] = useState(0);

    useEffect(() => {
        if (!enabled) return;
        let alive = true;
        setLoading(true);
        assetCenterApi
            .list({ assetType, keyword: keyword || undefined, page, limit })
            .then((res) => {
                if (!alive) return;
                setItems(res.items);
                setTotal(res.total);
                setFailure(null);
            })
            .catch((e) => {
                if (!alive) return;
                setItems([]);
                setTotal(0);
                setFailure(describeAssetCenterError(e));
            })
            .finally(() => {
                if (alive) setLoading(false);
            });
        return () => {
            alive = false;
        };
    }, [assetType, keyword, page, limit, enabled, revision]);

    const refresh = useCallback(() => setRevision((value) => value + 1), []);
    return { items, total, loading, failure, refresh };
}

export type AssetCenterVersion = Awaited<ReturnType<typeof assetCenterApi.versions>>["items"][number];
export type AssetCenterRef = Awaited<ReturnType<typeof assetCenterApi.refs>>["items"][number];

/** 详情抽屉：版本列表与引用列表并行加载 */
export function useAssetCenterDetail(assetId: string | null) {
    const [versions, setVersions] = useState<AssetCenterVersion[]>([]);
    const [refs, setRefs] = useState<AssetCenterRef[]>([]);
    const [loading, setLoading] = useState(false);
    const [failure, setFailure] = useState<AssetCenterFailure | null>(null);
    const [revision, setRevision] = useState(0);

    useEffect(() => {
        if (!assetId) return;
        let alive = true;
        setLoading(true);
        Promise.all([assetCenterApi.versions(assetId), assetCenterApi.refs(assetId)])
            .then(([v, r]) => {
                if (!alive) return;
                setVersions(v.items);
                setRefs(r.items);
                setFailure(null);
            })
            .catch((e) => {
                if (alive) setFailure(describeAssetCenterError(e));
            })
            .finally(() => {
                if (alive) setLoading(false);
            });
        return () => {
            alive = false;
        };
    }, [assetId, revision]);

    const reload = useCallback(() => setRevision((value) => value + 1), []);
    return { versions, refs, loading, failure, reload };
}

/** 删除沿用旧的素材删除接口（assetCenterApi 没有删除方法） */
export function deleteAssetCenterItem(assetId: string) {
    return request<{ deleted: string }>(`/api/assets/${encodeURIComponent(assetId)}`, { method: "DELETE" });
}

/** coverMediaKey → 可显示地址：本地 key 先查 IndexedDB，云端 key 先取签名地址，任一端解析不到再试另一端。 */
export function useAssetCenterCover(key: string | null) {
    const [url, setUrl] = useState("");
    useEffect(() => {
        if (!key) {
            setUrl("");
            return;
        }
        let alive = true;
        const localFirst = key.includes(":");
        const resolve = localFirst ? () => resolveStudioMediaUrl(key).then((u) => u || resolveCloudUrl(key)) : () => resolveCloudUrl(key).then((u) => u || resolveStudioMediaUrl(key));
        void resolve().then((resolved) => {
            if (alive) setUrl(resolved || "");
        });
        return () => {
            alive = false;
        };
    }, [key]);
    return url;
}
