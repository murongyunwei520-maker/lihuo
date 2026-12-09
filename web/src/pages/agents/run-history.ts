/**
 * 本地记录本浏览器发起 / 添加过的运行 ID。
 * 后端暂无「当前用户运行列表」接口，运行记录 Tab 用这里的 ID 逐个查详情。
 */
import localforage from "localforage";

import { STORAGE_NAMESPACE } from "@/constant/app";

import type { RunHistoryItem } from "./types";

const store = localforage.createInstance({ name: STORAGE_NAMESPACE, storeName: "agent_run_history" });
const KEY = "items";

export async function loadRunHistory(): Promise<RunHistoryItem[]> {
    return (await store.getItem<RunHistoryItem[]>(KEY)) ?? [];
}

export async function addRunToHistory(item: RunHistoryItem): Promise<void> {
    const items = (await loadRunHistory()).filter((existing) => existing.id !== item.id);
    await store.setItem(KEY, [item, ...items]);
}

export async function removeRunFromHistory(id: string): Promise<void> {
    await store.setItem(KEY, (await loadRunHistory()).filter((item) => item.id !== id));
}
