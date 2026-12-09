// Stage 4F 交接执行层：只把 ready 的最终验收结果写成显式 handoff，不改正式分镜版本。
// 写入使用 IndexedDB 事务并在回读时验证 handoff 与正式分镜内容签名，失败不得部分提交。

import {
    createIndexedDbStudioStateStore,
    parseStudioEnvelope,
    serializeStudioEnvelope,
    StudioStateVerificationError,
    type StudioStateStore,
} from "@/lib/studio-store-persistence";
import { buildStoryboardFinalStatus, buildStoryboardHandoff } from "./stage4f-handoff";
import { storyboardContentHash } from "./storyboard-snapshots";
import { useStudioStore } from "@/stores/use-studio-store";
import type { StudioProject } from "@/types/studio";
import type { StudioStoryboardFinalStatus, StudioStoryboardHandoff } from "@/types/studio-production";

const nowIso = () => new Date().toISOString();

function replaceProduction(projects: StudioProject[], projectId: string, episodeId: string, production: NonNullable<StudioProject["episodes"][number]["production"]>, at: string) {
    return projects.map((project) => project.id !== projectId ? project : {
        ...project,
        episodes: project.episodes.map((episode) => episode.id === episodeId ? { ...episode, production, updatedAt: at } : episode),
        updatedAt: at,
    });
}

export type StudioHandoffConfirmResult = {
    ok: boolean;
    error?: string;
    finalStatus?: StudioStoryboardFinalStatus;
    handoff?: StudioStoryboardHandoff;
    projects?: StudioProject[];
};

/**
 * 用户明确确认后调用。门禁未通过时返回 finalStatus 供 UI 展示，不写任何内容。
 * 即使入参在点击前是 ready，事务内也会用最新 IndexedDB 状态重新构建一次。
 */
export async function confirmStoryboardHandoff(input: {
    projectId: string;
    episodeId: string;
    actor?: string;
    unsavedReason?: string;
    store?: StudioStateStore;
    now?: string;
}): Promise<StudioHandoffConfirmResult> {
    const store = input.store ?? createIndexedDbStudioStateStore();
    const at = input.now ?? nowIso();
    try {
        const result = await store.transact<StudioHandoffConfirmResult>((currentRaw) => {
            const envelope = parseStudioEnvelope(currentRaw);
            if (!envelope?.state?.projects) return { result: { ok: false, error: "本地工作区不可读，交接未保存" } };
            const projects = envelope.state.projects as StudioProject[];
            const project = projects.find((item) => item.id === input.projectId);
            const episode = project?.episodes.find((item) => item.id === input.episodeId);
            if (!project || !episode?.production?.storyboard) {
                return { result: { ok: false, error: "正式分镜不存在，交接未保存" } };
            }
            const finalStatus = buildStoryboardFinalStatus({
                project,
                episode,
                unsavedReason: input.unsavedReason,
                now: at,
            });
            if (finalStatus.status !== "ready") {
                return { result: { ok: false, error: finalStatus.blockingReasons.join("；") || "第四步最终验收未通过", finalStatus } };
            }
            const handoff = buildStoryboardHandoff({
                project,
                episode,
                actor: input.actor,
                unsavedReason: input.unsavedReason,
                now: at,
            });
            if (!handoff) {
                return { result: { ok: false, error: "正式分镜缺少 formal 快照，交接未保存", finalStatus } };
            }
            const currentHash = storyboardContentHash(episode.production.storyboard);
            const nextProduction = {
                ...episode.production,
                storyboardHandoff: handoff,
                updatedAt: at,
            };
            const nextProjects = replaceProduction(projects, input.projectId, input.episodeId, nextProduction, at);
            const nextEnvelope = { ...envelope, state: { ...(envelope.state ?? {}), projects: nextProjects } };
            const nextRaw = serializeStudioEnvelope(nextEnvelope);
            return {
                nextRaw,
                result: { ok: true, finalStatus, handoff, projects: nextProjects },
                verify: (readBack) => {
                    const savedEnvelope = parseStudioEnvelope(readBack);
                    const savedEpisode = (savedEnvelope?.state?.projects as StudioProject[] | undefined)
                        ?.find((item) => item.id === input.projectId)
                        ?.episodes.find((item) => item.id === input.episodeId);
                    const savedHandoff = savedEpisode?.production?.storyboardHandoff;
                    if (!savedHandoff || savedHandoff.handoffId !== handoff.handoffId) throw new StudioStateVerificationError("交接对象回读失败");
                    if (savedHandoff.storyboardVersion !== handoff.storyboardVersion) throw new StudioStateVerificationError("交接版本回读不一致");
                    if (savedHandoff.contentHash !== handoff.contentHash) throw new StudioStateVerificationError("交接内容签名回读不一致");
                    if (savedEpisode?.production?.storyboard && storyboardContentHash(savedEpisode.production.storyboard) !== currentHash) {
                        throw new StudioStateVerificationError("交接写入误改正式分镜");
                    }
                },
            };
        });
        if (result.ok && result.projects) useStudioStore.setState({ projects: result.projects });
        return result;
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "交接保存失败" };
    }
}
