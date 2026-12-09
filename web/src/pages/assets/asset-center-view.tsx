import { imagePreviewUrl } from "@/lib/image-preview-url";
import { CloudUpload, PencilLine, RefreshCw, Search, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Alert, App, Button, Card, Form, Input, Modal, Pagination, Select, Space, Spin, Tag, Typography, theme } from "antd";

import { ASSET_TYPE_LABELS, ASSET_TYPES, assetCenterText, deleteAssetCenterItem, describeAssetCenterError, isTextLikeAsset, useAssetCenterCover, useAssetCenterList, type AssetCenterFailure } from "@/hooks/use-asset-center";
import { assetCenterApi, type AssetCenterItem, type AssetType } from "@/services/api/lihuo-server";
import { cn } from "@/lib/utils";

import { AssetCenterDrawer } from "./asset-center-drawer";
import { AssetCenterMigrateModal } from "./asset-center-migrate-modal";

type FormValues = { assetType: AssetType; title: string; tags: string[]; note?: string; coverMediaKey?: string; content?: string };

const PAGE_SIZE_OPTIONS = [12, 24, 48, 96];

/** 资产管理页的「云端资产」视图：列表来自后端，与本地素材视图互不覆盖。 */
export function AssetCenterView() {
    const { message, modal } = App.useApp();
    const [form] = Form.useForm<FormValues>();
    const [assetType, setAssetType] = useState<AssetType | undefined>();
    const [keyword, setKeyword] = useState("");
    const [keywordDraft, setKeywordDraft] = useState("");
    const [page, setPage] = useState(1);
    const [limit, setLimit] = useState(PAGE_SIZE_OPTIONS[0]);
    const { items, total, loading, failure, refresh } = useAssetCenterList({ assetType, keyword, page, limit });
    const [editing, setEditing] = useState<AssetCenterItem | null>(null);
    const [formOpen, setFormOpen] = useState(false);
    const [formType, setFormType] = useState<AssetType>("text");
    const [detail, setDetail] = useState<AssetCenterItem | null>(null);
    const [migrateOpen, setMigrateOpen] = useState(false);
    const [saving, setSaving] = useState(false);

    // 删除后当前页可能已越界，退回最后一页
    useEffect(() => {
        if (loading || page <= 1) return;
        const maxPage = Math.max(1, Math.ceil(total / limit));
        if (page > maxPage) setPage(maxPage);
    }, [total, page, limit, loading]);

    const applyKeyword = (value: string) => {
        setPage(1);
        setKeyword(value.trim());
    };

    const openCreate = () => {
        setEditing(null);
        setFormType("text");
        form.setFieldsValue({ assetType: "text", title: "", tags: [], note: "", coverMediaKey: "", content: "" });
        setFormOpen(true);
    };

    const openEdit = (item: AssetCenterItem) => {
        setEditing(item);
        setFormType(item.assetType);
        form.setFieldsValue({ assetType: item.assetType, title: item.title, tags: item.tags || [], note: item.note || "", coverMediaKey: item.coverMediaKey || "", content: assetCenterText(item) });
        setFormOpen(true);
    };

    const save = async () => {
        const values = await form.validateFields().catch(() => null);
        if (!values) return;
        const patch = { title: values.title.trim(), tags: values.tags || [], note: values.note?.trim() || null, coverMediaKey: values.coverMediaKey?.trim() || null };
        const metadata = isTextLikeAsset(values.assetType) ? { ...(editing?.metadata || {}), content: values.content || "" } : editing?.metadata || {};
        setSaving(true);
        try {
            if (editing) await assetCenterApi.update(editing.assetId, { ...patch, metadata });
            else await assetCenterApi.create({ ...patch, metadata, assetType: values.assetType });
            message.success(editing ? "已保存修改" : "已新建云端资产");
            setFormOpen(false);
            refresh();
        } catch (e) {
            message.error(describeAssetCenterError(e).message);
        } finally {
            setSaving(false);
        }
    };

    const confirmDelete = (item: AssetCenterItem) =>
        modal.confirm({
            title: "删除云端资产",
            content: `确定删除「${item.title}」？删除后无法恢复。`,
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    await deleteAssetCenterItem(item.assetId);
                    message.success("已删除");
                    if (detail?.assetId === item.assetId) setDetail(null);
                    refresh();
                } catch (e) {
                    message.error(describeAssetCenterError(e).message);
                }
            },
        });

    return (
        <div className="mx-auto w-full max-w-6xl">
            <div className="flex flex-col gap-3">
                <div className="flex flex-wrap gap-2">
                    {[undefined, ...ASSET_TYPES].map((option) => {
                        const active = assetType === option;
                        return (
                            <Tag.CheckableTag
                                key={option || "all"}
                                checked={active}
                                className={cn("prompt-filter-tag", active && "is-active")}
                                onChange={() => {
                                    setPage(1);
                                    setAssetType(option);
                                }}
                            >
                                {option ? ASSET_TYPE_LABELS[option] : "全部"}
                            </Tag.CheckableTag>
                        );
                    })}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <Input.Search
                        className="w-full sm:w-80"
                        allowClear
                        prefix={<Search className="size-4" />}
                        placeholder="搜索标题或备注"
                        value={keywordDraft}
                        onChange={(event) => {
                            setKeywordDraft(event.target.value);
                            if (!event.target.value) applyKeyword("");
                        }}
                        onSearch={applyKeyword}
                    />
                    <Space>
                        <Button icon={<CloudUpload className="size-4" />} onClick={() => setMigrateOpen(true)}>
                            迁移本地素材
                        </Button>
                        <Button type="primary" onClick={openCreate}>
                            新建资产
                        </Button>
                    </Space>
                </div>
            </div>

            {failure ? <AssetCenterFailureAlert failure={failure} onRetry={refresh} /> : null}

            <Spin spinning={loading}>
                <div className="mt-6 grid gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                    {items.map((item) => (
                        <CloudAssetCard key={item.assetId} item={item} onOpen={() => setDetail(item)} onEdit={() => openEdit(item)} onDelete={() => confirmDelete(item)} />
                    ))}
                </div>
                {!loading && !failure && !items.length ? <Typography.Paragraph style={{ textAlign: "center" }}>当前筛选条件下没有云端资产，可以新建，或从本地素材迁移。</Typography.Paragraph> : null}
            </Spin>

            {total > limit ? (
                <div className="mt-6 flex justify-center">
                    <Pagination
                        current={page}
                        pageSize={limit}
                        total={total}
                        showSizeChanger
                        pageSizeOptions={PAGE_SIZE_OPTIONS}
                        onChange={(nextPage, nextLimit) => {
                            setPage(nextLimit !== limit ? 1 : nextPage);
                            setLimit(nextLimit);
                        }}
                    />
                </div>
            ) : null}

            <Modal title={editing ? "编辑云端资产" : "新建云端资产"} open={formOpen} width={720} onCancel={() => setFormOpen(false)} onOk={() => void save()} okText="保存" cancelText="取消" confirmLoading={saving} destroyOnHidden>
                <Form form={form} layout="vertical" requiredMark={false} className="pt-1">
                    <div className="grid gap-4 sm:grid-cols-2">
                        <Form.Item name="assetType" label="资产类型" rules={[{ required: true }]}>
                            <Select disabled={Boolean(editing)} options={ASSET_TYPES.map((type) => ({ value: type, label: ASSET_TYPE_LABELS[type] }))} onChange={(value: AssetType) => setFormType(value)} />
                        </Form.Item>
                        <Form.Item name="title" label="标题" rules={[{ required: true, message: "请输入标题" }]}>
                            <Input maxLength={120} placeholder="例如：林晚" />
                        </Form.Item>
                    </div>
                    <Form.Item name="coverMediaKey" label="封面媒体标识">
                        <Input maxLength={120} placeholder="可选，填写媒体标识" />
                    </Form.Item>
                    <Form.Item name="tags" label="标签">
                        <Select mode="tags" tokenSeparators={[",", "，"]} placeholder="输入后回车添加" />
                    </Form.Item>
                    <Form.Item name="note" label="备注">
                        <Input.TextArea rows={3} maxLength={2000} placeholder="可选" />
                    </Form.Item>
                    {isTextLikeAsset(formType) ? (
                        <Form.Item name="content" label="内容">
                            <Input.TextArea rows={6} placeholder="资产正文或描述" />
                        </Form.Item>
                    ) : null}
                </Form>
            </Modal>

            <AssetCenterDrawer asset={detail} onClose={() => setDetail(null)} onRestored={setDetail} />

            <AssetCenterMigrateModal open={migrateOpen} onClose={() => setMigrateOpen(false)} onMigrated={refresh} />
        </div>
    );
}

function AssetCenterFailureAlert({ failure, onRetry }: { failure: AssetCenterFailure; onRetry: () => void }) {
    return (
        <Alert
            className="mt-4"
            type={failure.kind === "error" ? "error" : "warning"}
            showIcon
            message={failure.message}
            action={
                <Button size="small" icon={<RefreshCw className="size-3.5" />} onClick={onRetry}>
                    重试
                </Button>
            }
        />
    );
}

function CloudAssetCard({ item, onOpen, onEdit, onDelete }: { item: AssetCenterItem; onOpen: () => void; onEdit: () => void; onDelete: () => void }) {
    const { token } = theme.useToken();
    const cover = useAssetCenterCover(item.coverMediaKey);
    const text = assetCenterText(item);
    return (
        <Card hoverable styles={{ body: { padding: 0 } }}>
            <button type="button" className="block w-full cursor-pointer text-left" onClick={onOpen}>
                {cover ? (
                    <img src={imagePreviewUrl(cover)} alt={item.title} className="aspect-[4/3] w-full rounded-t-lg object-cover" />
                ) : (
                    <div className="line-clamp-5 flex aspect-[4/3] items-center justify-center p-5 text-center text-sm leading-6" style={{ background: token.colorFillQuaternary, color: token.colorTextSecondary }}>
                        {text || "暂无封面"}
                    </div>
                )}
                <div className="p-4">
                    <div className="flex items-start justify-between gap-3">
                        <h2 className="line-clamp-1 text-sm font-semibold" style={{ color: token.colorText }}>
                            {item.title}
                        </h2>
                        <Tag className="m-0 shrink-0 text-[11px]">{ASSET_TYPE_LABELS[item.assetType]}</Tag>
                    </div>
                    {item.note ? (
                        <Typography.Paragraph type="secondary" ellipsis={{ rows: 2 }} className="!mb-0 !mt-2 !text-xs !leading-5">
                            {item.note}
                        </Typography.Paragraph>
                    ) : null}
                    <div className="mt-3 flex flex-wrap gap-1.5">
                        {item.legacyLocalId ? (
                            <Tag color="processing" className="m-0 text-[11px]">
                                来自本地迁移
                            </Tag>
                        ) : null}
                        {(item.tags || []).slice(0, 3).map((tag) => (
                            <Tag key={tag} className="m-0 text-[11px]">
                                {tag}
                            </Tag>
                        ))}
                    </div>
                </div>
            </button>
            <div className="flex items-center gap-2 px-4 pb-4">
                <Button size="small" onClick={onOpen}>
                    查看
                </Button>
                <Button size="small" icon={<PencilLine className="size-3.5" />} onClick={onEdit}>
                    编辑
                </Button>
                <Button size="small" danger icon={<Trash2 className="size-3.5" />} onClick={onDelete}>
                    删除
                </Button>
            </div>
        </Card>
    );
}
