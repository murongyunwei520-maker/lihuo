// Stage 4F：第五步入口门禁页面。
// 未通过第四步最终验收时，视频 / 声音工作区不渲染生成入口，只显示阻塞原因和返回路径。

import { Button } from "antd";
import { ArrowLeft, ArrowRight, ShieldAlert } from "lucide-react";

import type { StudioEpisode, StudioProject } from "@/types/studio";
import type { StudioStoryboardHandoffGate } from "@/types/studio-production";

export function Stage4VideoHandoffGate({
    project,
    episode,
    gate,
    onGoReview,
    onGoStoryboard,
}: {
    project: StudioProject;
    episode: StudioEpisode;
    gate: StudioStoryboardHandoffGate;
    onGoReview: () => void;
    onGoStoryboard: () => void;
}) {
    const status = gate.finalStatus;
    const stale = gate.status === "stale";
    return (
        <div className="stage4f-gate">
            <div className="stage4f-gate__card">
                <div className="stage4f-gate__icon"><ShieldAlert className="size-7" /></div>
                <span className="stage4-kicker">05 · VIDEO GENERATION LOCKED</span>
                <h1>{stale ? "正式交接已过期" : "第五步生成入口未打开"}</h1>
                <p>
                    {stale
                        ? "正式分镜、审核、预览、资产或交接后生成输入已经变化，旧交接不能继续创建新任务。请回到第四步重新完成最终验收并确认交接。"
                        : "第四步的正式分镜、严格审核、预览绑定或交接对象没有全部通过。门禁不会静默跳过，也不会在未确认交接时提交任何真实视频任务。"}
                </p>
                <div className="stage4f-gate__meta">
                    <span>{project.title} · {episode.title}</span>
                    {status ? <span>正式 v{status.storyboardVersion} · 已通过 {status.counts.approved}/{status.counts.total}</span> : null}
                    {gate.handoff ? <span>交接 v{gate.handoff.storyboardVersion}</span> : <span>尚未确认交接</span>}
                </div>
                <div className="stage4f-gate__reasons">
                    {gate.reasons.slice(0, 6).map((reason) => <span key={reason}>{reason}</span>)}
                    {gate.reasons.length > 6 ? <span>另有 {gate.reasons.length - 6} 项阻塞</span> : null}
                </div>
                <div className="stage4f-gate__actions">
                    <Button onClick={onGoStoryboard} icon={<ArrowLeft className="size-3.5" />}>返回分镜设计</Button>
                    <Button type="primary" onClick={onGoReview} icon={<ArrowRight className="size-3.5" />}>去第四步完成交接</Button>
                </div>
                <small>这一步不会调用视频模型，也不会修改正式分镜。</small>
            </div>
        </div>
    );
}
