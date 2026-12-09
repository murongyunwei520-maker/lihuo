import localforage from "localforage";
import { STORAGE_NAMESPACE, storageKey } from "@/constant/app";
import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { nanoid } from "nanoid";
import i18n from "@/i18n";
import { localForageStorage } from "@/lib/localforage-storage";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import type { CanvasAssistantSession, CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";
import { prepareForCloud } from "@/services/cloud-media";
import { createProjectRemote, deleteProjectRemote, getProject, importProjectsRemote, listProjects, saveProjectRemote, ServerApiError, type ProjectSummary } from "@/services/api/lihuo-server";
import { useAuthStore } from "@/stores/use-auth-store";
import { useConfigStore } from "@/stores/use-config-store";

export type CanvasProject = {
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
    viewport: ViewportTransform;
    /** 云端版本号；本地模式下为空 */
    revision?: number;
    /** 列表接口给的统计，避免为了数字去拉 payload */
    nodeCount?: number;
    connectionCount?: number;
};

export type CanvasDeletedProject = {
    id: string;
    deletedAt: string;
};

type CanvasStore = {
    hydrated: boolean;
    projects: CanvasProject[];
    deletedProjects: CanvasDeletedProject[];
    /** 有未同步到云端的本地改动（新建/重命名/编辑/生成），同步成功前不得被云端摘要覆盖 */
    dirtyProjectIds: string[];
    /** 云端列表是否已同步过一次（本地模式恒为 true） */
    cloudReady: boolean;
    cloudSyncing: boolean;
    cloudError: string | null;
    /** 本机有、云端没有的项目 id，用于一次性迁移 */
    importableIds: string[];
    createProject: (title?: string) => string;
    importProject: (project: Partial<CanvasProject>) => string;
    openProject: (id: string) => CanvasProject | null;
    /** 云端模式按需拉取完整快照；本地模式等价于 openProject */
    loadProject: (id: string) => Promise<CanvasProject | null>;
    renameProject: (id: string, title: string) => void;
    deleteProjects: (ids: string[]) => void;
    replaceProjects: (projects: CanvasProject[], deletedProjects?: CanvasDeletedProject[]) => void;
    updateProject: (id: string, patch: Partial<Pick<CanvasProject, "nodes" | "connections" | "chatSessions" | "activeChatId" | "backgroundMode" | "showImageInfo" | "viewport">>) => void;
    syncCloudProjects: () => Promise<void>;
    /** 等待云端列表首次同步完成（直接打开项目链接时避免误判"项目不存在"） */
    waitForCloudReady: (timeoutMs?: number) => Promise<void>;
    importLocalToCloud: () => Promise<{ imported: number; skipped: number }>;
    clearCloudError: () => void;
};

const initialViewport: ViewportTransform = { x: 0, y: 0, k: 1 };
const CANVAS_STORE_KEY = storageKey("canvas_store");
const SAVE_DEBOUNCE_MS = 1200;
type PersistedCanvasState = Pick<CanvasStore, "projects" | "deletedProjects" | "dirtyProjectIds">;

const canvasDb = localforage.createInstance({ name: STORAGE_NAMESPACE, storeName: "app_state", driver: localforage.INDEXEDDB });
let canvasReadFailed = false;
let pendingWrites = 0;
let pendingCanvasWrite = Promise.resolve();
let queuedPersistState: PersistedCanvasState | null = null;

const LOCAL_WRITE_DEBOUNCE_MS = 300;
let localWriteTimer: ReturnType<typeof setTimeout> | null = null;
let localWritePayload: { name: string; value: string } | null = null;

/** 立刻把挂起的本地写入落盘（防抖到期 / 页面隐藏 / 卸载时调用）。 */
function flushLocalWrite() {
    if (localWriteTimer) {
        clearTimeout(localWriteTimer);
        localWriteTimer = null;
    }
    const payload = localWritePayload;
    localWritePayload = null;
    if (!payload) return;
    pendingWrites++;
    pendingCanvasWrite = pendingCanvasWrite.then(async () => {
        // 写失败必须让人看见：配额不足/IndexedDB 异常时静默丢项目，用户只看到「刷新后画布不见了」
        await Promise.resolve(canvasDb.setItem(payload.name, payload.value)).catch((error: unknown) => {
            queuedPersistState = null;
            try {
                window.dispatchEvent(
                    new CustomEvent("lihuo:canvas-save-error", {
                        detail: { reason: error instanceof Error ? error.message : String(error) },
                    }),
                );
            } catch {
                /* 事件只用于提示 */
            }
        });
    });
    pendingCanvasWrite = pendingCanvasWrite.finally(() => {
        pendingWrites--;
    });
}

if (typeof window !== "undefined") {
    // 防抖只影响「写得多快」，不影响「走之前写没写」：切后台/关页面前强制冲刷一次
    window.addEventListener("pagehide", flushLocalWrite);
    window.addEventListener("beforeunload", flushLocalWrite);
    window.addEventListener("lihuo:flush-local-canvas", (event) => {
        flushLocalWrite();
        (event as CustomEvent<(pending: Promise<unknown>) => void>).detail(pendingCanvasWrite);
    });
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") flushLocalWrite();
    });
}

const canvasStorage: PersistStorage<CanvasStore> = {
    getItem: async (name) => {
        let value: string | null;
        try { value = await canvasDb.getItem<string>(name); canvasReadFailed = false; }
        catch (error) { canvasReadFailed = true; throw error; }
        if (!value) return null;
        const parsed = JSON.parse(value) as StorageValue<CanvasStore>;
        queuedPersistState = parsed.state as PersistedCanvasState;
        return parsed;
    },
    setItem: (name, value) => {
        if (canvasReadFailed) return;
        const nextState = value.state as PersistedCanvasState;
        if (
            queuedPersistState &&
            queuedPersistState.projects === nextState.projects &&
            queuedPersistState.deletedProjects === nextState.deletedProjects &&
            queuedPersistState.dirtyProjectIds === nextState.dirtyProjectIds
        )
            return;
        queuedPersistState = nextState;
        // 拖拽节点会高频触发 set：每次都对整个 projects 做 JSON.stringify 再写 IndexedDB 会掉帧。
        // 这里合并成 300ms 一次的写入，pagehide / 页面隐藏时立即冲刷，避免「走之前那一下」丢失。
        localWritePayload = { name, value: JSON.stringify(value) };
        if (localWriteTimer) clearTimeout(localWriteTimer);
        localWriteTimer = setTimeout(flushLocalWrite, LOCAL_WRITE_DEBOUNCE_MS);
        return pendingCanvasWrite;
    },
    removeItem: (name) => localForageStorage.removeItem(name),
};

/** 是否走云端：云端渠道 + 已登录 */
function cloudActive(): boolean {
    return useConfigStore.getState().config.channelMode === "cloud" && useAuthStore.getState().status === "authenticated";
}

let markHydrated: () => void = () => undefined;
const hydratedPromise = new Promise<void>((resolve) => {
    markHydrated = resolve;
});

/** 项目对象 → 云端 payload（去掉本地字段） */
function toPayload(project: CanvasProject): Record<string, unknown> {
    const { revision, nodeCount, connectionCount, ...rest } = project;
    void revision;
    void nodeCount;
    void connectionCount;
    return rest as unknown as Record<string, unknown>;
}

function summaryToShell(item: ProjectSummary): CanvasProject {
    return {
        id: item.id,
        title: item.title,
        createdAt: new Date(item.createdAt * 1000).toISOString(),
        updatedAt: new Date(item.updatedAt * 1000).toISOString(),
        nodes: [],
        connections: [],
        chatSessions: [],
        activeChatId: null,
        backgroundMode: "lines",
        showImageInfo: false,
        viewport: initialViewport,
        revision: item.revision,
        nodeCount: item.nodeCount,
        connectionCount: item.connectionCount,
    };
}

const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const savingIds = new Set<string>();
const resaveIds = new Set<string>();

if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", (event) => {
        if (!window.lihuoDesktopBridge && (pendingWrites || saveTimers.size || savingIds.size)) {
            event.preventDefault();
            event.returnValue = "";
        }
    });
}

function withDirty(ids: string[], id: string): string[] {
    return ids.includes(id) ? ids : [...ids, id];
}

function withoutDirty(ids: string[], id: string): string[] {
    return ids.includes(id) ? ids.filter((item) => item !== id) : ids;
}

function shouldTrackDirty(): boolean {
    return useConfigStore.getState().config.channelMode === "cloud";
}

function errorText(error: unknown): string {
    if (error instanceof ServerApiError) {
        if (error.status === 401) return "登录已过期，改动暂存在本地";
        if (error.code === "payload_inline_media") return "画布里还有内联图片，暂时无法保存到云端";
        if (error.code === "payload_too_large") return "画布快照超过云端上限";
        return error.message;
    }
    return (error as Error)?.message || "云端保存失败";
}

export const useCanvasStore = create<CanvasStore>()(
    persist(
        (set, get) => {
            /** 把某个项目推到云端；版本冲突时取回新版本再重试一次 */
            const flush = async (id: string, attempt = 0): Promise<void> => {
                if (!cloudActive()) return;
                if (savingIds.has(id)) {
                    // 正在上传/保存时收到新改动：记下来，本轮结束后立即补推，绝不静默丢弃。
                    resaveIds.add(id);
                    return;
                }
                const project = get().projects.find((item) => item.id === id);
                if (!project) return;
                // 列表只带元数据：拿到 payload 之前绝不写云端，否则会把画布覆盖成空白
                if ((project.nodeCount ?? 0) > 0 && project.nodes.length === 0) return;

                const savedUpdatedAt = project.updatedAt;
                savingIds.add(id);
                let chained = false;
                try {
                    if (!project.revision) {
                        try {
                            const created = await createProjectRemote({ id, title: project.title, payload: await prepareForCloud(toPayload(project)) });
                            const stillLatest = get().projects.find((item) => item.id === id)?.updatedAt === savedUpdatedAt && !resaveIds.has(id);
                            set((state) => ({
                                projects: state.projects.map((item) => (item.id === id ? { ...item, revision: created.revision } : item)),
                                ...(stillLatest ? { dirtyProjectIds: withoutDirty(state.dirtyProjectIds, id) } : {}),
                            }));
                        } catch (error) {
                            // 已存在（比如另一个标签页先建了）：取回版本后按更新处理
                            if (error instanceof ServerApiError && error.status === 409 && attempt === 0) {
                                const detail = await getProject(id);
                                set((state) => ({
                                    projects: state.projects.map((item) => (item.id === id ? { ...item, revision: Math.max(item.revision ?? 0, detail.revision) } : item)),
                                }));
                                savingIds.delete(id);
                                chained = true;
                                await flush(id, 1);
                            } else {
                                throw error;
                            }
                        }
                        return;
                    }

                    try {
                        const saved = await saveProjectRemote(id, {
                            revision: project.revision,
                            title: project.title,
                            payload: await prepareForCloud(toPayload(project)),
                        });
                        const stillLatest = get().projects.find((item) => item.id === id)?.updatedAt === savedUpdatedAt && !resaveIds.has(id);
                        set((state) => ({
                            projects: state.projects.map((item) =>
                                item.id === id
                                    ? { ...item, revision: saved.revision, updatedAt: stillLatest ? new Date(saved.updatedAt * 1000).toISOString() : item.updatedAt }
                                    : item,
                            ),
                            ...(stillLatest ? { dirtyProjectIds: withoutDirty(state.dirtyProjectIds, id) } : {}),
                        }));
                    } catch (error) {
                        // 同一账号多标签页编辑：以云端新版本为基准再写一次，避免改动丢失
                        if (error instanceof ServerApiError && error.status === 409 && attempt === 0) {
                            const current = (error.details as { currentRevision?: number } | null)?.currentRevision;
                            if (current) {
                                set((state) => ({
                                    projects: state.projects.map((item) => (item.id === id ? { ...item, revision: current } : item)),
                                }));
                                savingIds.delete(id);
                                chained = true;
                                await flush(id, 1);
                                return;
                            }
                        }
                        throw error;
                    }
                } catch (error) {
                    console.error("[canvas] 云端保存失败", id, error);
                    set({ cloudError: errorText(error) });
                } finally {
                    if (!chained) savingIds.delete(id);
                    if (!chained && resaveIds.delete(id)) {
                        void flush(id);
                    }
                }
            };

            const scheduleSave = (id: string) => {
                if (!cloudActive()) return;
                const existing = saveTimers.get(id);
                if (existing) clearTimeout(existing);
                saveTimers.set(
                    id,
                    setTimeout(() => {
                        saveTimers.delete(id);
                        void flush(id);
                    }, SAVE_DEBOUNCE_MS),
                );
            };

            if (typeof window !== "undefined") {
                window.addEventListener("pagehide", () => {
                    for (const [id, timer] of saveTimers.entries()) {
                        clearTimeout(timer);
                        saveTimers.delete(id);
                        void flush(id);
                    }
                });
            }

            return {
                hydrated: false,
                projects: [],
                deletedProjects: [],
                dirtyProjectIds: [],
                cloudReady: false,
                cloudSyncing: false,
                cloudError: null,
                importableIds: [],

                createProject: (title = i18n.t("canvas.project.untitled")) => {
                    const now = new Date().toISOString();
                    const id = nanoid();
                    const project: CanvasProject = {
                        id,
                        title,
                        createdAt: now,
                        updatedAt: now,
                        nodes: [],
                        connections: [],
                        chatSessions: [],
                        activeChatId: null,
                        backgroundMode: "lines",
                        showImageInfo: false,
                        viewport: initialViewport,
                    };
                    set((state) => ({
                        projects: [project, ...state.projects],
                        ...(shouldTrackDirty() ? { dirtyProjectIds: withDirty(state.dirtyProjectIds, id) } : {}),
                    }));
                    if (cloudActive()) void flush(id);
                    return id;
                },
                importProject: (source) => {
                    const now = new Date().toISOString();
                    const project: CanvasProject = {
                        id: nanoid(),
                        title: source.title || i18n.t("canvas.project.imported"),
                        createdAt: source.createdAt || now,
                        updatedAt: now,
                        nodes: source.nodes || [],
                        connections: source.connections || [],
                        chatSessions: source.chatSessions || [],
                        activeChatId: source.activeChatId || null,
                        backgroundMode: source.backgroundMode || "lines",
                        showImageInfo: source.showImageInfo || false,
                        viewport: source.viewport || initialViewport,
                    };
                    set((state) => ({
                        projects: [project, ...state.projects],
                        ...(shouldTrackDirty() ? { dirtyProjectIds: withDirty(state.dirtyProjectIds, project.id) } : {}),
                    }));
                    if (cloudActive()) void flush(project.id);
                    return project.id;
                },
                openProject: (id) => {
                    return get().projects.find((item) => item.id === id) || null;
                },
                loadProject: async (id) => {
                    const cached = get().projects.find((item) => item.id === id) || null;
                    if (!cloudActive()) return cached;
                    // 本地刚创建、还没拿到 revision：直接用内存版本，别去云端查
                    if (cached && !cached.revision) return cached;

                    const isDirty = get().dirtyProjectIds.includes(id);
                    if (cached && isDirty && (cached.nodes.length > 0 || (cached.nodeCount ?? 0) === 0)) {
                        // 本地有尚未推上云端的产物/改动：优先保留本地缓存，仅静默对齐云端 revision 并补推。
                        void getProject(id)
                            .then((detail) => {
                                set((state) => ({
                                    projects: state.projects.map((item) => (item.id === id ? { ...item, revision: Math.max(item.revision ?? 0, detail.revision) } : item)),
                                }));
                                scheduleSave(id);
                            })
                            .catch(() => scheduleSave(id));
                        return cached;
                    }

                    try {
                        const detail = await getProject(id);
                        if (cached && cached.nodes.length > 0 && Date.parse(cached.updatedAt) > detail.updatedAt * 1000) {
                            set((state) => ({
                                projects: state.projects.map((item) => (item.id === id ? { ...item, revision: detail.revision } : item)),
                                dirtyProjectIds: withDirty(state.dirtyProjectIds, id),
                            }));
                            scheduleSave(id);
                            return { ...cached, revision: detail.revision };
                        }
                        const payload = detail.payload as Partial<CanvasProject>;
                        const project: CanvasProject = {
                            id: detail.id,
                            title: detail.title,
                            createdAt: new Date(detail.createdAt * 1000).toISOString(),
                            updatedAt: new Date(detail.updatedAt * 1000).toISOString(),
                            nodes: payload.nodes || [],
                            connections: payload.connections || [],
                            chatSessions: payload.chatSessions || [],
                            activeChatId: payload.activeChatId || null,
                            backgroundMode: payload.backgroundMode || "lines",
                            showImageInfo: payload.showImageInfo || false,
                            viewport: payload.viewport || initialViewport,
                            revision: detail.revision,
                            nodeCount: detail.nodeCount,
                            connectionCount: detail.connectionCount,
                        };
                        set((state) => ({ projects: [project, ...state.projects.filter((item) => item.id !== id)] }));
                        return project;
                    } catch (error) {
                        if (error instanceof ServerApiError && error.status === 404) {
                            if (cached && isDirty && (cached.nodes.length > 0 || (cached.nodeCount ?? 0) === 0)) {
                                scheduleSave(id);
                                return cached;
                            }
                            set((state) => ({
                                projects: state.projects.filter((item) => item.id !== id),
                                dirtyProjectIds: withoutDirty(state.dirtyProjectIds, id),
                            }));
                            return null;
                        }
                        // 云端拉取失败（网络波动/登录过期）时：本地若有完整缓存则保底展示，不强退列表丢产物。
                        set({ cloudError: errorText(error) });
                        if (cached && (cached.nodes.length > 0 || (cached.nodeCount ?? 0) === 0)) return cached;
                        return null;
                    }
                },
                renameProject: (id, title) => {
                    set((state) => ({
                        projects: state.projects.map((project) => (project.id === id ? { ...project, title: title.trim() || project.title, updatedAt: new Date().toISOString() } : project)),
                        ...(shouldTrackDirty() ? { dirtyProjectIds: withDirty(state.dirtyProjectIds, id) } : {}),
                    }));
                    scheduleSave(id);
                },
                deleteProjects: (ids) => {
                    const now = new Date().toISOString();
                    const removing = new Set(ids);
                    set((state) => {
                        const projects = state.projects.filter((project) => !removing.has(project.id));
                        const deletedProjects = [...state.deletedProjects.filter((item) => !removing.has(item.id)), ...ids.map((id) => ({ id, deletedAt: now }))];
                        const dirtyProjectIds = state.dirtyProjectIds.filter((id) => !removing.has(id));
                        return { projects, deletedProjects, dirtyProjectIds };
                    });
                    for (const id of ids) {
                        resaveIds.delete(id);
                        const timer = saveTimers.get(id);
                        if (timer) {
                            clearTimeout(timer);
                            saveTimers.delete(id);
                        }
                    }
                    if (!cloudActive()) return;
                    for (const id of ids) {
                        void deleteProjectRemote(id).catch((error) => set({ cloudError: errorText(error) }));
                    }
                },
                replaceProjects: (projects, deletedProjects = []) => set({ projects, deletedProjects }),
                updateProject: (id, patch) => {
                    set((state) => ({
                        projects: state.projects.map((project) =>
                            project.id === id
                                ? {
                                      ...project,
                                      ...patch,
                                      ...(patch.nodes ? { nodeCount: patch.nodes.length } : {}),
                                      ...(patch.connections ? { connectionCount: patch.connections.length } : {}),
                                      updatedAt: new Date().toISOString(),
                                  }
                                : project,
                        ),
                        ...(shouldTrackDirty() ? { dirtyProjectIds: withDirty(state.dirtyProjectIds, id) } : {}),
                    }));
                    scheduleSave(id);
                },

                waitForCloudReady: async (timeoutMs = 3000) => {
                    if (get().cloudReady) return;
                    const started = Date.now();
                    while (!get().cloudReady && Date.now() - started < timeoutMs) {
                        await new Promise((resolve) => setTimeout(resolve, 50));
                    }
                },

                syncCloudProjects: async () => {
                    if (!cloudActive()) {
                        set({ cloudReady: true, importableIds: [] });
                        return;
                    }
                    set({ cloudSyncing: true, cloudError: null });
                    try {
                        await hydratedPromise;
                        const { items } = await listProjects(1, 100);
                        const currentProjects = get().projects;
                        const dirtySet = new Set(get().dirtyProjectIds);
                        const deletedSet = new Set(get().deletedProjects.map((item) => item.id));
                        const localById = new Map(currentProjects.map((project) => [project.id, project]));
                        const localWithContent = currentProjects.filter((project) => project.nodes.length > 0);
                        // 云端一个项目都没有、本地还有画布：不要用空列表覆盖本地。
                        // 之前就是这样把用户本地画布清空了（列表变空后 persist 又写回空数组，刷新即永久丢失）。
                        // 注意这里不能只看「有节点的项目」——刚点「新建画布」的项目 nodes 还是空的，
                        // 按原来的判断会被当垃圾丢掉，用户刷新一下就回到「还没有画布」。
                        if (!items.length && currentProjects.length) {
                            set({
                                importableIds: localWithContent.map((project) => project.id),
                                cloudReady: true,
                                cloudError: null,
                            });
                            return;
                        }
                        const cloudIds = new Set(items.map((item) => item.id));
                        // 保留本地未同步的改动（dirty 或本地时间更新）以及尚未上云的本地画布，避免刷新时被空壳覆盖。
                        const mergedCloud = items.map((item) => {
                            const local = localById.get(item.id);
                            const localDirty = dirtySet.has(item.id);
                            const localNewer = Boolean(local && local.nodes.length > 0 && Date.parse(local.updatedAt) > item.updatedAt * 1000);
                            if (local && (localDirty || localNewer) && (local.nodes.length > 0 || item.nodeCount === 0)) {
                                return local;
                            }
                            if (local && local.revision === item.revision && (local.nodes.length > 0 || item.nodeCount === 0)) {
                                return local;
                            }
                            return summaryToShell(item);
                        });
                        // 未上云、也没被主动删除的本地项目一律保留（包括刚建的空画布）：
                        // 「有没有节点」「有没有 dirty 标记」都不能作为丢弃依据——用户在画布里
                        // 还没画东西就刷新，同样属于「他的画布」，不能凭空消失。
                        const unsyncedLocals = currentProjects.filter((project) => !cloudIds.has(project.id) && !deletedSet.has(project.id));
                        set({
                            projects: [...unsyncedLocals, ...mergedCloud],
                            importableIds: unsyncedLocals.filter((project) => project.nodes.length > 0).map((project) => project.id),
                            cloudReady: true,
                        });
                        for (const id of dirtySet) {
                            if (cloudIds.has(id) || unsyncedLocals.some((project) => project.id === id)) {
                                scheduleSave(id);
                            }
                        }
                    } catch (error) {
                        set({ cloudError: errorText(error), cloudReady: true });
                    } finally {
                        set({ cloudSyncing: false });
                    }
                },

                importLocalToCloud: async () => {
                    const ids = new Set(get().importableIds);
                    const locals = get().projects.filter((project) => ids.has(project.id) && project.nodes.length > 0);
                    if (!locals.length) return { imported: 0, skipped: 0 };
                    const prepared = [];
                    for (const project of locals) {
                        prepared.push({ id: project.id, title: project.title, payload: await prepareForCloud(toPayload(project)) });
                    }
                    const result = await importProjectsRemote(prepared);
                    set((state) => ({
                        importableIds: [],
                        dirtyProjectIds: state.dirtyProjectIds.filter((id) => !ids.has(id)),
                    }));
                    await get().syncCloudProjects();
                    return result;
                },

                clearCloudError: () => set({ cloudError: null }),
            };
        },
        {
            name: CANVAS_STORE_KEY,
            storage: canvasStorage,
            partialize: (state) =>
                ({
                    projects: state.projects,
                    deletedProjects: state.deletedProjects,
                    dirtyProjectIds: state.dirtyProjectIds,
                }) as StorageValue<CanvasStore>["state"],
            onRehydrateStorage: () => (_state, error) => {
                if (error) {
                    // 读失败也要把界面放出来：原来这里直接 return，hydrated 永远 false，
                    // 画布页一直等、云端同步的 await hydratedPromise 也永远挂着，用户只看到空白。
                    // 写入仍然被 canvasReadFailed 拦住，不会用空数据覆盖磁盘。
                    canvasReadFailed = true;
                    try {
                        window.dispatchEvent(
                            new CustomEvent("lihuo:canvas-read-error", {
                                detail: { reason: error instanceof Error ? error.message : String(error) },
                            }),
                        );
                    } catch {
                        /* 事件只用于提示 */
                    }
                }
                useCanvasStore.setState({ hydrated: true });
                markHydrated();
            },
        },
    ),
);
