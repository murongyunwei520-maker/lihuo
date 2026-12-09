import { useEffect, useState } from "react";
import { RotateCcw, X } from "lucide-react";

import { cancelTask, listTasks, retryTask, ServerApiError, type CloudTask } from "@/services/api/lihuo-server";
import { useThemeStore } from "@/stores/use-theme-store";
import { canvasThemes } from "@/lib/canvas-theme";

const TYPE_LABEL: Record<string, string> = { video: "视频", image: "图片", audio: "音频", text: "文本" };
const STATUS_LABEL: Record<string, string> = {
    queued: "排队中",
    running: "生成中",
    cancel_requested: "取消中",
    succeeded: "已完成",
    failed: "失败",
    canceled: "已取消",
};

/** 统一任务中心（云端任务）：类型 / 模型 / 状态 / 失败原因 / 关联资产 / 取消 / 重试。数据来自 /api/tasks。 */
export function CloudTaskCenter() {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [tasks, setTasks] = useState<CloudTask[]>([]);
    const [error, setError] = useState("");
    const [busy, setBusy] = useState<string | null>(null);

    useEffect(() => {
        let alive = true;
        const load = async () => {
            try {
                const res = await listTasks({ limit: 30 });
                if (alive) {
                    setTasks(res.items);
                    setError("");
                }
            } catch (e) {
                // 未登录 / 后端未启动时给出明确提示，不打断画布使用
                if (alive) setError(e instanceof ServerApiError && e.code === "unauthenticated" ? "登录后查看云端任务" : "业务后端未连接");
            }
        };
        void load();
        const timer = window.setInterval(() => void load(), 5000);
        return () => {
            alive = false;
            window.clearInterval(timer);
        };
    }, []);

    const act = async (task: CloudTask, kind: "cancel" | "retry") => {
        setBusy(task.id);
        try {
            if (kind === "cancel") await cancelTask(task.id);
            else await retryTask(task.id);
        } catch (e) {
            setError(e instanceof Error ? e.message : "操作失败");
        } finally {
            setBusy(null);
        }
    };

    const running = tasks.filter((t) => t.status === "running" || t.status === "queued").length;

    return (
        <div className="px-2 pb-1.5">
            {error ? <p className="px-1.5 py-1 text-[11px] text-red-500">{error}</p> : null}
            {!tasks.length && !error ? <p className="py-2 text-center text-[11px] opacity-50">还没有云端任务</p> : null}
            {tasks.map((task) => {
                const active = task.status === "running" || task.status === "queued";
                const retryable = task.status === "failed" || task.status === "canceled";
                return (
                    <div key={task.id} data-canvas-no-zoom className="flex items-center gap-2 rounded px-1.5 py-1 text-[11px] hover:bg-black/[0.03] dark:hover:bg-white/[0.04]" style={{ color: theme.node.text }}>
                        <span className="w-8 shrink-0 opacity-60">{TYPE_LABEL[task.type] ?? task.type}</span>
                        <span className="w-14 shrink-0 font-medium" style={{ color: task.status === "failed" ? "#d93025" : task.status === "succeeded" ? "#1f9d55" : theme.toolbar.activeText }}>
                            {STATUS_LABEL[task.status] ?? task.status}
                        </span>
                        <span className="min-w-0 flex-1 truncate opacity-70">{task.model}</span>
                        <span className="max-w-[40%] shrink-0 truncate opacity-60" title={task.errorCode ?? ""}>
                            {task.errorCode ?? (task.assetId ? `资产 ${task.assetId.slice(0, 8)}…` : "")}
                        </span>
                        {active ? (
                            <button type="button" title="取消任务" className="cursor-pointer opacity-60 hover:opacity-100" onClick={() => void act(task, "cancel")} disabled={busy === task.id}>
                                <X className="size-3.5" />
                            </button>
                        ) : null}
                        {retryable ? (
                            <button type="button" title="按原参数重新提交" className="cursor-pointer opacity-60 hover:opacity-100" onClick={() => void act(task, "retry")} disabled={busy === task.id}>
                                <RotateCcw className="size-3.5" />
                            </button>
                        ) : null}
                    </div>
                );
            })}
            {running ? <p className="px-1.5 pt-0.5 text-[10px] opacity-50">{running} 个任务进行中，每 5 秒刷新</p> : null}
        </div>
    );
}
