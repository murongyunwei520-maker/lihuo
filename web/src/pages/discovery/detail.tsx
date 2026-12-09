import { Copy, Download, Heart, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { App, Button, Empty, Spin, Tag } from "antd";
import { Link, useNavigate, useParams } from "react-router-dom";

import { useCopyText } from "@/hooks/use-copy-text";
import { reuseCaseToCanvas } from "@/lib/canvas/discovery-import";
import { useAuthStore } from "@/stores/use-auth-store";
import { useMediaUrls } from "@/pages/drama/use-media-urls";
import { discoveryApi } from "@/services/api/lihuo-server";

import { CaseCover, toggleFavorite, type CaseItem } from "./shared";

export default function DiscoveryDetailPage() {
    const { id = "" } = useParams();
    const navigate = useNavigate();
    const { message } = App.useApp();
    const copyText = useCopyText();
    const [item, setItem] = useState<CaseItem | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [reusing, setReusing] = useState(false);
    const videoKey = item?.videoMediaKey;
    const videoUrl = item && videoKey ? discoveryApi.mediaUrl(item.id, "video") : "";
    const [videoUnavailable, setVideoUnavailable] = useState(false);

    useEffect(() => {
        setVideoUnavailable(false);
    }, [id, videoKey]);

    useEffect(() => {
        let alive = true;
        setItem(null);
        setLoading(true);
        setError(null);
        void discoveryApi
            .detail(id)
            .then((res) => {
                if (alive) setItem(res);
            })
            .catch((e) => {
                if (alive) setError(e instanceof Error ? e.message : "加载失败");
            })
            .finally(() => {
                if (alive) setLoading(false);
            });
        return () => {
            alive = false;
        };
    }, [id]);

    const onFavorite = async () => {
        if (!item) return;
        const next = !item.favorited;
        if (!(await toggleFavorite(item.id, next, message, () => navigate("/login")))) return;
        setItem((prev) => (prev ? { ...prev, favorited: next, favoriteCount: Math.max(0, (prev.favoriteCount ?? 0) + (next ? 1 : -1)) } : prev));
    };

    const onReuse = async () => {
        if (!item) return;
        // 复用会写入用户自己的画布，必须先登录；登录后回到当前案例
        if (useAuthStore.getState().status !== "authenticated") {
            navigate(`/login?next=${encodeURIComponent(`/discovery/${item.id}`)}`);
            return;
        }
        setReusing(true);
        try {
            const { projectId, result } = await reuseCaseToCanvas(item.id, item.title);
            if (!projectId) {
                message.warning("这个案例没有可复用的节点");
                return;
            }
            if (result.skipped) message.info(`已导入 ${result.nodes.length} 个节点，跳过 ${result.skipped} 个不支持的节点`);
            navigate(`/canvas/${projectId}`);
        } catch (e) {
            message.error((e as Error).message || "复用失败");
        } finally {
            setReusing(false);
        }
    };

    const params = item?.params && Object.keys(item.params).length ? item.params : null;

    return (
        <main className="mx-auto flex h-full w-full max-w-5xl flex-col gap-6 overflow-y-auto px-6 py-8">
            <button type="button" className="self-start cursor-pointer text-sm text-stone-600 underline-offset-4 hover:underline dark:text-stone-400" onClick={() => navigate(-1)}>
                ← 返回广场
            </button>

            {loading ? (
                <div className="flex h-60 items-center justify-center">
                    <Spin />
                </div>
            ) : error || !item ? (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={error || "案例不存在"} className="py-16">
                    <Button onClick={() => navigate("/discovery")}>回到广场</Button>
                </Empty>
            ) : (
                <>
                    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
                        {/* 视频优先播放，没有视频时退回封面 */}
                        <div className="overflow-hidden rounded-2xl">
                            {videoUrl && !videoUnavailable ? (
                                <video src={videoUrl} controls playsInline preload="metadata" onError={() => setVideoUnavailable(true)} className="aspect-video w-full bg-black" />
                            ) : (
                                <CaseCover item={item} className="aspect-video" />
                            )}
                            {videoUnavailable && <p className="mt-2 text-sm">视频暂时无法播放。</p>}
                        </div>

                        <aside className="flex flex-col gap-4">
                            <h1 className="text-2xl font-medium text-stone-950 dark:text-stone-100">{item.title}</h1>
                            {item.description ? <p className="text-sm leading-6 text-stone-600 dark:text-stone-400">{item.description}</p> : null}
                            <div className="flex flex-wrap gap-1.5">
                                {item.category ? <Tag className="m-0">{item.category}</Tag> : null}
                                {item.model ? <Tag className="m-0">{item.model}</Tag> : null}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                                <Button type="primary" icon={reusing ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />} loading={reusing} onClick={() => void onReuse()}>
                                    导入画布
                                </Button>
                                <Button icon={<Heart className="size-4" fill={item.favorited ? "currentColor" : "none"} />} onClick={() => void onFavorite()} aria-pressed={Boolean(item.favorited)}>
                                    {item.favorited ? "已收藏" : "收藏"} · {item.favoriteCount ?? 0}
                                </Button>
                            </div>
                        </aside>
                    </div>

                    <section className={sectionClass}>
                        <SectionTitle>提示词</SectionTitle>
                        <pre className="whitespace-pre-wrap text-sm leading-7 text-stone-800 dark:text-stone-200">{item.prompt || "作者没有留下提示词"}</pre>
                        {item.prompt ? (
                            <div className="flex flex-wrap items-center gap-3">
                                <Button size="small" icon={<Copy className="size-3.5" />} onClick={() => void copyText(item.prompt, "提示词已复制")}>
                                    复制提示词
                                </Button>
                                <Link to={videoKey ? "/video" : "/image"} state={{ discoveryPrompt: item.prompt, discoveryRecipe: item.coverMediaKey || videoKey ? { prompt: item.prompt, model: item.model, params: item.params } : undefined }} className="text-sm underline underline-offset-4" title="带入案例提示词和参数，确认后生成">
                                    同款生成
                                </Link>
                            </div>
                        ) : null}
                    </section>

                    <section className={sectionClass}>
                        <SectionTitle>模型与生成参数</SectionTitle>
                        <dl className="grid gap-3 text-sm sm:grid-cols-2">
                            <div>
                                <dt className="text-xs text-stone-500 dark:text-stone-400">模型</dt>
                                <dd className="mt-1 font-medium text-stone-900 dark:text-stone-100">{item.model || "未填写"}</dd>
                            </div>
                        </dl>
                        {params ? (
                            <pre className="overflow-x-auto rounded-lg bg-[rgb(var(--studio-glass-soft))] p-3 text-xs leading-5 text-stone-700 dark:text-stone-300">{JSON.stringify(params, null, 2)}</pre>
                        ) : (
                            <p className="text-xs text-stone-500 dark:text-stone-400">作者没有记录生成参数</p>
                        )}
                    </section>

                    {item.refAssets?.length ? (
                        <section className={sectionClass}>
                            <SectionTitle>参考素材</SectionTitle>
                            <RefAssets assets={item.refAssets} />
                        </section>
                    ) : null}
                </>
            )}
        </main>
    );
}

const sectionClass = "studio-glass flex flex-col gap-3 rounded-2xl p-5";
const SectionTitle = ({ children }: { children: string }) => <h2 className="text-base font-medium text-stone-950 dark:text-stone-100">{children}</h2>;

/** 参考素材：后端存的是自由结构，只按常见字段尽量展示；media key 解析得出就显示缩略图 */
function RefAssets({ assets }: { assets: unknown[] }) {
    const parsed = assets.map((raw) => {
        const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const key = typeof record.mediaKey === "string" ? record.mediaKey : typeof record.storageKey === "string" ? record.storageKey : "";
        const title = typeof record.title === "string" ? record.title : typeof record.name === "string" ? record.name : "";
        const note = typeof record.description === "string" ? record.description : typeof record.prompt === "string" ? record.prompt : "";
        return { key, title: title || (key ? "素材" : "未命名素材"), note };
    });
    const urls = useMediaUrls(parsed.map((item) => item.key));
    return (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {parsed.map((asset, index) => (
                <li key={`${asset.key}-${index}`} className="flex min-w-0 items-center gap-3 rounded-xl border border-[rgb(var(--studio-border-soft))] p-2">
                    <div className="size-12 shrink-0 overflow-hidden rounded-lg bg-[rgb(var(--studio-glass-soft))]">
                        {asset.key && urls[asset.key] ? <img src={urls[asset.key]} alt="" className="size-full object-cover" /> : null}
                    </div>
                    <div className="min-w-0 text-sm">
                        <div className="truncate font-medium text-stone-900 dark:text-stone-100">{asset.title}</div>
                        <div className="line-clamp-2 text-xs text-stone-500 dark:text-stone-400">{asset.note || asset.key || "—"}</div>
                    </div>
                </li>
            ))}
        </ul>
    );
}
