import { Heart } from "lucide-react";
import { useEffect, useState } from "react";
import { Tag } from "antd";
import { Link } from "react-router-dom";

import { discoveryApi, ServerApiError, type DiscoveryCase } from "@/services/api/lihuo-server";
import { useAuthStore } from "@/stores/use-auth-store";
import { cn } from "@/lib/utils";

export type CaseItem = DiscoveryCase;

export function CaseCover({ item, className }: { item: DiscoveryCase; className?: string }) {
    return (
        <div className={cn("aspect-[16/10] w-full overflow-hidden bg-[rgb(var(--studio-glass-soft))]", className)}>
            {item.coverMediaKey ? <img src={discoveryApi.mediaUrl(item.id, "cover")} alt={item.title} loading="lazy" className="h-full w-full object-cover" /> :
                item.videoMediaKey ? <video src={discoveryApi.mediaUrl(item.id, "video")} preload="metadata" muted playsInline className="h-full w-full object-cover" /> : null}
        </div>
    );
}

/**
 * 收藏 / 取消收藏。未登录直接跳登录页；返回是否成功，调用方据此更新本地状态。
 */
export async function toggleFavorite(id: string, on: boolean, message: { error: (text: string) => void }, onUnauthorized?: () => void): Promise<boolean> {
    if (useAuthStore.getState().status !== "authenticated") {
        onUnauthorized?.();
        return false;
    }
    try {
        await discoveryApi.favorite(id, on);
        return true;
    } catch (e) {
        message.error(e instanceof ServerApiError && e.status === 401 ? "请先登录" : (e as Error).message || "操作失败");
        return false;
    }
}

/** 分类列表从「全部」那页数据去重得到，不受当前筛选影响 */
export function useCategories() {
    const [categories, setCategories] = useState<string[]>([]);
    useEffect(() => {
        let alive = true;
        void discoveryApi
            .list({ page: 1 })
            .then((res) => {
                if (!alive) return;
                const seen = new Set<string>();
                for (const item of res.items ?? []) if (item.category) seen.add(item.category);
                setCategories([...seen]);
            })
            .catch(() => undefined);
        return () => {
            alive = false;
        };
    }, []);
    return categories;
}

export function DiscoveryCaseCard({ item, onFavorite }: { item: CaseItem; onFavorite: () => void }) {
    return (
        <div className="studio-project-card group flex flex-col overflow-hidden rounded-2xl">
            <Link to={`/discovery/${item.id}`} className="block no-underline">
                <CaseCover item={item} className="transition-transform duration-200" />
            </Link>
            <div className="flex flex-1 flex-col p-4">
                <Link to={`/discovery/${item.id}`} className="line-clamp-2 text-sm font-medium text-stone-950 no-underline dark:text-stone-100">
                    {item.title}
                </Link>
                <div className="mt-2 flex items-center justify-between gap-2 text-xs text-stone-600 dark:text-stone-400">
                    <span className="flex min-w-0 items-center gap-2">
                        {item.category ? <Tag className="m-0 shrink-0">{item.category}</Tag> : null}
                        <span className="truncate">{item.model}</span>
                    </span>
                    <button
                        type="button"
                        aria-label={item.favorited ? "取消收藏" : "收藏"}
                        aria-pressed={Boolean(item.favorited)}
                        className={cn(
                            "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg px-1.5 py-0.5 tabular-nums transition hover:bg-black/5 dark:hover:bg-white/10",
                            item.favorited ? "text-[rgb(var(--studio-violet))]" : "text-stone-500 dark:text-stone-400",
                        )}
                        onClick={(event) => {
                            event.preventDefault();
                            onFavorite();
                        }}
                    >
                        <Heart className="size-3.5" fill={item.favorited ? "currentColor" : "none"} />
                        {item.favoriteCount ?? 0}
                    </button>
                </div>
            </div>
        </div>
    );
}
