import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { App, Button, Empty, Input, Modal, Pagination, Select, Tag } from "antd";
import { Link, useNavigate } from "react-router-dom";

import { exportDiscoveryWorkflow } from "@/lib/canvas/discovery-import";
import { cn } from "@/lib/utils";
import { discoveryApi } from "@/services/api/lihuo-server";
import { useAuthStore } from "@/stores/use-auth-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";

import { DiscoveryCaseCard, toggleFavorite, useCategories, type CaseItem } from "./shared";

/** 后端 pageOf 默认每页 20 条，前端分页器与之一致 */
const PAGE_SIZE = 20;

type PublishValues = { title: string; category: string; prompt: string; model: string; projectId: string };

export default function DiscoveryPage() {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const navigate = useNavigate();
    const authStatus = useAuthStore((state) => state.status);
    const projects = useCanvasStore((state) => state.projects);
    const [category, setCategory] = useState("");
    const [keywordInput, setKeywordInput] = useState("");
    const [keyword, setKeyword] = useState("");
    const [page, setPage] = useState(1);
    const [items, setItems] = useState<CaseItem[]>([]);
    const [refresh, setRefresh] = useState(0);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [publishOpen, setPublishOpen] = useState(false);
    const [publishing, setPublishing] = useState(false);
    const [publishValues, setPublishValues] = useState<PublishValues>({ title: "", category: "", prompt: "", model: "", projectId: "" });

    useEffect(() => {
        const reload = () => setRefresh((value) => value + 1);
        window.addEventListener("focus", reload);
        return () => window.removeEventListener("focus", reload);
    }, []);

    useEffect(() => {
        let active = true;
        setLoading(true);
        setError(null);
        void discoveryApi.list({ page, category: category || undefined, keyword: keyword || undefined }).then((res) => {
            if (!active) return;
            setItems(res.items);
            setTotal(res.total);
        }).catch((e) => {
            if (active) setError((e as Error).message || "加载失败");
        }).finally(() => {
            if (active) setLoading(false);
        });
        return () => { active = false; };
    }, [page, category, keyword, authStatus, refresh]);

    const categories = useCategories();

    const onFavorite = async (item: CaseItem) => {
        const next = !item.favorited;
        if (!(await toggleFavorite(item.id, next, message, () => navigate("/login")))) return;
        setItems((prev) => prev.map((row) => (row.id === item.id ? { ...row, favorited: next, favoriteCount: Math.max(0, (row.favoriteCount ?? 0) + (next ? 1 : -1)) } : row)));
    };

    const openPublish = () => {
        if (authStatus !== "authenticated") return navigate(`/login?next=${encodeURIComponent("/discovery")}`);
        setPublishValues({ title: "", category: "", prompt: "", model: "", projectId: projects[0]?.id ?? "" });
        setPublishOpen(true);
    };

    const submitPublish = async () => {
        const title = publishValues.title.trim();
        if (!title) return message.warning("请填写案例标题");
        const project = projects.find((item) => item.id === publishValues.projectId);
        if (!project) return message.warning("请选择要发布的画布");
        setPublishing(true);
        try {
            await discoveryApi.publish({
                title,
                category: publishValues.category.trim() || undefined,
                prompt: publishValues.prompt.trim() || undefined,
                model: publishValues.model.trim() || undefined,
                workflow: exportDiscoveryWorkflow(project),
            });
            message.success("已提交，审核通过后会在广场展示");
            setPublishOpen(false);
        } catch (e) {
            message.error((e as Error).message || "发布失败");
        } finally {
            setPublishing(false);
        }
    };

    const patchPublish = (patch: Partial<PublishValues>) => setPublishValues((prev) => ({ ...prev, ...patch }));

    return (
        <main className="mx-auto flex h-full w-full max-w-6xl flex-col gap-6 overflow-y-auto px-6 py-8">
            <header className="flex flex-wrap items-end justify-between gap-4">
                <div>
                    <h1 className="text-3xl font-medium text-stone-950 dark:text-stone-100">{t("navigation.discovery")}</h1>
                    <p className="mt-2 text-sm text-stone-600 dark:text-stone-400">看看别人怎么创作，一键复用到自己的画布</p>
                </div>
                <Button type="primary" icon={<Plus className="size-4" />} onClick={openPublish}>
                    发布为案例
                </Button>
            </header>

            <div className="flex flex-wrap items-center gap-3">
                <Input.Search
                    className="w-full max-w-sm"
                    allowClear
                    placeholder="搜索标题或提示词"
                    value={keywordInput}
                    onChange={(event) => setKeywordInput(event.target.value)}
                    onSearch={(value) => {
                        setPage(1);
                        setKeyword(value.trim());
                    }}
                />
                <div className="flex flex-wrap gap-1.5">
                    <Tag.CheckableTag checked={!category} className={cn("prompt-filter-tag", !category && "is-active")} onChange={() => { setPage(1); setCategory(""); }}>
                        全部
                    </Tag.CheckableTag>
                    {categories.map((item) => (
                        <Tag.CheckableTag key={item} checked={category === item} className={cn("prompt-filter-tag", category === item && "is-active")} onChange={() => { setPage(1); setCategory(item); }}>
                            {item}
                        </Tag.CheckableTag>
                    ))}
                </div>
            </div>

            {error ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={error} className="py-16">
                    <Button onClick={() => setRefresh((value) => value + 1)}>重试</Button>
                </Empty>
            ) : loading ? (
                <div className="flex h-60 items-center justify-center text-sm text-stone-500">加载中…</div>
            ) : items.length ? (
                <>
                    <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                        {items.map((item) => (
                            <DiscoveryCaseCard key={item.id} item={item} onFavorite={() => void onFavorite(item)} />
                        ))}
                    </div>
                    {total > PAGE_SIZE ? (
                        <div className="flex justify-center">
                            <Pagination current={page} pageSize={PAGE_SIZE} total={total} onChange={setPage} />
                        </div>
                    ) : null}
                </>
            ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无案例" className="py-16" />
            )}

            <Modal title="发布为案例" open={publishOpen} okText="提交审核" cancelText="取消" confirmLoading={publishing} onCancel={() => setPublishOpen(false)} onOk={() => void submitPublish()} destroyOnHidden>
                <div className="flex flex-col gap-4 pt-1">
                    <label className="flex flex-col gap-1 text-sm">
                        <span>案例标题</span>
                        <Input value={publishValues.title} maxLength={120} placeholder="给这个案例起个名字" onChange={(event) => patchPublish({ title: event.target.value })} />
                    </label>
                    <div className="grid gap-4 sm:grid-cols-2">
                        <label className="flex flex-col gap-1 text-sm">
                            <span>分类</span>
                            <Select
                                mode="tags"
                                maxCount={1}
                                className="w-full"
                                placeholder="选择或输入"
                                value={publishValues.category ? [publishValues.category] : []}
                                options={categories.map((item) => ({ label: item, value: item }))}
                                onChange={(value) => patchPublish({ category: value[0] ?? "" })}
                            />
                        </label>
                        <label className="flex flex-col gap-1 text-sm">
                            <span>模型</span>
                            <Input value={publishValues.model} maxLength={120} placeholder="可选" onChange={(event) => patchPublish({ model: event.target.value })} />
                        </label>
                    </div>
                    <label className="flex flex-col gap-1 text-sm">
                        <span>提示词</span>
                        <Input.TextArea rows={4} value={publishValues.prompt} maxLength={20000} placeholder="这个案例用到的提示词" onChange={(event) => patchPublish({ prompt: event.target.value })} />
                    </label>
                    <label className="flex flex-col gap-1 text-sm">
                        <span>关联画布</span>
                        <Select
                            className="w-full"
                            placeholder="选择要导出的画布"
                            value={publishValues.projectId || undefined}
                            options={projects.map((item) => ({ label: item.title, value: item.id }))}
                            onChange={(value) => patchPublish({ projectId: value ?? "" })}
                        />
                    </label>
                    <p className="text-xs leading-5 text-stone-500 dark:text-stone-400">
                        只会导出画布中的节点类型、位置与提示词，不会包含任何密钥或私人素材。
                        <Link to="/canvas" className="ml-1 underline-offset-4 hover:underline">
                            没有画布？先去创建
                        </Link>
                    </p>
                </div>
            </Modal>
        </main>
    );
}
