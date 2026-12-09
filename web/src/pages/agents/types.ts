/**
 * Agent / Skill 云端运行时管理页的类型与文案映射。
 * 数据结构（Skill / AgentProfile / AgentRunDetail 等）定义在 services/api/lihuo-server.ts，
 * 这里只补界面层需要的组合类型和中文文案，避免页面里到处写 Record。
 */
import type { AgentProfile, AgentStatus, ApprovalStatus, RunStatus, RunStepStatus, Skill, SkillPermission, SkillStatus } from "@/services/api/lihuo-server";

export type {
    AgentPatch,
    AgentProfile,
    AgentRun,
    AgentRunDetail,
    AgentStatus,
    ApprovalStatus,
    RunApproval,
    RunStatus,
    RunStep,
    RunStepReport,
    RunStepStatus,
    Skill,
    SkillPatch,
    SkillPermission,
    SkillStatus,
    SkillVersion,
} from "@/services/api/lihuo-server";

/** 列表里的 Skill：owned=false 表示他人已发布的 Skill，只能查看，不能管理 */
export interface SkillBoardItem {
    skill: Skill;
    owned: boolean;
    /** 版本数；非作者查不到版本列表时为 null */
    versionCount: number | null;
}

/** 本地记录的运行 ID（后端暂无运行列表接口） */
export interface RunHistoryItem {
    id: string;
    agentId: string | null;
    createdAt: number;
}

export const PERMISSION_LABEL: Record<SkillPermission, string> = {
    "canvas.read": "读取画布",
    "canvas.write": "修改画布",
    "assets.read": "读取素材",
    "assets.write": "写入素材",
    "models.generate": "调用模型生成",
    "network.fetch": "访问网络",
    "local.files": "访问本地文件",
    "local.bridge": "连接本地桥接",
};

/** 需要本地端单独授权的权限 */
export const LOCAL_PERMISSIONS: readonly SkillPermission[] = ["local.files", "local.bridge"];
export const LOCAL_PERMISSION_TIP = "声明 local.files / local.bridge 的技能不会自动获得本地权限，需本地端授权。";

export const SKILL_STATUS_LABEL: Record<SkillStatus, string> = { draft: "草稿", published: "已发布", disabled: "已停用" };
export const AGENT_STATUS_LABEL: Record<AgentStatus, string> = { draft: "草稿", published: "已发布", disabled: "已停用" };
export const RUN_STATUS_LABEL: Record<RunStatus, string> = {
    queued: "排队中",
    running: "运行中",
    waiting_approval: "待审批",
    succeeded: "已成功",
    failed: "已失败",
    cancelled: "已取消",
};
export const STEP_STATUS_LABEL: Record<RunStepStatus, string> = { succeeded: "已完成", waiting_approval: "待审批", rejected: "已拒绝" };
export const APPROVAL_STATUS_LABEL: Record<ApprovalStatus, string> = { pending: "待审批", approved: "已通过", rejected: "已拒绝" };

/** 未在枚举内的权限名原样回显，不丢信息 */
export function permissionLabel(permission: string): string {
    return (PERMISSION_LABEL as Record<string, string>)[permission] ?? permission;
}

/** 运行是否仍可操作（结束 / 上报步骤） */
export function isRunActive(status: RunStatus): boolean {
    return status === "queued" || status === "running" || status === "waiting_approval";
}

/** 与后端 resume 接口一致：失败或已取消都可恢复 */
export function isRunResumable(status: RunStatus): boolean {
    return status === "failed" || status === "cancelled";
}

export function agentName(agents: AgentProfile[] | undefined, agentId: string | null): string {
    return agents?.find((agent) => agent.id === agentId)?.name ?? agentId ?? "—";
}
