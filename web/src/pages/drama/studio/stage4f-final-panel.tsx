// Stage 4F：第四步最终验收面板。
// 只展示当前状态与交接清单；确认动作会再次在 IndexedDB 事务内校验，不能绕过门禁。

import { useMemo, useState } from "react";
import { App, Button, Modal } from "antd";
import { ArrowRight, Boxes, CheckCircle2, CircleAlert, Clock3, Image, ListChecks, ShieldAlert, ShieldCheck } from "lucide-react";

import type { StudioEpisode, StudioProject } from "@/types/studio";
import type { StudioStoryboardFinalStatus, StudioStoryboardHandoff, StudioStoryboardHandoffCheck } from "@/types/studio-production";
import { buildStoryboardFinalStatus, buildStoryboardHandoff, buildStoryboardHandoffGate } from "@/lib/studio/stage4f-handoff";
import { confirmStoryboardHandoff } from "@/lib/studio/stage4f-actions";
import { STORYBOARD_REVIEW_STATUS_LABEL, type StudioStoryboardReviewAnalysis } from "@/lib/studio/review-engine";
import { durationText } from "./review-shared";

function checkTone(check: StudioStoryboardHandoffCheck) {
    if (check.blocking) return "is-blocking";
    if (check.severity === "warning") return "is-warning";
    if (check.severity === "info") return "is-info";
    return "is-ok";
}

function StatusPill({ status }: { status: StudioStoryboardFinalStatus["status"] }) {
    return status === "ready" ? <span className="stage4f-status is-ready">可交接</span> : <span className="stage4f-status is-blocked">未就绪</span>;
}

function Count({ label, value, tone }: { label: string; value: number | string; tone?: string }) {
    return (
        <div className={`stage4f-count ${tone ? `is-${tone}` : ""}`}>
            <span>{label}</span>
            <strong>{value}</strong>
        </div>
    );
}

function CheckRow({ check }: { check: StudioStoryboardHandoffCheck }) {
    return (
        <div className={`stage4f-check ${checkTone(check)}`}>
            {check.blocking ? <ShieldAlert className="size-4" /> : check.severity === "info" ? <CheckCircle2 className="size-4" /> : <CircleAlert className="size-4" />}
            <div>
                <strong>{check.label}{check.blocking ? " · 阻塞" : ""}</strong>
                <span>{check.message}</span>
            </div>
        </div>
    );
}

function HandoffModal({
    open,
    onClose,
    project,
    episode,
    finalStatus,
    handoff,
    unsavedReason,
    onGoVideo,
    onGoStoryboard,
}: {
    open: boolean;
    onClose: () => void;
    project: StudioProject;
    episode: StudioEpisode;
    finalStatus: StudioStoryboardFinalStatus;
    handoff?: StudioStoryboardHandoff;
    unsavedReason?: string;
    onGoVideo: () => void;
    onGoStoryboard: () => void;
}) {
    const { message } = App.useApp();
    const [loading, setLoading] = useState(false);

    const confirm = async () => {
        if (finalStatus.status !== "ready") return;
        setLoading(true);
        try {
            const result = await confirmStoryboardHandoff({
                projectId: project.id,
                episodeId: episode.id,
                unsavedReason,
            });
            if (!result.ok) {
                message.error(result.error || "交接未保存");
                return;
            }
            message.success(`已确认交接：正式 v${result.handoff?.storyboardVersion}，第五步门禁已打开`);
            onClose();
            onGoVideo();
        } finally {
            setLoading(false);
        }
    };

    return (
        <Modal
            open={open}
            onCancel={onClose}
            width={880}
            title={`第四步最终验收 · ${episode.title}`}
            footer={
                <div className="stage4f-modal-footer">
                    <Button onClick={onGoStoryboard}>返回分镜修改</Button>
                    <Button type="primary" icon={<ArrowRight className="size-3.5" />} loading={loading} disabled={finalStatus.status !== "ready"} onClick={() => void confirm()}>
                        确认交接并进入第五步
                    </Button>
                </div>
            }
        >
            <div className="stage4f-modal">
                <div className="stage4f-modal__hero">
                    <div>
                        <span className="stage4-kicker">04F · FINAL ACCEPTANCE & HANDOFF</span>
                        <h2>最终验收状态 <StatusPill status={finalStatus.status} /></h2>
                        <p>确认后会保存显式交接对象；不会提交视频任务，也不会调用视频模型。</p>
                    </div>
                    <div className="stage4f-modal__version">
                        <span>正式分镜</span>
                        <strong>v{finalStatus.storyboardVersion}</strong>
                        <small>{finalStatus.storyboardSnapshotId || "缺少 formal 快照"}</small>
                    </div>
                </div>

                <div className="stage4f-modal__counts">
                    <Count label="已通过" value={`${finalStatus.counts.approved}/${finalStatus.counts.total}`} tone="ok" />
                    <Count label="待审核" value={finalStatus.counts.pending} tone="pending" />
                    <Count label="待重新审核" value={finalStatus.counts.stale} tone="warning" />
                    <Count label="Error / Warning" value={`${finalStatus.counts.errors} / ${finalStatus.counts.warnings}`} tone={finalStatus.counts.errors || finalStatus.counts.warnings ? "warning" : "ok"} />
                    <Count label="当前预览" value={`${finalStatus.previews.current}/${finalStatus.counts.total}`} />
                    <Count label="连续性" value={finalStatus.checks.some((check) => check.code === "continuity_current") ? "当前版本" : "缺失"} tone={finalStatus.checks.some((check) => check.code === "continuity_current") ? "ok" : "warning"} />
                    <Count label="可生成镜头" value={`${finalStatus.generation.readyShots}/${finalStatus.counts.total}`} tone={finalStatus.generation.blockedShots ? "warning" : "ok"} />
                </div>

                <section className="stage4f-modal__section">
                    <header><ListChecks className="size-4" /><strong>交接前检查</strong><small>{finalStatus.checks.filter((check) => check.blocking).length} 项阻塞</small></header>
                    <div className="stage4f-checks">
                        {finalStatus.checks.map((check) => <CheckRow key={check.code} check={check} />)}
                    </div>
                </section>

                <section className="stage4f-modal__section">
                    <header><Image className="size-4" /><strong>镜头与预览</strong><small>{handoff?.shots.length ?? finalStatus.counts.total} 镜 · 交接对象携带全部生产字段</small></header>
                    <div className="stage4f-table-wrap">
                        <table className="stage4f-table">
                            <thead><tr><th>镜</th><th>场景</th><th>时长</th><th>审核</th><th>预览</th><th>资产引用</th></tr></thead>
                            <tbody>
                                {(handoff?.shots ?? []).map((shot) => (
                                    <tr key={shot.shotId}>
                                        <td><b>{String(shot.shotNumber).padStart(2, "0")}</b></td>
                                        <td>{shot.sceneTitle || shot.sceneId}</td>
                                        <td>{durationText(Number(shot.duration) || 0)}</td>
                                        <td><span className={`stage4f-status is-${shot.reviewStatus}`}>{STORYBOARD_REVIEW_STATUS_LABEL[shot.reviewStatus]}</span></td>
                                        <td>{shot.preview ? `v${shot.preview.storyboardVersion} · ${shot.preview.kind}` : "无当前预览"}</td>
                                        <td>{(shot.outfitBindings?.length ?? 0) + (shot.propBindings?.length ?? 0)} 项</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                        {!handoff?.shots.length ? <div className="stage4b-muted">没有可交接的镜头。</div> : null}
                    </div>
                </section>

                <section className="stage4f-modal__section stage4f-modal__grid">
                    <div>
                        <header><Boxes className="size-4" /><strong>场景 / 镜头组 / 资产</strong></header>
                        <div className="stage4f-list">
                            <span>{handoff?.scenes.length ?? 0} 个场景</span>
                            <span>{handoff?.groups.length ?? 0} 个镜头组</span>
                            <span>{handoff?.assets.length ?? 0} 个资产引用</span>
                            {handoff?.assets.slice(0, 6).map((asset) => <span key={asset.assetId}>{asset.kind} · {asset.name}</span>)}
                        </div>
                    </div>
                    <div>
                        <header><Clock3 className="size-4" /><strong>连续性结果</strong></header>
                        <div className="stage4f-list">
                            {handoff?.continuity.latestRun ? (
                                <>
                                    <span>当前 v{handoff.continuity.latestRun.storyboardVersion} · 检查 {handoff.continuity.latestRun.checkedPairs} 对</span>
                                    <span>Error {handoff.continuity.latestRun.counts.error} / Warning {handoff.continuity.latestRun.counts.warning}</span>
                                </>
                            ) : <span>没有当前版本的连续性结果</span>}
                            {handoff?.continuity.openIssues.slice(0, 3).map((issue) => <span key={issue.id}>{issue.message}</span>)}
                        </div>
                    </div>
                </section>

                {finalStatus.generation.blocks.length ? (
                    <section className="stage4f-modal__section">
                        <header><CircleAlert className="size-4" /><strong>逐镜生成条件</strong><small>进入第五步后仍会逐镜拦下</small></header>
                        <div className="stage4f-list">
                            {finalStatus.generation.blocks.map((block) => <span key={block.shotId}>镜 {block.shotNumber} · {block.reasons.join(" / ")}</span>)}
                        </div>
                    </section>
                ) : null}

                <div className="stage4f-modal__note">
                    交接对象会携带正式版本、formal 快照、严格审核状态、全部镜头生产字段、场景 / 镜头组、资产正式引用、连续性结果与当前预览引用。正式分镜、审核或资产发生变化后，第五步门禁会失配并要求重新交接。
                </div>
            </div>
        </Modal>
    );
}

export function Stage4FinalPanel({
    project,
    episode,
    analysis,
    unsavedReason,
    onGoVideo,
    onGoStoryboard,
}: {
    project: StudioProject;
    episode: StudioEpisode;
    analysis?: StudioStoryboardReviewAnalysis;
    unsavedReason?: string;
    onGoVideo: () => void;
    onGoStoryboard: () => void;
}) {
    const [open, setOpen] = useState(false);
    const finalStatus = useMemo(() => buildStoryboardFinalStatus({ project, episode, analysis, unsavedReason }), [project, episode, analysis, unsavedReason]);
    const handoff = useMemo(() => buildStoryboardHandoff({ project, episode, analysis, unsavedReason }), [project, episode, analysis, unsavedReason]);
    const gate = useMemo(() => buildStoryboardHandoffGate({ project, episode, unsavedReason }), [project, episode, unsavedReason]);
    const existing = episode.production?.storyboardHandoff;
    const blockers = finalStatus.checks.filter((check) => check.blocking);
    const staleHandoff = existing && (existing.storyboardVersion !== finalStatus.storyboardVersion || existing.contentHash !== finalStatus.contentHash || gate.status !== "ready");
    const stateLabel = gate.status === "ready" ? `已交接 v${existing?.storyboardVersion}` : staleHandoff ? "交接已过期" : finalStatus.status === "ready" ? "可交接" : "未就绪";

    return (
        <div className={`stage4f-panel is-${gate.status === "ready" ? "ready" : finalStatus.status === "ready" ? "pending" : "blocked"}`}>
            <div className="stage4f-panel__main">
                <div className="stage4f-panel__icon">{gate.status === "ready" ? <ShieldCheck className="size-5" /> : <ShieldAlert className="size-5" />}</div>
                <div className="stage4f-panel__copy">
                    <span className="stage4-kicker">04F · FINAL ACCEPTANCE</span>
                    <h3>第四步最终验收 <span className={`stage4f-status ${gate.status === "ready" ? "is-ready" : finalStatus.status === "ready" ? "is-pending" : "is-blocked"}`}>{stateLabel}</span></h3>
                    <p>
                        正式 v{finalStatus.storyboardVersion} · 已通过 {finalStatus.counts.approved}/{finalStatus.counts.total} · 当前预览 {finalStatus.previews.current}/{finalStatus.counts.total}
                        {finalStatus.counts.errors || finalStatus.counts.warnings ? ` · Error ${finalStatus.counts.errors} / Warning ${finalStatus.counts.warnings}` : ""}
                        {existing && existing.storyboardVersion !== finalStatus.storyboardVersion ? ` · 上次交接 v${existing.storyboardVersion}` : ""}
                    </p>
                    {blockers.length ? (
                        <div className="stage4f-panel__blockers">
                            {blockers.slice(0, 3).map((check) => <span key={check.code}>{check.message}</span>)}
                            {blockers.length > 3 ? <span>另有 {blockers.length - 3} 项阻塞</span> : null}
                        </div>
                    ) : (
                        <div className="stage4f-panel__ok"><CheckCircle2 className="size-3.5" /> 交接前检查通过；确认后才会打开第五步生成入口。</div>
                    )}
                </div>
            </div>
            <div className="stage4f-panel__actions">
                <Button onClick={() => setOpen(true)} icon={<ListChecks className="size-3.5" />}>查看交接清单</Button>
                <Button type="primary" icon={<ArrowRight className="size-3.5" />} disabled={finalStatus.status !== "ready"} onClick={() => setOpen(true)}>
                    最终验收
                </Button>
            </div>
            <HandoffModal
                open={open}
                onClose={() => setOpen(false)}
                project={project}
                episode={episode}
                finalStatus={finalStatus}
                handoff={handoff}
                unsavedReason={unsavedReason}
                onGoVideo={onGoVideo}
                onGoStoryboard={onGoStoryboard}
            />
        </div>
    );
}
