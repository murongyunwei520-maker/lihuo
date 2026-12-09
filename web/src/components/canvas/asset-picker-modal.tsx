import { imagePreviewUrl } from "@/lib/image-preview-url";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Alert, Button, Empty, Input, Modal, Pagination, Segmented, Select, Spin, Tag } from "antd";
import { RefreshCw, Search } from "lucide-react";
import { useTranslation } from "react-i18next";

import { cn } from "@/lib/utils";
import { ASSET_TYPE_LABELS, ASSET_TYPES, assetCenterInsertPayload, useAssetCenterCover, useAssetCenterList } from "@/hooks/use-asset-center";
import { getImagePreviewRevision, subscribeImagePreviews } from "@/services/image-storage";
import type { AssetCenterItem, AssetType } from "@/services/api/lihuo-server";
import { assetCoverUrl, useAssetStore, type Asset } from "@/stores/use-asset-store";

export type InsertAssetPayload = { kind: "text"; content: string; title: string } | { kind: "image"; dataUrl: string; title: string; storageKey?: string } | { kind: "video"; url: string; title: string; storageKey?: string; width?: number; height?: number };

type Props = {
    open: boolean;
    defaultTab?: string;
    onInsert: (payload: InsertAssetPayload) => void;
    onClose: () => void;
};

type PickerTab = "local" | "cloud";

export function AssetPickerModal({ open, onInsert, onClose }: Props) {
    const { t } = useTranslation();
    const [tab, setTab] = useState<PickerTab>("local");
    // 每次打开都回到本地素材，避免下次打开停在需要登录的云端页
    useEffect(() => {
        if (open) setTab("local");
    }, [open]);
    return (
        <Modal title={t("canvas.assetPicker.title")} open={open} onCancel={onClose} footer={null} width={860} destroyOnHidden styles={{ body: { padding: "0 24px 24px", minHeight: 480 } }}>
            <Segmented
                className="mb-4"
                value={tab}
                onChange={(value) => setTab(value as PickerTab)}
                options={[
                    { label: "本地素材", value: "local" },
                    { label: "云端资产", value: "cloud" },
                ]}
            />
            {tab === "local" ? <MyAssetsTab onInsert={onInsert} /> : <CloudAssetsTab enabled={open} onInsert={onInsert} />}
        </Modal>
    );
}

const PAGE_SIZE = 8;

const kindOptions = ["all", "text", "image", "video"];

function PickerCard({ title, label, cover, disabled, onClick }: { title: string; label: string; cover: string; disabled?: boolean; onClick: () => void }) {
    const { t } = useTranslation();
    return (
        <button
            type="button"
            disabled={disabled}
            className="group relative cursor-pointer overflow-hidden rounded-lg border border-stone-200 bg-white text-left transition hover:border-stone-400 hover:shadow-md disabled:cursor-not-allowed disabled:opacity-50 dark:border-stone-700 dark:bg-stone-900 dark:hover:border-stone-500"
            onClick={onClick}
        >
            {cover ? (
                <img src={imagePreviewUrl(cover)} alt={title} className="aspect-[4/3] w-full object-cover" />
            ) : (
                <div className="flex aspect-[4/3] items-center justify-center bg-stone-100 p-3 text-center text-xs leading-5 text-stone-500 dark:bg-stone-800 dark:text-stone-400">{title}</div>
            )}
            <div className="p-2.5">
                <div className="flex items-center justify-between gap-2">
                    <span className="line-clamp-1 text-xs font-medium text-stone-800 dark:text-stone-200">{title}</span>
                    <Tag className="m-0 shrink-0 text-[10px]">{label}</Tag>
                </div>
            </div>
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-stone-950/0 text-sm font-medium text-white opacity-0 transition group-hover:bg-stone-950/55 group-hover:opacity-100">{disabled ? "暂不支持插入" : t("canvas.assetPicker.insert")}</div>
        </button>
    );
}

function MyAssetsTab({ onInsert }: { onInsert: (payload: InsertAssetPayload) => void }) {
    const { t } = useTranslation();
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const assets = useAssetStore((state) => state.assets);
    const [keyword, setKeyword] = useState("");
    const [kindFilter, setKindFilter] = useState("all");
    const [page, setPage] = useState(1);

    const filtered = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return assets
            .filter((a) => a.kind === "text" || a.kind === "image" || a.kind === "video")
            .filter((a) => kindFilter === "all" || a.kind === kindFilter)
            .filter((a) => !query || [a.title, ...(a.tags || [])].join(" ").toLowerCase().includes(query));
    }, [assets, keyword, kindFilter]);

    const visible = useMemo(() => filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), [filtered, page]);

    useEffect(() => {
        const maxPage = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
        setPage((v) => Math.min(v, maxPage));
    }, [filtered.length]);

    const handleInsert = (asset: Asset) => {
        if (asset.kind === "text") {
            onInsert({ kind: "text", content: asset.data.content, title: asset.title });
        } else {
            onInsert(asset.kind === "video" ? { kind: "video", url: asset.data.url, storageKey: asset.data.storageKey, title: asset.title, width: asset.data.width, height: asset.data.height } : { kind: "image", dataUrl: asset.data.dataUrl, storageKey: asset.data.storageKey, title: asset.title });
        }
    };

    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
                <Input
                    className="w-56"
                    size="small"
                    prefix={<Search className="size-3.5 text-stone-400" />}
                    placeholder={t("canvas.assetPicker.search")}
                    value={keyword}
                    allowClear
                    onChange={(e) => {
                        setPage(1);
                        setKeyword(e.target.value);
                    }}
                />
                <div className="flex gap-1.5">
                    {kindOptions.map((option) => (
                        <Tag.CheckableTag
                            key={option}
                            checked={kindFilter === option}
                            className={cn("prompt-filter-tag", kindFilter === option && "is-active")}
                            onChange={() => {
                                setPage(1);
                                setKindFilter(option);
                            }}
                        >
                            {option === "all" ? t("common.all") : t(`assets.kinds.${option}`)}
                        </Tag.CheckableTag>
                    ))}
                </div>
            </div>

            {visible.length ? (
                <div className="grid grid-cols-4 gap-3">
                    {visible.map((asset) => (
                        <PickerCard key={asset.id} title={asset.title} label={t(`assets.kinds.${asset.kind}`)} cover={assetCoverUrl(asset)} onClick={() => handleInsert(asset)} />
                    ))}
                </div>
            ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("canvas.assetPicker.empty")} className="py-12" />
            )}

            {filtered.length > PAGE_SIZE && (
                <div className="flex justify-center">
                    <Pagination size="small" current={page} pageSize={PAGE_SIZE} total={filtered.length} onChange={setPage} showSizeChanger={false} />
                </div>
            )}
        </div>
    );
}

/** 云端资产：列表走后端资产中心，选中后按 assetType 转成现有的 InsertAssetPayload，调用方无需感知来源。 */
function CloudAssetsTab({ enabled, onInsert }: { enabled: boolean; onInsert: (payload: InsertAssetPayload) => void }) {
    const [keyword, setKeyword] = useState("");
    const [assetType, setAssetType] = useState<AssetType | undefined>();
    const [page, setPage] = useState(1);
    const { items, total, loading, failure, refresh } = useAssetCenterList({ assetType, keyword, page, limit: PAGE_SIZE, enabled });

    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
                <Input
                    className="w-56"
                    size="small"
                    prefix={<Search className="size-3.5" />}
                    placeholder="搜索云端资产"
                    allowClear
                    onChange={(event) => {
                        setPage(1);
                        setKeyword(event.target.value.trim());
                    }}
                />
                <Select
                    className="w-36"
                    size="small"
                    value={assetType ?? "all"}
                    options={[{ value: "all", label: "全部" }, ...ASSET_TYPES.map((type) => ({ value: type, label: ASSET_TYPE_LABELS[type] }))]}
                    onChange={(value) => {
                        setPage(1);
                        setAssetType(value === "all" ? undefined : (value as AssetType));
                    }}
                />
                <Button size="small" type="text" className="hover:bg-black/5 dark:hover:bg-white/10" icon={<RefreshCw className="size-3.5" />} onClick={refresh}>
                    刷新
                </Button>
            </div>

            {failure ? <Alert type={failure.kind === "error" ? "error" : "warning"} showIcon message={failure.message} action={<Button size="small" onClick={refresh}>重试</Button>} /> : null}

            <Spin spinning={loading}>
                {items.length ? (
                    <div className="grid grid-cols-4 gap-3">
                        {items.map((item) => (
                            <CloudPickerCard key={item.assetId} item={item} onInsert={onInsert} />
                        ))}
                    </div>
                ) : (
                    !loading && !failure ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无云端资产，可在「资产管理」页新建或迁移" className="py-12" /> : null
                )}
            </Spin>

            {total > PAGE_SIZE ? (
                <div className="flex justify-center">
                    <Pagination size="small" current={page} pageSize={PAGE_SIZE} total={total} onChange={setPage} showSizeChanger={false} />
                </div>
            ) : null}
        </div>
    );
}

function CloudPickerCard({ item, onInsert }: { item: AssetCenterItem; onInsert: (payload: InsertAssetPayload) => void }) {
    const cover = useAssetCenterCover(item.coverMediaKey);
    const payload = assetCenterInsertPayload(item, cover);
    return <PickerCard title={item.title} label={ASSET_TYPE_LABELS[item.assetType]} cover={cover} disabled={!payload} onClick={() => payload && onInsert(payload)} />;
}
