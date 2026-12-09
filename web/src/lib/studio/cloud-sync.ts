import { normalizeStudioProject, createStudioProject, createEpisode, createScene, defaultShot } from "@/lib/studio/factory";
import { dramaApi } from "@/services/api/lihuo-server";
import { ServerApiError } from "@/services/api/lihuo-server";
import type { StudioProject } from "@/types/studio";

/**
 * 短剧工坊本地 ↔ 云端桥接（v1.0）
 * ------------------------------------------------------------
 * - 本地 `use-studio-store` / localforage 仍是离线工作区与现有五阶段界面的数据源；
 * - 云端 `drama_*` 表是登录用户正式项目的权威来源；
 * - `drama_projects.settings.snapshot` 保存完整 StudioProject 快照，保证无损往返；
 *   关系表（episodes / assets / shots）同步写入，供服务端查询与生成任务关联。
 * 本文件不改动任何本地存储键，也不创建第二套短剧后端。
 */

export interface CloudMapping {
    localProjectId: string;
    cloudProjectId: string;
    episodes: Array<{ localId: string; cloudId: string; number: number }>;
    assets: Array<{ localId: string; cloudId: string }>;
    shots: Array<{ localId: string; cloudId: string }>;
    pushedAt: number;
}

export class CloudConflictError extends Error {
    constructor(message: string, readonly details?: unknown) {
        super(message);
        this.name = "CloudConflictError";
    }
}

function wrap(e: unknown, action: string): never {
    if (e instanceof ServerApiError && e.code === "shot_version_conflict") throw new CloudConflictError(`${action}失败：云端分镜已被其他地方修改，请刷新后重试`, e.details);
    throw e instanceof Error ? e : new Error(`${action}失败：${String(e)}`);
}

/** 把本地五阶段项目完整推送到云端（首次为新建，重复同步按 localId 找到云端项目并更新） */
export async function pushProject(project: StudioProject, existingCloudId?: string | null): Promise<CloudMapping> {
    const snapshot = JSON.parse(JSON.stringify(project)) as StudioProject;
    let cloudProjectId = existingCloudId ?? null;
    try {
        if (!cloudProjectId) {
            const created = await dramaApi.createProject(project.title, {
                description: project.logline ?? "",
                settings: { localId: project.id, snapshot },
                analysis: { bible: project.bible, visualStyle: project.visualStyle, scriptOrigin: project.scriptOrigin },
            });
            cloudProjectId = created.id;
        } else {
            await dramaApi.updateProject(cloudProjectId, {
                title: project.title,
                description: project.logline ?? "",
                status: String(project.projectStatus) === "archived" ? "taken_down" : "draft",
                settings: { localId: project.id, snapshot },
                analysis: { bible: project.bible, visualStyle: project.visualStyle, scriptOrigin: project.scriptOrigin },
            });
        }

        /* 剧集：以本地 no 对应云端 number（云端有 UNIQUE(project_id, number)） */
        const cloudEpisodes = await dramaApi.episodes(cloudProjectId!).catch(() => ({ items: [] as Array<Record<string, unknown>> }));
        const epMap: CloudMapping["episodes"] = [];
        for (const ep of project.episodes) {
            const found = cloudEpisodes.items.find((row) => Number(row.number) === Number(ep.no));
            const payload = {
                number: Number(ep.no),
                title: ep.title,
                synopsis: [ep.coreEvent, ep.mainConflict, ep.continuity, ep.hook].filter(Boolean).join("\n"),
                script: JSON.stringify(ep.script),
            };
            const cloudEpId = found ? String(found.id) : String((await dramaApi.createEpisode(cloudProjectId!, payload)).id);
            if (found) await dramaApi.updateEpisode(cloudEpId, { title: payload.title, synopsis: payload.synopsis, script: payload.script }).catch((e) => wrap(e, "更新剧集"));
            epMap.push({ localId: ep.id, cloudId: cloudEpId, number: Number(ep.no) });
        }

        /* 角色 / 场景 / 道具 / 服装 */
        const cloudAssets = await dramaApi.assets(cloudProjectId!).catch(() => ({ items: [] as Array<Record<string, unknown>> }));
        const assetMap: CloudMapping["assets"] = [];
        for (const asset of project.assets) {
            const name = String((asset as Record<string, unknown>).name ?? "");
            const found = cloudAssets.items.find((row) => row.kind === asset.kind && row.name === name);
            const cloudId = found
                ? String(found.id)
                : String((await dramaApi.createAsset(cloudProjectId!, { kind: asset.kind, name, description: String((asset as Record<string, unknown>).description ?? ""), traits: asset as unknown as Record<string, unknown> })).id);
            assetMap.push({ localId: asset.id, cloudId });
        }

        /* 分镜：带 expectedVersion，冲突时整批不写并抛 CloudConflictError */
        const shotMap: CloudMapping["shots"] = [];
        for (const ep of project.episodes) {
            const epMapRow = epMap.find((item) => item.localId === ep.id);
            if (!epMapRow) continue;
            const cloudShots = await dramaApi.shots(epMapRow.cloudId).catch(() => ({ items: [] as Array<{ id: string; version: number; number: number }> }));
            const byNumber = new Map(cloudShots.items.map((s) => [Number(s.number), s]));
            const payload = ep.shots.map((shot, index) => {
                const number = Number(shot.no) || index + 1;
                const existing = byNumber.get(number);
                return {
                    ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
                    number,
                    data: shot as unknown as Record<string, unknown>,
                    status: "draft",
                };
            });
            if (payload.length) {
                const saved = await dramaApi.saveShots(epMapRow.cloudId, payload).catch((e) => wrap(e, "同步分镜"));
                for (let i = 0; i < payload.length; i++) {
                    if (saved.saved[i]) shotMap.push({ localId: ep.shots[i].id, cloudId: saved.saved[i] });
                }
            }
        }

        return { localProjectId: project.id, cloudProjectId: cloudProjectId!, episodes: epMap, assets: assetMap, shots: shotMap, pushedAt: Date.now() };
    } catch (e) {
        wrap(e, "同步项目");
    }
}

/** 从云端拉取正式项目：优先用无损快照，缺失时按关系表重建 */
export async function pullProject(cloudProjectId: string): Promise<StudioProject> {
    const bundle = await dramaApi.project(cloudProjectId);
    const settings = (bundle.settings ?? {}) as Record<string, unknown>;
    const snapshot = settings.snapshot as StudioProject | undefined;
    if (snapshot?.episodes?.length) return normalizeStudioProject(snapshot);

    // 关系表重建（老数据 / 快照损坏时的回退）
    const base = createStudioProject({ title: String(bundle.title ?? "云端短剧"), logline: String(bundle.description ?? "") });
    const [eps, assets] = await Promise.all([
        dramaApi.episodes(cloudProjectId),
        dramaApi.assets(cloudProjectId),
    ]);
    const rebuilt: StudioProject = {
        ...base,
        id: cloudProjectId,
        title: String(bundle.title ?? base.title),
        logline: String(bundle.description ?? base.logline),
        episodes: eps.items.map((row, index) => {
            const ep = createEpisode(Number(row.number) || index + 1, base.settings.targetSeconds, String(row.title ?? ""));
            const script = (() => { try { return JSON.parse(String(row.script ?? "{}")); } catch { return {}; } })();
            return { ...ep, id: String(row.id), script: { ...ep.script, ...script }, continuity: String(row.synopsis ?? ep.continuity) };
        }),
    };
    for (const row of assets.items) {
        const kind = String(row.kind ?? "scene") as StudioProject["assets"][number]["kind"];
        if (!["character", "scene", "prop", "costume"].includes(kind)) continue;
        const baseAsset = kind === "scene" ? createScene(String(row.id), String(row.name ?? "")) : { id: String(row.id), kind, name: String(row.name ?? ""), description: String(row.description ?? "") };
        rebuilt.assets.push(baseAsset as StudioProject["assets"][number]);
    }
    for (const ep of rebuilt.episodes) {
        const shots = await dramaApi.shots(ep.id).catch(() => ({ items: [] as Array<{ id: string; number: number; data: Record<string, unknown> }> }));
        ep.shots = shots.items.map((s) => ({ ...defaultShot(ep.id, ep.scenes[0]?.id ?? "", String(s.number)), ...s.data, id: s.id, no: String(s.number) }));
    }
    return normalizeStudioProject(rebuilt);
}

/** 从云端列表按 settings.localId 反查本地项目的映射，避免重复新建 */
export async function findCloudIdByLocal(localId: string): Promise<string | null> {
    const list = await dramaApi.projects(1).catch(() => ({ items: [] as Array<Record<string, unknown>> }));
    for (const item of list.items) {
        try {
            const detail = await dramaApi.project(String(item.id));
            if (((detail.settings ?? {}) as Record<string, unknown>).localId === localId) return String(item.id);
        } catch { /* 项目可能被别人删除，跳过 */ }
    }
    return null;
}
