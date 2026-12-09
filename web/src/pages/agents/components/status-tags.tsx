import { Tag } from "antd";

import { SKILL_STATUS_LABEL, RUN_STATUS_LABEL, STEP_STATUS_LABEL, type RunStatus, type RunStepStatus, type SkillStatus } from "../types";

const SKILL_STATUS_COLOR: Record<SkillStatus, string> = { draft: "default", published: "green", disabled: "red" };
const RUN_STATUS_COLOR: Record<RunStatus, string> = {
    queued: "default",
    running: "processing",
    waiting_approval: "gold",
    succeeded: "green",
    failed: "red",
    cancelled: "default",
};
const STEP_STATUS_COLOR: Record<RunStepStatus, string> = { succeeded: "green", waiting_approval: "gold", rejected: "red" };

/** Skill / Agent 共用 draft / published / disabled 三态 */
export function StatusTag({ status }: { status: SkillStatus }) {
    return <Tag color={SKILL_STATUS_COLOR[status]}>{SKILL_STATUS_LABEL[status]}</Tag>;
}

export function RunStatusTag({ status }: { status: RunStatus }) {
    return <Tag color={RUN_STATUS_COLOR[status]}>{RUN_STATUS_LABEL[status]}</Tag>;
}

export function StepStatusTag({ status }: { status: RunStepStatus }) {
    return <Tag color={STEP_STATUS_COLOR[status]}>{STEP_STATUS_LABEL[status]}</Tag>;
}
