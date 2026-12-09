import { useMemo, useState } from "react";
import { App, Button, Checkbox, Drawer, Empty, Input, Modal, Popconfirm, Segmented, Select, Tag, Tooltip } from "antd";
import { ListChecks, RefreshCcw, Search, ShieldCheck, Square, Trash2 } from "lucide-react";

import { checkRemoteStudioTask, regenerateStudioTask, releaseUnknownVideoReservation, resumeRemoteStudioTask } from "@/lib/studio/actions";
import { useStudioTasks } from "@/stores/use-studio-tasks";
import type { StudioTask, StudioTaskKind } from "@/types/studio";

import { StudioMediaPreview, StudioStatus } from "./ui";

// 全局任务中心：图片/视频/声音/文本任务统一列表。
// 三个视频操作严格分离：核对远端只查原任务；续查任务继续等待原远端；重新生成才创建新任务。
// 取消只停止前端等待；视频远端任务可能仍在运行，界面会明确提示。

const KIND_LABEL: Record<StudioTaskKind, string> = {
    text: "文本",
    image: "图片",
    video: "视频",
    audio: "声音",
    analysis: "分析",
    agent: "Agent",
};

export function StudioTaskCenter({ open, onClose, projectId }: { open: boolean; onClose: () => void; projectId?: string }) {
    const { message } = App.useApp();
    const tasks = useStudioTasks((state) => state.tasks);
    const maxConcurrent = useStudioTasks((state) => state.maxConcurrent);
    const setMaxConcurrent = useStudioTasks((state) => state.setMaxConcurrent);
    const cancel = useStudioTasks((state) => state.cancel);
    const confirmCancelled = useStudioTasks((state) => state.confirmCancelled);
    const remove = useStudioTasks((state) => state.remove);
    const clearFinished = useStudioTasks((state) => state.clearFinished);
    const [scope, setScope] = useState<"all" | "project">("all");
    const [kind, setKind] = useState<"all" | StudioTaskKind>("all");
    const [expanded, setExpanded] = useState<string | null>(null);
    const [busyAction, setBusyAction] = useState<string | null>(null);
    const [releaseTarget, setReleaseTarget] = useState<StudioTask | null>(null);
    const [releaseEvidence, setReleaseEvidence] = useState("");
    const [releaseConfirmed, setReleaseConfirmed] = useState(false);

    const visible = useMemo(
        () =>
            tasks.filter((task) => (scope === "all" || !projectId || task.projectId === projectId) && (kind === "all" || task.kind === kind)).sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
        [tasks, scope, projectId, kind],
    );
    const running = tasks.filter((task) => task.status === "running" || task.status === "submitting" || task.status === "cancelling").length;
    const queued = tasks.filter((task) => task.status === "queued").length;

    const checkRemote = async (task: StudioTask) => {
        setBusyAction(`${task.id}:check`);
        message.loading({ content: "正在查询原远端任务…", key: `task-${task.id}` });
        const result = await checkRemoteStudioTask(task.id);
        if (result.status === "running") message.info({ content: result.outcome?.message ?? "远端仍在运行，已更新为 running", key: `task-${task.id}` });
        else if (result.status === "failed") message.warning({ content: result.error ?? "远端任务明确失败，已更新为 failed", key: `task-${task.id}` });
        else if (result.ok) message.success({ content: result.outcome?.message ?? "核对完成，原任务已更新", key: `task-${task.id}` });
        else message.warning({ content: result.error ?? "无法确认，保持 unknown", key: `task-${task.id}` });
        setBusyAction(null);
    };

    const resumeRemote = async (task: StudioTask) => {
        setBusyAction(`${task.id}:resume`);
        message.loading({ content: "正在续查原远端任务，不会创建新任务…", key: `task-${task.id}` });
        const result = await resumeRemoteStudioTask(task.id);
        if (result.ok) message.success({ content: "续查完成，已按原任务身份处理", key: `task-${task.id}` });
        else if (result.status === "failed") message.warning({ content: result.error ?? "远端任务失败，已更新", key: `task-${task.id}` });
        else message.warning({ content: result.error ?? "仍未确认远端结果，保持 unknown", key: `task-${task.id}` });
        setBusyAction(null);
    };

    const regenerate = async (task: StudioTask, confirmUnknown = false) => {
        setBusyAction(`${task.id}:regenerate`);
        message.loading({ content: "正在创建全新任务…", key: `task-${task.id}` });
        const result = await regenerateStudioTask(task, { confirmUnknown });
        if (result.ok) message.success({ content: result.taskId ? "已创建新任务" : "已重新执行", key: `task-${task.id}` });
        else message.error({ content: result.error ?? "重新生成失败", key: `task-${task.id}` });
        setBusyAction(null);
    };

    const videoHasRemote = (task: StudioTask) => task.kind === "video" && Boolean(task.remote?.taskId) && task.remote?.provider === "doubao";
    const canCheck = (task: StudioTask) => videoHasRemote(task) && task.status === "unknown";
    const canResume = (task: StudioTask) => videoHasRemote(task) && task.status !== "succeeded";
    const canReleaseUnknown = (task: StudioTask) => task.kind === "video" && task.status === "unknown";

    const releaseUnknown = async () => {
        if (!releaseTarget) return;
        if (!releaseConfirmed) {
            message.warning("请先勾选确认：已按原远端 taskId 核对，远端确实不存在");
            return;
        }
        if (releaseEvidence.trim().length < (releaseTarget.remote?.taskId ? 8 : 16)) {
            message.warning("请填写足够的核对依据：有远端 taskId 至少 8 字；没有 taskId 至少 16 字");
            return;
        }
        setBusyAction(`${releaseTarget.id}:release`);
        message.loading({ content: "正在按核对依据释放占位…", key: `task-${releaseTarget.id}` });
        const result = await releaseUnknownVideoReservation(releaseTarget.id, releaseEvidence);
        if (result.ok) {
            message.success({ content: "已记录核对依据并释放占位；刷新后不会阻止重新提交", key: `task-${releaseTarget.id}` });
            setReleaseTarget(null);
            setReleaseEvidence("");
            setReleaseConfirmed(false);
        } else {
            message.error({ content: result.error ?? "释放失败，占位保持不变", key: `task-${releaseTarget.id}` });
        }
        setBusyAction(null);
    };

    return (
        <Drawer
            title={
                <div className="studio-task-title">
                    <span>
                        <ListChecks className="size-4" /> 全局任务中心
                    </span>
                    <Tag bordered={false}>{running} 运行 / {queued} 排队</Tag>
                </div>
            }
            open={open}
            onClose={onClose}
            width={560}
            className="studio-task-drawer"
            extra={
                <Tooltip title="同时运行的生成任务上限；超出的任务会排队">
                    <Select
                        size="small"
                        value={maxConcurrent}
                        style={{ width: 110 }}
                        onChange={(value) => {
                            setMaxConcurrent(value);
                            message.success("并发上限已更新");
                        }}
                        options={[1, 2, 3, 4, 5, 6].map((value) => ({ value, label: `并发 ${value}` }))}
                    />
                </Tooltip>
            }
        >
            <div className="studio-task-toolbar">
                <Segmented
                    size="small"
                    value={scope}
                    onChange={(value) => setScope(value as "all" | "project")}
                    options={[
                        { value: "all", label: "全部项目" },
                        { value: "project", label: "当前项目" },
                    ]}
                />
                <Select size="small" value={kind} onChange={setKind} style={{ width: 110 }} options={[{ value: "all", label: "全部类型" }, ...Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }))]} />
                <Popconfirm title="清空已结束任务？" description="只清理成功/失败/取消的记录，运行中的任务不受影响。" onConfirm={clearFinished} okText="清理">
                    <Button size="small" danger type="text">
                        清理已结束
                    </Button>
                </Popconfirm>
            </div>

            {!visible.length ? (
                <Empty description="还没有任务。生成画面、视频或配音后，这里会记录真实状态。" image={Empty.PRESENTED_IMAGE_SIMPLE} />
            ) : (
                <div className="studio-task-list">
                    {visible.map((task) => {
                        const active = expanded === task.id;
                        return (
                            <article key={task.id} className={`studio-task-row is-${task.status}${active ? " is-expanded" : ""}`}>
                                <div className="studio-task-row__main">
                                    <div className="studio-task-row__head">
                                        <strong>{task.label}</strong>
                                        <span className="studio-task-row__tags">
                                            <Tag bordered={false}>{KIND_LABEL[task.kind]}</Tag>
                                            <StudioStatus status={task.status} />
                                        </span>
                                    </div>
                                    <div className="studio-task-row__meta">
                                        <span>{new Date(task.createdAt).toLocaleString("zh-CN")}</span>
                                        {task.model ? <span>{task.model}</span> : null}
                                        {task.accountName ? <span>{task.accountName}</span> : null}
                                        <span>{task.costCents ? `¥${(task.costCents / 100).toFixed(2)}` : "本地任务 · 未计费"}</span>
                                    </div>
                                    {task.error ? <p className="studio-task-row__error">{task.error}</p> : null}
                                    {task.note ? <p className="studio-task-row__note">{task.note}</p> : null}
                                    {task.status === "running" || task.status === "cancelling" ? typeof task.progress === "number" ? (
                                        <div className="studio-task-row__progress">
                                            <span style={{ width: `${task.progress}%` }} />
                                        </div>
                                    ) : null : null}
                                    {task.outputKey ? (
                                        <div className="studio-task-row__output">
                                            <StudioMediaPreview storageKey={task.outputKey} kind={task.kind === "video" ? "video" : task.kind === "audio" ? "audio" : "image"} controls />
                                        </div>
                                    ) : null}
                                </div>
                                <div className="studio-task-row__actions">
                                    {task.status === "cancelling" ? (
                                        <Popconfirm
                                            title="确认远端已停止？"
                                            description="当前没有后端取消确认 API。此操作只记录「用户人工核验」，不会冒充 API 确认；只有在你已核对远端任务确实停止后才继续。"
                                            okText="记录人工核验"
                                            cancelText="继续等待"
                                            onConfirm={() => confirmCancelled(task.id, { by: "local-user", method: "manual", note: "用户人工核验：已核对远端停止" })}
                                        >
                                            <Button size="small" icon={<Square className="size-3.5" />}>
                                                确认已取消
                                            </Button>
                                        </Popconfirm>
                                    ) : task.status === "submitting" || task.status === "running" || task.status === "queued" ? (
                                        <Tooltip title="停止前端等待；远程视频任务可能仍在运行">
                                            <Button size="small" icon={<Square className="size-3.5" />} onClick={() => cancel(task.id)}>
                                                取消
                                            </Button>
                                        </Tooltip>
                                    ) : task.status === "unknown" ? (
                                        <>
                                            {canCheck(task) ? (
                                                <Tooltip title="只查询原远端任务；不会创建新任务、不会生成新 ID、不会消耗额度">
                                                    <Button size="small" icon={<Search className="size-3.5" />} loading={busyAction === `${task.id}:check`} onClick={() => void checkRemote(task)}>
                                                        核对远端
                                                    </Button>
                                                </Tooltip>
                                            ) : null}
                                            {canResume(task) ? (
                                                <Tooltip title="继续等待原远端任务；不会创建新任务">
                                                    <Button size="small" loading={busyAction === `${task.id}:resume`} onClick={() => void resumeRemote(task)}>
                                                        续查任务
                                                    </Button>
                                                </Tooltip>
                                            ) : null}
                                            {canReleaseUnknown(task) ? (
                                                <Tooltip title="必须先按原远端 taskId 核对；释放会记录操作者、原 taskId、依据和时间">
                                                    <Button
                                                        size="small"
                                                        icon={<ShieldCheck className="size-3.5" />}
                                                        onClick={() => {
                                                            setReleaseTarget(task);
                                                            setReleaseEvidence("");
                                                            setReleaseConfirmed(false);
                                                        }}
                                                    >
                                                        核对后释放占位
                                                    </Button>
                                                </Tooltip>
                                            ) : null}
                                            {!videoHasRemote(task) ? <span className="studio-task-row__note">远端提交结果未知，且没有远端任务 ID；需要人工确认后才能决定下一步，不会自动重试。</span> : null}
                                            <Popconfirm
                                                title="创建全新任务？"
                                                description={videoHasRemote(task) ? "重新生成会创建新的远端任务并可能再次消耗额度；它不会复用原远端 ID，也不等于核对或续查。" : "这条任务没有远端 ID；重新生成会创建全新任务，请先人工确认。"}
                                                okText="确认，创建新任务"
                                                cancelText="取消"
                                                onConfirm={() => void regenerate(task, true)}
                                            >
                                                <Button size="small" danger icon={<RefreshCcw className="size-3.5" />} loading={busyAction === `${task.id}:regenerate`}>
                                                    重新生成
                                                </Button>
                                            </Popconfirm>
                                        </>
                                    ) : (
                                        <>
                                            {canResume(task) && task.status === "failed" ? (
                                                <Tooltip title="继续等待原远端任务；不会创建新任务">
                                                    <Button size="small" loading={busyAction === `${task.id}:resume`} onClick={() => void resumeRemote(task)}>
                                                        续查任务
                                                    </Button>
                                                </Tooltip>
                                            ) : null}
                                            <Popconfirm
                                                title={task.kind === "video" ? "创建全新视频任务？" : "重新执行这个任务？"}
                                                description={task.kind === "video" ? "重新生成会创建新的远端任务并可能再次消耗额度，不会复用原远端 ID。" : undefined}
                                                okText="确认"
                                                cancelText="取消"
                                                onConfirm={() => void regenerate(task)}
                                            >
                                                <Button size="small" icon={<RefreshCcw className="size-3.5" />} loading={busyAction === `${task.id}:regenerate`}>
                                                    {task.kind === "video" ? "重新生成" : "重新执行"}
                                                </Button>
                                            </Popconfirm>
                                        </>
                                    )}
                                    <Button size="small" type="text" onClick={() => setExpanded(active ? null : task.id)}>
                                        {active ? "收起" : "详情"}
                                    </Button>
                                    <Popconfirm title="删除这条任务记录？" onConfirm={() => remove(task.id)} okText="删除">
                                        <Button size="small" type="text" danger icon={<Trash2 className="size-3.5" />} />
                                    </Popconfirm>
                                </div>
                                {active ? (
                                    <div className="studio-task-row__details">
                                        {task.prompt ? (
                                            <label>
                                                <span>提交内容</span>
                                                <pre>{task.prompt}</pre>
                                            </label>
                                        ) : null}
                                        {task.params && Object.keys(task.params).length ? (
                                            <label>
                                                <span>实际参数</span>
                                                <pre>{JSON.stringify(task.params, null, 2)}</pre>
                                            </label>
                                        ) : null}
                                        {task.promptVersion || task.modelSnapshot ? (
                                            <label>
                                                <span>提交快照</span>
                                                <pre>{JSON.stringify({ promptVersion: task.promptVersion, model: task.modelSnapshot, submitState: task.submitState, submitStartedAt: task.submitStartedAt, submitConfirmedAt: task.submitConfirmedAt }, null, 2)}</pre>
                                            </label>
                                        ) : null}
                                        {task.remote ? (
                                            <label>
                                                <span>远端任务</span>
                                                <pre>{`${task.remote.provider} · ${task.remote.taskId}\n模型：${task.remote.model}`}</pre>
                                            </label>
                                        ) : null}
                                        {task.remoteCheck ? (
                                            <label>
                                                <span>最近核对</span>
                                                <pre>{`${task.remoteCheck.action === "check" ? "核对远端" : "续查任务"} · ${task.remoteCheck.checkedAt}\n远端状态：${task.remoteCheck.jobStatus}\n${task.remoteCheck.message}`}</pre>
                                            </label>
                                        ) : null}
                                        {task.reservationRelease ? (
                                            <label>
                                                <span>人工释放占位</span>
                                                <pre>{JSON.stringify({
                                                    释放时间: task.reservationRelease.releasedAt,
                                                    操作者: task.reservationRelease.releasedBy,
                                                    原任务: task.reservationRelease.originalTaskId,
                                                    远端任务: task.reservationRelease.remoteTaskId,
                                                    核对依据: task.reservationRelease.evidence,
                                                    来源: "人工核对",
                                                }, null, 2)}</pre>
                                            </label>
                                        ) : null}
                                        {task.cancelRequest ? (
                                            <label>
                                                <span>取消核验</span>
                                                <pre>{JSON.stringify({
                                                    取消请求时间: task.cancelRequest.requestedAt,
                                                    请求人: task.cancelRequest.requestedBy,
                                                    请求方式: task.cancelRequest.method === "local_abort" ? "本地停止等待" : task.cancelRequest.method,
                                                    远端已确认: task.cancelRequest.remoteConfirmed,
                                                    确认人: task.cancelRequest.confirmedBy,
                                                    确认时间: task.cancelRequest.confirmedAt,
                                                    确认方式: task.cancelRequest.confirmMethod === "manual" ? "用户人工核验" : task.cancelRequest.confirmMethod === "remote_api" ? "后端 API" : undefined,
                                                    说明: task.cancelRequest.note,
                                                }, null, 2)}</pre>
                                            </label>
                                        ) : null}
                                        {task.logs.length ? (
                                            <label>
                                                <span>执行日志</span>
                                                <pre>{task.logs.join("\n")}</pre>
                                            </label>
                                        ) : null}
                                    </div>
                                ) : null}
                            </article>
                        );
                    })}
                </div>
            )}
            <Modal
                title="核对后释放 unknown 占位"
                open={Boolean(releaseTarget)}
                okText="确认释放占位"
                cancelText="取消"
                okButtonProps={{
                    danger: true,
                    disabled: !releaseConfirmed || releaseEvidence.trim().length < (releaseTarget?.remote?.taskId ? 8 : 16) || busyAction === `${releaseTarget?.id}:release`,
                    loading: busyAction === `${releaseTarget?.id}:release`,
                }}
                onOk={() => void releaseUnknown()}
                onCancel={() => {
                    setReleaseTarget(null);
                    setReleaseEvidence("");
                    setReleaseConfirmed(false);
                }}
            >
                <div className="space-y-3">
                    <p className="text-sm opacity-80">
                        这不是“一键清理”。只有在你已按原远端 taskId 查询、确认远端确实不存在时才释放；释放后同一签名可以重新提交，可能再次消耗额度。
                    </p>
                    <label className="block text-sm">
                        <span className="mb-1 block opacity-70">原远端 taskId</span>
                        <Input value={releaseTarget?.remote?.taskId ?? "未记录（必须在依据中证明远端没有创建）"} readOnly />
                    </label>
                    <label className="block text-sm">
                        <span className="mb-1 block opacity-70">核对依据（有 taskId 至少 8 字；没有 taskId 至少 16 字，会写入任务审计）</span>
                        <Input.TextArea
                            value={releaseEvidence}
                            onChange={(event) => setReleaseEvidence(event.target.value)}
                            rows={3}
                            placeholder="例如：2026-11-29 按 taskId 调用 getJob，返回 404 / 无记录；Bridge 日志无该 job"
                        />
                    </label>
                    <Checkbox checked={releaseConfirmed} onChange={(event) => setReleaseConfirmed(event.target.checked)}>
                        我已核对原远端 taskId，确认远端没有该任务；理解释放后重新提交可能再次消耗额度
                    </Checkbox>
                </div>
            </Modal>
        </Drawer>
    );
}
