import { useEffect, useState } from "react";
import { ChevronDown, ListChecks } from "lucide-react";

import { CloudTaskCenter } from "./cloud-task-center";

import { listJobs, type DoubaoJob } from "@/services/api/doubao-bridge";
import { useCanvasLayoutStore } from "@/stores/use-canvas-layout-store";

// 阶段文案：直接告诉用户卡在哪一步（生成中 / 下载 / 回填）
const STAGE_LABEL: Record<string, string> = {
    queued: "排队中",
    starting_browser: "启动浏览器",
    submitting: "提交中",
    generating: "豆包生成中",
    downloading: "下载产物",
    collecting: "整理产物",
    returning: "回填画布",
    succeeded: "已完成",
    failed: "失败",
};

const STATUS_STYLE: Record<string, string> = {
    succeeded: "text-emerald-500",
    failed: "text-red-500",
    running: "text-amber-500",
    queued: "text-slate-400",
};

// 底部任务栏：所有豆包生成任务的统一队列与结果。
export function CanvasTaskBar() {
    const open = useCanvasLayoutStore((state) => state.taskBarOpen);
    const setTaskBarOpen = useCanvasLayoutStore((state) => state.setTaskBarOpen);
    const [jobs, setJobs] = useState<DoubaoJob[]>([]);
    const [error, setError] = useState("");
    const [tab, setTab] = useState<"bridge" | "cloud">("bridge");

    useEffect(() => {
        let alive = true;
        const load = async () => {
            try {
                const next = await listJobs(10);
                if (alive) {
                    setJobs(next);
                    setError("");
                }
            } catch {
                if (alive) setError("桥接未运行");
            }
        };
        void load();
        const timer = window.setInterval(() => void load(), 5000);
        return () => {
            alive = false;
            window.clearInterval(timer);
        };
    }, []);

    const running = jobs.filter((job) => job.status === "running" || job.status === "queued").length;

    if (!open) {
        return (
            <button
                type="button"
                data-canvas-no-zoom
                onClick={() => setTaskBarOpen(true)}
                className="absolute bottom-5 right-5 z-[95] flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-black/10 bg-white/90 px-3 text-[11px] shadow-lg backdrop-blur transition hover:bg-white dark:border-white/15 dark:bg-[#1b1b1f]/90 dark:hover:bg-[#24242a]"
                title="展开任务中心"
            >
                <ListChecks className="size-3.5 text-[#6b57a8] dark:text-[#c4b8ef]" />
                <span className="font-medium">任务中心</span>
                <span className="text-slate-400 dark:text-white/35">{jobs.length} 条{running ? ` · ${running} 进行中` : ""}</span>
                {error ? <span className="text-red-500">{error}</span> : null}
            </button>
        );
    }

    return (
        <section className="relative shrink-0 border-t border-black/5 dark:border-white/10">
            <button type="button" onClick={() => setTaskBarOpen(false)} className="flex h-8 w-full cursor-pointer items-center gap-2 px-3 text-[11px]">
                <ListChecks className="size-3.5 text-[#6b57a8] dark:text-[#c4b8ef]" />
                <span className="font-medium">任务中心</span>
                <span className="text-slate-400 dark:text-white/30">{jobs.length} 条{running ? ` · ${running} 进行中` : ""}</span>
                {error ? <span className="text-red-500">{error}</span> : null}
                <ChevronDown className="ml-auto size-3.5 text-slate-400" />
            </button>
            <div className="flex gap-2 border-b border-black/5 px-3 pb-1 dark:border-white/10">
                <button type="button" className="cursor-pointer text-[11px] opacity-70 hover:opacity-100" style={tab === "bridge" ? { fontWeight: 600, opacity: 1 } : undefined} onClick={() => setTab("bridge")}>本地豆包</button>
                <button type="button" className="cursor-pointer text-[11px] opacity-70 hover:opacity-100" style={tab === "cloud" ? { fontWeight: 600, opacity: 1 } : undefined} onClick={() => setTab("cloud")}>云端任务</button>
            </div>
            {tab === "cloud" ? <div className="max-h-[132px] overflow-y-auto"><CloudTaskCenter /></div> : <div className="max-h-[132px] space-y-0.5 overflow-y-auto px-2 pb-1.5">
                {!jobs.length ? <p className="py-2 text-center text-[11px] text-slate-400 dark:text-white/30">还没有任务</p> : null}
                {jobs.map((job) => (
                    <div key={job.id} className="flex items-center gap-2 rounded px-1.5 py-1 text-[11px] hover:bg-black/[0.03] dark:hover:bg-white/[0.04]">
                        <span className={`w-16 shrink-0 font-medium ${STATUS_STYLE[job.status] || ""}`}>{STAGE_LABEL[job.stage || ""] || job.status}</span>
                        <span className="w-20 shrink-0 truncate text-slate-500 dark:text-white/45">{job.accountName}</span>
                        <span className="min-w-0 flex-1 truncate">{job.prompt}</span>
                        <span className="w-24 shrink-0 truncate text-right text-slate-400 dark:text-white/30">{job.progress || (job.files.length ? `${job.files.length} 个文件` : "—")}</span>
                    </div>
                ))}
            </div>}
        </section>
    );
}
