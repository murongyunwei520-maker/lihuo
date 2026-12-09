import { useQuery } from "@tanstack/react-query";

import { ServerApiError, agentSkillApi } from "@/services/api/lihuo-server";

import type { SkillBoardItem } from "./types";

/**
 * Skill 看板：列表 + 每个 Skill 的版本数与归属。
 * 后端列表不返回 ownerId / versionCount，而版本列表只对作者开放（他人 404 skill_not_found），
 * 所以逐个查版本列表来同时得到「是否自己拥有」和「版本数」。网络等其它错误直接抛出，不误判成「非作者」。
 */
async function loadSkillBoard(): Promise<SkillBoardItem[]> {
    const { items } = await agentSkillApi.skillList();
    const results = await Promise.allSettled(items.map((skill) => agentSkillApi.versions(skill.id)));
    return items.map((skill, index) => {
        const result = results[index];
        if (result.status === "fulfilled") return { skill, owned: true, versionCount: result.value.items.length };
        if (result.reason instanceof ServerApiError && result.reason.code === "skill_not_found") {
            return { skill, owned: false, versionCount: null };
        }
        throw result.reason;
    });
}

export function useSkillBoard() {
    return useQuery({ queryKey: ["agent-skill", "skill-board"], queryFn: loadSkillBoard });
}

export function useAgents() {
    return useQuery({
        queryKey: ["agent-skill", "agents"],
        queryFn: async () => (await agentSkillApi.agentList()).items,
    });
}
