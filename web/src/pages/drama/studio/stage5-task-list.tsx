import { useState } from "react";
import { App, Button } from "antd";
import { Clock3, ExternalLink, Film, AudioLines, Search } from "lucide-react";

import { checkRemoteStudioTask } from "@/lib/studio/actions";
import { useStudioTasks } from "@/stores/use-studio-tasks";
import type { StudioEpisode, StudioProject, StudioTask, StudioTaskKind } from "@/types/studio";
import { stage5TaskBoundaryNote } from "@/lib/studio/stage5-workbench";

import { StudioMediaPreview, StudioStatus } from "./ui";

// 第五步任务列表：读取 useStudioTasks 的真实记录。
// 唯一的写操作是「核对远端」：只查询 unknown 任务的原有远端 ID，绝不创建新任务。

function taskKindLabel(kind: StudioTaskKind) {
    if (kind === "video") return "视频";
    if (kind === "audio") return "声音";
    return kind;
}

function taskTime(value: string | undefined) {
    if (!value) return "—";
    return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

function taskScope(task: StudioTask, episode: StudioEpisode | undefined) {
    if (task.shotId) {
        const shot = episode?.shots.find((item) => item.id === task.shotId);
        return shot ? `镜 ${shot.no}` : `镜头 ${task.shotId}`;
    }
    if (task.params?.scope) return String(task.params.scope);
    return task.label || "项目级";
}

function taskParamSummary(task: StudioTask) {
    const params = task.params ?? {};
    const entries = Object.entries(params)
        .filter(([key, value]) => key !== "prompt" && value !== undefined && value !== null && value !== "" && typeof value !== "object")
        .slice(0, 5)
        .map(([key, value]) => `${key}=${String(value)}`);
    return entries.length ? entries.join(" · ") : "未记录参数";
}

export function Stage5TaskList({
    project,
    episodeId,
    kinds,
}: {
    project: StudioProject;
    episodeId?: string;
    kinds: StudioTaskKind[];
}) {
    const hydrated = useStudioTasks((state) => state.hydrated);
    const tasks = useStudioTasks((state) => state.tasks);
    const { message } = App.useApp();
    const [checking, setChecking] = useState<string | null>(null);
    const filtered = tasks.filter((task) => task.projectId === project.id && kinds.includes(task.kind) && (!episodeId || task.episodeId === episodeId));
    const episodeOf = (task: StudioTask) => project.episodes.find((item) => item.id === task.episodeId);
    const checkRemote = async (task: StudioTask) => {
        setChecking(task.id);
        message.loading({ content: "正在核对原远端任务…", key: `stage5-check-${task.id}` });
        const result = await checkRemoteStudioTask(task.id);
        if (result.status === "running") message.info({ content: result.outcome?.message ?? "远端仍在运行，已更新为 running", key: `stage5-check-${task.id}` });
        else if (result.status === "failed") message.warning({ content: result.error ?? "远端任务失败，已更新", key: `stage5-check-${task.id}` });
        else if (result.ok) message.success({ content: result.outcome?.message ?? "核对完成，原任务已更新", key: `stage5-check-${task.id}` });
        else message.warning({ content: result.error ?? "无法确认，保持 unknown", key: `stage5-check-${task.id}` });
        setChecking(null);
    };
    return (
        <div className="stage5-task-list">
            <div className="stage5-task-list__head">
                <div>
                    <strong>任务记录</strong>
                    <span>{filtered.length} 条 · 人工核对 · 不创建新任务</span>
                </div>
                <span className="stage5-task-list__hint"><Clock3 className="size-3.5" /> 状态来自本地任务存储</span>
            </div>
            {!hydrated ? <div className="stage5-task-empty">正在读取本地任务记录…</div> : null}
            {hydrated && !filtered.length ? <div className="stage5-task-empty">还没有本项目的视频 / 声音任务。预检不会写入任务记录。</div> : null}
            {filtered.map((task) => {
                const boundary = stage5TaskBoundaryNote({ status: task.status, hasRemote: Boolean(task.remote), remoteConfirmed: task.cancelRequest?.remoteConfirmed, cancelMethod: task.cancelRequest?.method });
                const canCheck = task.kind === "video" && task.status === "unknown" && Boolean(task.remote?.taskId) && task.remote?.provider === "doubao";
                const episode = episodeOf(task);
                return (
                    <details key={task.id} className="stage5-task-row">
                        <summary>
                            <span className="stage5-task-row__kind">{task.kind === "video" ? <Film className="size-3.5" /> : <AudioLines className="size-3.5" />}{taskKindLabel(task.kind)}</span>
                            <span className="stage5-task-row__label">{task.label}</span>
                            <span>{episode ? `第 ${episode.no} 集` : "项目"}</span>
                            <span>{taskScope(task, episode)}</span>
                            <span className="stage5-task-row__model">{task.model || "—"}</span>
                            <span>{taskTime(task.createdAt)}</span>
                            <StudioStatus status={task.status} />
                        </summary>
                        <div className="stage5-task-row__body">
                            <div className="stage5-task-meta">
                                <span>任务 ID：{task.id}</span>
                                <span>项目：{project.title}</span>
                                <span>集数：{episode ? `${episode.no} · ${episode.title}` : "未绑定分集"}</span>
                                <span>镜头范围：{taskScope(task, episode)}</span>
                                <span>模型：{task.model || "—"}</span>
                                <span>参数摘要：{taskParamSummary(task)}</span>
                                <span>账号：{task.accountName || "—"}</span>
                                <span>提交状态：{task.submitState || "—"}</span>
                                {task.status === "running" || task.status === "submitting" || task.status === "cancelling" ? <span>进度：{typeof task.progress === "number" ? `${task.progress}%` : "—"}</span> : null}
                                {task.remote ? <span>远端任务：{task.remote.provider} · {task.remote.taskId}</span> : null}
                                {task.remoteCheck ? <span>最近核对：{task.remoteCheck.action === "check" ? "核对远端" : "续查任务"} · {task.remoteCheck.jobStatus} · {task.remoteCheck.checkedAt}</span> : null}
                                {task.outputKey ? <span>结果引用：{task.outputKey}</span> : null}
                            </div>
                            {task.note ? <p className="stage5-task-boundary">导入 / 结果状态：{task.note}</p> : null}
                            {task.error ? <p className="stage5-task-error">失败 / 中断原因：{task.error}</p> : null}
                            {boundary ? <p className="stage5-task-boundary">{boundary}</p> : null}
                            {task.outputKey ? (
                                <div className="stage5-task-result">
                                    <StudioMediaPreview storageKey={task.outputKey} kind={task.kind === "video" ? "video" : "audio"} controls />
                                </div>
                            ) : null}
                            <div className="stage5-task-foot">
                                {canCheck ? (
                                    <Button size="small" type="text" icon={<Search className="size-3.5" />} loading={checking === task.id} onClick={() => void checkRemote(task)}>
                                        核对远端
                                    </Button>
                                ) : null}
                                <span><ExternalLink className="size-3.5" /> 核对只查询原远端 ID；续查 / 重新生成请到任务中心，那里不会自动重试。</span>
                            </div>
                        </div>
                    </details>
                );
            })}
        </div>
    );
}
