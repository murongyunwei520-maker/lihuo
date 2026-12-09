import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, CircleHelp, Film, Loader2, RefreshCcw, ShieldCheck, XCircle } from "lucide-react";
import { Alert, App, Button, Checkbox, Input, InputNumber, Modal, Segmented, Select, Switch, Tag } from "antd";

import { buildShotVideoPrompt } from "@/lib/studio/prompt";
import { runStage5VideoBatch } from "@/lib/studio/actions";
import { buildStage5VideoProductionPlan, stage5VideoProductionParams, stage5VideoProductionSummary } from "@/lib/studio/stage5-production";
import { effectiveProjectConfig, projectModelOption } from "@/lib/studio/model-profile";
import {
    STAGE5_FORMAL_GENERATION_ENABLED,
    STAGE5_HANDOFF_FROZEN_NOTE,
    runStage5VideoPreflight,
    stage5FrozenConfigChanges,
    stage5HandoffForEpisode,
    stage5ModelMeta,
    stage5ScopeEpisodes,
    stage5ScopeLabel,
    stage5ScopeTargets,
    stage5ShotPreviewKey,
    stage5VideoEffectiveParamValues,
    stage5VideoParamFields,
    stage5VideoPreviewPlan,
    type Stage5Check,
    type Stage5ParamField,
    type Stage5ParamValue,
    type Stage5Preflight,
    type Stage5Scope,
} from "@/lib/studio/stage5-workbench";
import { supportsLastFrame } from "@/lib/studio/video-plan";
import { listAccounts, type DoubaoAccount } from "@/services/api/doubao-bridge";
import { resolveStudioMediaUrl } from "../use-media-urls";
import { useConfigStore } from "@/stores/use-config-store";
import { useStudioStore } from "@/stores/use-studio-store";
import type { StudioEpisode, StudioProject, StudioTaskKind } from "@/types/studio";
import type { StudioStoryboardHandoffGate } from "@/types/studio-production";

import { Stage5TaskList } from "./stage5-task-list";
import { StudioEmpty, StudioField, StudioMediaPreview, StudioModelSelect, StudioStat, StudioStatus } from "./ui";

const SCOPE_OPTIONS: { label: string; value: Stage5Scope }[] = [
    { label: "单镜头", value: "shot" },
    { label: "选中镜头", value: "selected" },
    { label: "整集", value: "episode" },
    { label: "选中集", value: "episodes" },
    { label: "全剧", value: "series" },
];

const VIDEO_TASK_KINDS: StudioTaskKind[] = ["video"];

function preflightTone(status: Stage5Check["status"]) {
    if (status === "pass") return { className: "is-pass", icon: <CheckCircle2 className="size-4" /> };
    if (status === "block") return { className: "is-block", icon: <XCircle className="size-4" /> };
    if (status === "unknown") return { className: "is-unknown", icon: <CircleHelp className="size-4" /> };
    return { className: "is-warn", icon: <AlertTriangle className="size-4" /> };
}

function PreflightCheckRow({ check }: { check: Stage5Check }) {
    const tone = preflightTone(check.status);
    return (
        <div className={`stage5-check ${tone.className}`}>
            <span className="stage5-check__icon">{tone.icon}</span>
            <div>
                <strong>{check.label}</strong>
                <p>{check.message}</p>
            </div>
        </div>
    );
}

function ParamControl({ field, value, disabled, onChange }: { field: Stage5ParamField; value: Stage5ParamValue; disabled?: boolean; onChange: (value: Stage5ParamValue) => void }) {
    if (field.type === "select") {
        return <Select disabled={disabled} value={String(value)} options={field.options} onChange={(next) => onChange(next)} />;
    }
    if (field.type === "number" || field.type === "slider") {
        return <InputNumber disabled={disabled} value={Number(value)} min={field.min} max={field.max} step={field.step ?? 1} onChange={(next) => onChange(Number(next ?? field.defaultValue))} style={{ width: "100%" }} />;
    }
    if (field.type === "boolean") {
        return <Switch disabled={disabled} checked={Boolean(value)} onChange={(next) => onChange(next)} />;
    }
    return <Input.TextArea disabled={disabled} rows={2} value={String(value ?? "")} onChange={(event) => onChange(event.target.value)} />;
}

function loginLabel(account: DoubaoAccount | undefined, hasAccount: boolean, builtin: boolean) {
    if (!builtin) return "渠道凭证";
    if (!hasAccount) return "未绑定";
    if (account?.state.loggedIn === true) return "已登录";
    if (account?.state.loggedIn === false) return "未登录";
    return "登录未知";
}

function quotaLabel(account: DoubaoAccount | undefined, hasAccount: boolean, builtin: boolean) {
    if (!builtin) return "渠道结算";
    if (!hasAccount) return "未绑定";
    const blocks = [...(account?.state.quotaBlocks ?? []), ...(account?.state.quotaBlock ? [account.state.quotaBlock] : [])];
    if (blocks.some((item) => /video|视频/i.test(item.capability ?? ""))) return "额度受限";
    return "额度未知";
}

export function StudioVideoWorkspace({
    project,
    episode,
    gate,
    unsavedReason,
    onGoWorkspace,
    onGoReview,
    onGoStoryboard,
}: {
    project: StudioProject;
    episode: StudioEpisode;
    gate?: StudioStoryboardHandoffGate;
    unsavedReason?: string;
    onGoWorkspace: (workspace: "assets" | "picture" | "director") => void;
    onGoReview: () => void;
    onGoStoryboard: () => void;
}) {
    const config = useConfigStore((state) => state.config);
    const { message } = App.useApp();
    const setProjectModel = useStudioStore((state) => state.setProjectModel);
    const setProjectModelParam = useStudioStore((state) => state.setProjectModelParam);
    const updateSettings = useStudioStore((state) => state.updateSettings);

    const [scope, setScope] = useState<Stage5Scope>("shot");
    const [currentShotId, setCurrentShotId] = useState(episode.shots[0]?.id ?? "");
    const [selectedShotIds, setSelectedShotIds] = useState<string[]>(episode.shots[0]?.id ? [episode.shots[0].id] : []);
    const [selectedEpisodeIds, setSelectedEpisodeIds] = useState<string[]>([episode.id]);
    const [accounts, setAccounts] = useState<DoubaoAccount[]>([]);
    const [accountsLoading, setAccountsLoading] = useState(false);
    const [accountsError, setAccountsError] = useState("");
    const [preflight, setPreflight] = useState<Stage5Preflight | null>(null);
    const [preflighting, setPreflighting] = useState(false);
    const [confirmOpen, setConfirmOpen] = useState(false);
    const [submitting, setSubmitting] = useState(false);

    const videoOption = projectModelOption(project, "video", config);
    const modelConfig = useMemo(() => effectiveProjectConfig(project, "video", config), [project, config]);
    const meta = useMemo(() => stage5ModelMeta(modelConfig, "video", videoOption), [modelConfig, videoOption]);
    const fields = useMemo(() => stage5VideoParamFields(videoOption), [videoOption]);
    const currentShot = episode.shots.find((shot) => shot.id === currentShotId) ?? episode.shots[0] ?? null;
    const currentGate = gate ?? (currentShot ? stage5HandoffForEpisode(project, episode, unsavedReason) : undefined);
    const currentHandoff = currentGate?.status === "ready" ? currentGate.handoff : undefined;
    const values = useMemo(
        () => stage5VideoEffectiveParamValues({ project, option: videoOption, fields, shot: currentShot ?? undefined, handoff: currentHandoff }),
        [project, videoOption, fields, currentShot, currentHandoff],
    );

    useEffect(() => {
        setCurrentShotId(episode.shots[0]?.id ?? "");
        setSelectedShotIds(episode.shots[0]?.id ? [episode.shots[0].id] : []);
        setSelectedEpisodeIds((current) => (current.includes(episode.id) ? current : [...current, episode.id]));
    }, [episode.id, episode.shots]);

    useEffect(() => {
        if (!episode.shots.some((shot) => shot.id === currentShotId)) setCurrentShotId(episode.shots[0]?.id ?? "");
    }, [currentShotId, episode.shots]);

    const loadAccounts = useCallback(async () => {
        if (!meta.builtinProvider) {
            setAccounts([]);
            setAccountsError("");
            return;
        }
        setAccountsLoading(true);
        setAccountsError("");
        try {
            const list = await listAccounts(meta.builtinProvider);
            setAccounts(list);
        } catch (error) {
            setAccounts([]);
            setAccountsError(error instanceof Error ? error.message : "账号池读取失败");
        } finally {
            setAccountsLoading(false);
        }
    }, [meta.builtinProvider]);

    useEffect(() => {
        void loadAccounts();
    }, [loadAccounts]);

    const targets = useMemo(
        () => stage5ScopeTargets({ project, currentEpisode: episode, scope, selectedEpisodeIds, selectedShotIds, currentShotId }),
        [project, episode, scope, selectedEpisodeIds, selectedShotIds, currentShotId],
    );
    const scopeEpisodes = useMemo(() => stage5ScopeEpisodes({ project, currentEpisode: episode, scope, selectedEpisodeIds }), [project, episode, scope, selectedEpisodeIds]);
    const currentGeneration = currentShot ? currentHandoff?.generation?.shots?.[currentShot.id] : undefined;
    const currentPlan = currentShot
        ? stage5VideoPreviewPlan({ project, episode, shot: currentShot, model: videoOption, values, fields, handoff: currentHandoff })
        : null;
    const currentPrompt = currentPlan?.prompt
        ?? currentGeneration?.prompt
        ?? (currentShot ? buildShotVideoPrompt(project, episode, currentShot) : "");
    const formalFirstKey = currentGeneration?.firstFrameRef || currentPlan?.references[0] || currentShot?.imageRef || "";
    const formalLastKey = currentGeneration?.lastFrameRef || currentPlan?.references[1] || "";
    const currentPreviewKey = currentShot ? stage5ShotPreviewKey(currentShot, episode) : "";
    const scopeLabel = stage5ScopeLabel({ project, currentEpisode: episode, scope, count: targets.length, episodeCount: scopeEpisodes.length });
    const currentShotLabel = currentShot ? `镜 ${currentShot.no}` : "未选择镜头";
    const account = accounts.find((item) => item.id === project.settings.videoAccountId);
    const frozenChanges = useMemo(() => stage5FrozenConfigChanges(project, currentGate?.handoff), [project, currentGate?.handoff]);
    const paramsLocked = currentGate?.status === "ready";

    const runPreflight = useCallback(async () => {
        setPreflighting(true);
        const result = await runStage5VideoPreflight({
            project,
            currentEpisode: episode,
            config,
            scope,
            selectedEpisodeIds,
            selectedShotIds,
            currentShotId,
            accounts,
            unsavedReason,
            resolveMedia: (key) => resolveStudioMediaUrl(key),
        });
        setPreflight(result);
        setPreflighting(false);
    }, [accounts, config, currentShotId, episode, project, scope, selectedEpisodeIds, selectedShotIds, unsavedReason]);

    useEffect(() => {
        void runPreflight();
    }, [runPreflight]);

    const productionPlan = useMemo(() => (preflight
        ? buildStage5VideoProductionPlan({
            project,
            currentEpisode: episode,
            config,
            scope,
            selectedEpisodeIds,
            selectedShotIds,
            currentShotId,
            preflight,
            accounts,
            handoffs: Object.fromEntries(scopeEpisodes.flatMap((item) => {
                const itemGate = item.id === episode.id ? currentGate : stage5HandoffForEpisode(project, item, unsavedReason);
                return itemGate?.status === "ready" && itemGate.handoff ? [[item.id, itemGate.handoff]] : [];
            })),
            unsavedReason,
        })
        : null), [preflight, project, episode, config, scope, selectedEpisodeIds, selectedShotIds, currentShotId, accounts, scopeEpisodes, currentGate, unsavedReason]);

    const handleModel = (value: string) => {
        // 只改项目模型身份；旧模型参数仍保存在 paramsByKey，切回可恢复。
        setProjectModel(project.id, "video", value);
    };

    const handleParam = (field: Stage5ParamField, value: Stage5ParamValue) => {
        if (paramsLocked) return;
        if (!project.modelProfiles.selected.video && videoOption) setProjectModel(project.id, "video", videoOption);
        setProjectModelParam(project.id, "video", field.key, value === "" ? undefined : value);
    };

    const toggleShot = (shotId: string) => {
        setSelectedShotIds((current) => (current.includes(shotId) ? current.filter((id) => id !== shotId) : [...current, shotId]));
    };

    const confirmProduction = async () => {
        if (!productionPlan?.ready) return;
        setSubmitting(true);
        try {
            const result = await runStage5VideoBatch({
                projectId: project.id,
                currentEpisodeId: episode.id,
                config,
                scope,
                selectedEpisodeIds,
                selectedShotIds,
                currentShotId,
                unsavedReason,
                confirmed: true,
                confirmationSignature: productionPlan.signature,
                plan: productionPlan,
            });
            if (!result.ok) {
                const counts = result.counts;
                const summary = counts
                    ? `（本次新建 ${counts.created}，已成功跳过 ${counts.skippedSucceeded}，已有任务 ${counts.existing}，失败 ${counts.failed}）`
                    : "";
                message.error(`${result.error ?? "提交失败"}${summary}`);
                setPreflight((current) => current ? { ...current, ready: false, blockers: [result.error ?? "提交失败", ...current.blockers] } : current);
                return;
            }
            const counts = result.counts;
            message.success(counts
                ? `本次新建 ${counts.created} 个视频任务；已成功跳过 ${counts.skippedSucceeded} 个，已有任务 ${counts.existing} 个，失败 ${counts.failed} 个。正在等待远端结果。`
                : `已创建 ${result.createdTaskIds?.length ?? 0} 个本地视频任务，正在等待远端结果`);
            setConfirmOpen(false);
            void runPreflight();
        } finally {
            setSubmitting(false);
        }
    };

    const modelChecks = preflight?.checks.filter((item) => ["model", "channel", "account", "login", "quota", "params"].includes(item.key)) ?? [];
    const configurationUsable = Boolean(preflight) && modelChecks.every((item) => !item.blocking);
    const formalReady = Boolean(preflight?.ready && productionPlan?.ready);
    const formalDisabled = !STAGE5_FORMAL_GENERATION_ENABLED || !formalReady;
    const formalTitle = !STAGE5_FORMAL_GENERATION_ENABLED
        ? "Stage 5.2 正式生产开关保持关闭：预检与计划可见，但页面不会提交真实视频任务。"
        : formalReady
            ? "打开确认弹窗，确认模型、账号、镜头、参数和风险后再提交。"
            : preflight?.blockers[0] ?? "正式生成需要先通过预检。";

    const previewUrl = currentPreviewKey ? currentPreviewKey : "";
    const lastFrameSupported = supportsLastFrame(videoOption);
    const formalBlockers = preflight?.checks.filter((item) => item.blocking && ["handoff", "handoff_version", "review", "continuity"].includes(item.key)) ?? [];

    return (
        <div className="studio-video stage5-workbench">
            <div className="studio-workspace-head stage5-head">
                <div>
                    <span className="stage5-kicker">05 · VIDEO STUDIO</span>
                    <h2>视频生成工作台</h2>
                    <p>配置项目视频模型、项目账号与模型参数，选择镜头范围并执行 4F 预检。正式开关关闭时只做计划与预检；开关启用后才允许用户确认并提交。</p>
                </div>
                <div className="studio-button-row">
                    <Tag bordered={false}>Stage 5.2 · 生产门禁</Tag>
                    <Button size="small" icon={preflighting ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCcw className="size-3.5" />} onClick={() => void runPreflight()} disabled={preflighting}>
                        {preflighting ? "预检中…" : "重新预检"}
                    </Button>
                </div>
            </div>

            <div className="studio-media-stats stage5-stats">
                <StudioStat label="当前项目" value={project.title} hint={`${project.episodes.length} 集`} />
                <StudioStat label="当前集" value={`第 ${episode.no} 集`} hint={episode.title} />
                <StudioStat label="当前镜头" value={currentShotLabel} hint={currentShot ? `${currentShot.seconds}s · ${currentShot.sceneName || "未标场景"}` : "还没有镜头"} />
                <StudioStat label="范围 / 预计数量" value={scopeLabel} hint={`已勾选 ${selectedShotIds.length} 镜`} />
            </div>

            <div className="stage5-grid">
                <div className="stage5-main">
                    <section className="stage5-panel">
                        <header className="stage5-panel__head">
                            <div>
                                <span className="stage5-kicker">A · MODEL</span>
                                <h3>模型与渠道</h3>
                            </div>
                            <div className="stage5-tags">
                                <Tag color={meta.registered ? "success" : "error"} bordered={false}>{meta.registered ? "模型已注册" : "模型未注册"}</Tag>
                                <Tag color={meta.ready ? "success" : "error"} bordered={false}>{meta.ready ? "渠道就绪" : "渠道不可用"}</Tag>
                                <Tag color={configurationUsable ? "processing" : "warning"} bordered={false}>{configurationUsable ? "配置可用" : "配置待处理"}</Tag>
                            </div>
                        </header>
                        <div className="stage5-panel__body">
                            <div className="stage5-model-grid">
                                <StudioField label="项目视频模型" hint="真实读取全局注册表 + 内置渠道；不虚构模型">
                                    <StudioModelSelect config={config} capability="video" value={videoOption} onChange={handleModel} allowAuto={false} placeholder="选择项目视频模型" />
                                </StudioField>
                                <StudioField label={meta.provider === "builtin" ? "项目绑定账号" : "渠道凭证"} hint={meta.provider === "builtin" ? "只使用项目绑定账号；不继承全局账号，不自动换号" : "渠道模型由渠道凭证结算"}>
                                    {meta.provider === "builtin" ? (
                                        <div className="stage5-account-row">
                                            <Select
                                                style={{ flex: 1, minWidth: 0 }}
                                                allowClear
                                                showSearch
                                                value={project.settings.videoAccountId || undefined}
                                                placeholder={accountsLoading ? "读取账号池…" : `${meta.accountPool}账号`}
                                                options={accounts.map((item) => ({
                                                    value: item.id,
                                                    label: `${item.name}${item.state.loggedIn === false ? "（未登录）" : item.state.loggedIn === null ? "（登录未知）" : ""}`,
                                                }))}
                                                onChange={(value) => updateSettings(project.id, { videoAccountId: value || "" })}
                                            />
                                            <Button size="small" icon={<RefreshCcw className="size-3.5" />} aria-label="刷新账号" loading={accountsLoading} onClick={() => void loadAccounts()} />
                                        </div>
                                    ) : (
                                        <span className="stage5-muted">渠道模型不使用豆包 / Dola 账号池，也不会继承全局账号。</span>
                                    )}
                                </StudioField>
                            </div>

                            <div className="stage5-model-meta">
                                <span>渠道：{meta.channelName || "未注册"}</span>
                                <span>账号池：{meta.accountPool}</span>
                                <span>登录：{loginLabel(account, Boolean(project.settings.videoAccountId), meta.provider === "builtin")}</span>
                                <span>额度：{quotaLabel(account, Boolean(project.settings.videoAccountId), meta.provider === "builtin")}</span>
                                <span>能力：首帧{meta.registered ? " · 需要" : " · 未知"} · 尾帧{lastFrameSupported ? " · 支持" : " · 未声明"} · 参考视频未声明</span>
                            </div>
                            {accountsError ? <p className="stage5-danger">账号池读取失败：{accountsError}。预检会按账号不可用处理，不会自动换号。</p> : null}
                            <div className="stage5-capability">
                                <Tag bordered={false}>比例 {fields.some((field) => field.key === "ratio") ? String(values.ratio === "auto" ? "自动" : values.ratio) : "未声明"}</Tag>
                                <Tag bordered={false}>时长 {fields.some((field) => field.key === "duration") ? `${values.duration}s` : "未声明"}</Tag>
                                <Tag bordered={false}>参考图 {currentPlan?.references.length ?? 0} 张</Tag>
                                <Tag bordered={false}>负面提示词未声明，不提交</Tag>
                            </div>
                        </div>
                    </section>

                    <section className="stage5-panel">
                        <header className="stage5-panel__head">
                            <div>
                                <span className="stage5-kicker">B · CONTENT</span>
                                <h3>生成内容与范围</h3>
                            </div>
                            <Tag bordered={false}>{scopeLabel}</Tag>
                        </header>
                        <div className="stage5-panel__body">
                            <div className="stage5-scope-row">
                                <Segmented value={scope} onChange={(value) => setScope(value as Stage5Scope)} options={SCOPE_OPTIONS} />
                                {scope === "episodes" ? (
                                    <Select
                                        mode="multiple"
                                        style={{ minWidth: 260, flex: 1 }}
                                        placeholder="勾选要纳入范围的分集"
                                        value={selectedEpisodeIds}
                                        options={project.episodes.map((item) => ({ value: item.id, label: `第 ${item.no} 集 · ${item.title}` }))}
                                        onChange={(value) => setSelectedEpisodeIds(value)}
                                    />
                                ) : null}
                            </div>
                            <div className="stage5-content-meta">
                                <span>项目：{project.title}</span>
                                <span>当前集：第 {episode.no} 集 · {episode.title}</span>
                                <span>当前镜头：{currentShotLabel}</span>
                                <span>当前选中数量：{selectedShotIds.length}</span>
                                <span>范围预计：{targets.length} 镜</span>
                                {currentShot ? <span>导演时长：{currentShot.seconds}s · 机位：{currentShot.camera || "未填"}</span> : null}
                            </div>
                            {!episode.shots.length ? (
                                <StudioEmpty icon={<Film className="size-8" />} title="这一集还没有镜头" description="先在导演中心拆镜并完成正式分镜，再回到第五步配置。" action={<Button onClick={() => onGoWorkspace("director")}>去导演中心</Button>} />
                            ) : (
                                <div className="stage5-shot-list">
                                    {episode.shots.map((shot) => {
                                        const active = shot.id === currentShotId;
                                        const checked = selectedShotIds.includes(shot.id);
                                        return (
                                            <article key={shot.id} className={`stage5-shot${active ? " is-active" : ""}`} onClick={() => setCurrentShotId(shot.id)}>
                                                <Checkbox
                                                    checked={checked}
                                                    onClick={(event) => event.stopPropagation()}
                                                    onChange={() => toggleShot(shot.id)}
                                                />
                                                <div className="stage5-shot__thumb">
                                                    <StudioMediaPreview storageKey={stage5ShotPreviewKey(shot, episode)} kind="image" />
                                                    <span>镜 {shot.no}</span>
                                                </div>
                                                <div className="stage5-shot__body">
                                                    <strong>{shot.sceneName || "未标场景"}</strong>
                                                    <span>{shot.description || shot.action || "未填镜头描述"}</span>
                                                    <small>{shot.seconds}s · {shot.camera || "机位未填"} · {shot.movement || "运动未填"}</small>
                                                </div>
                                                <div className="stage5-shot__status">
                                                    <StudioStatus status={shot.videoStatus} />
                                                    {shot.imageRef ? <Tag bordered={false}>首帧</Tag> : <Tag color="warning" bordered={false}>缺首帧</Tag>}
                                                </div>
                                            </article>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    </section>
                </div>

                <aside className="stage5-side">
                    <section className="stage5-panel">
                        <header className="stage5-panel__head">
                            <div>
                                <span className="stage5-kicker">C · PARAMS</span>
                                <h3>模型参数</h3>
                            </div>
                            <div className="stage5-tags">
                                {paramsLocked ? <Tag color="warning" bordered={false}>交接冻结</Tag> : null}
                                <Tag bordered={false}>{fields.length} 项</Tag>
                            </div>
                        </header>
                        <div className="stage5-panel__body">
                            {frozenChanges.length ? (
                                <Alert
                                    type="warning"
                                    showIcon
                                    message="配置已偏离当前正式交接"
                                    description={`已变化：${frozenChanges.join("、")}。请回第四步重新生成并确认正式交接；本页不会重写旧 handoff，也不会复用旧审核通过状态。`}
                                />
                            ) : null}
                            {fields.length ? (
                                <div className="stage5-param-grid">
                                    {fields.filter((field) => field.group !== "高级参数").map((field) => (
                                        <StudioField key={field.key} label={field.label} hint={field.description}>
                                            <ParamControl field={field} value={values[field.key]} disabled={paramsLocked} onChange={(value) => handleParam(field, value)} />
                                        </StudioField>
                                    ))}
                                    {fields.some((field) => field.group === "高级参数") ? (
                                        <details className="stage5-advanced">
                                            <summary>高级参数 · 仅当前模型声明时提交</summary>
                                            {fields.filter((field) => field.group === "高级参数").map((field) => (
                                                <StudioField key={field.key} label={field.label} hint={field.description}>
                                                    <ParamControl field={field} value={values[field.key]} disabled={paramsLocked} onChange={(value) => handleParam(field, value)} />
                                                </StudioField>
                                            ))}
                                        </details>
                                    ) : null}
                                </div>
                            ) : (
                                <p className="stage5-muted">当前模型没有声明可配置的视频参数；不会把旧模型的参数透传给新模型。</p>
                            )}
                            <p className="stage5-form-hint">{paramsLocked ? "当前正式交接已冻结比例、时长与画质；页面展示值与正式请求计划一致。" : STAGE5_HANDOFF_FROZEN_NOTE}</p>
                            <p className="stage5-form-hint">参数按 <code>video::channel::model</code> 隔离。切模型保留旧模型参数，但只读取并提交目标模型声明的字段。</p>
                        </div>
                    </section>

                    <section className="stage5-panel">
                        <header className="stage5-panel__head">
                            <div>
                                <span className="stage5-kicker">PREVIEW</span>
                                <h3>当前镜头预览</h3>
                            </div>
                            <Tag bordered={false}>{currentShotLabel}</Tag>
                        </header>
                        <div className="stage5-panel__body">
                            <div className="stage5-preview-main">
                                <StudioMediaPreview storageKey={currentShot?.videoRef || previewUrl} kind={currentShot?.videoRef ? "video" : "image"} controls={Boolean(currentShot?.videoRef)} />
                            </div>
                            <div className="stage5-ref-grid">
                                <div>
                                    <span>正式首帧</span>
                                    <StudioMediaPreview storageKey={formalFirstKey} kind="image" />
                                </div>
                                <div>
                                    <span>尾帧</span>
                                    {formalLastKey ? <StudioMediaPreview storageKey={formalLastKey} kind="image" /> : <small>{lastFrameSupported ? "尚未设置尾帧" : "当前模型未声明尾帧能力"}</small>}
                                </div>
                                <div>
                                    <span>分镜预览</span>
                                    <StudioMediaPreview storageKey={previewUrl} kind="image" />
                                </div>
                            </div>
                            <label className="stage5-prompt-preview">
                                <span>提示词预览 · {currentGeneration ? "正式交接冻结" : "当前镜头组装"}</span>
                                <Input.TextArea rows={5} readOnly value={currentPrompt} />
                            </label>
                            <p className="stage5-form-hint">参考视频、负面提示词、分辨率、帧率、运动强度等参数只有在模型声明的接口能力中出现时才会展示为可用项；这里不会补造能力。</p>
                        </div>
                    </section>

                    <section className="stage5-panel stage5-preflight-panel">
                        <header className="stage5-panel__head">
                            <div>
                                <span className="stage5-kicker">D · PREFLIGHT</span>
                                <h3>生成预检</h3>
                            </div>
                            <Tag color={preflight?.ready ? "success" : preflight ? "warning" : "default"} bordered={false}>{preflight?.ready ? "预检通过" : preflight ? "存在阻断" : "预检中"}</Tag>
                        </header>
                        <div className="stage5-panel__body">
                            {!preflight ? <div className="stage5-inline-loading"><Loader2 className="size-4 animate-spin" /> 正在读取模型、账号、交接与素材状态…</div> : null}
                            {preflight ? (
                                <>
                                    <div className="stage5-checks">
                                        {preflight.checks.map((check) => <PreflightCheckRow key={check.key} check={check} />)}
                                    </div>
                                    {preflight.warnings.length ? (
                                        <div className="stage5-warnings">
                                            {preflight.warnings.slice(0, 4).map((warning) => <span key={warning}>{warning}</span>)}
                                        </div>
                                    ) : null}
                                    <div className="stage5-formal">
                                        <Button type="primary" block icon={<ShieldCheck className="size-4" />} disabled={formalDisabled} title={formalTitle} onClick={() => setConfirmOpen(true)}>
                                            {!STAGE5_FORMAL_GENERATION_ENABLED ? "正式生产开关关闭" : formalReady ? "确认并提交视频任务" : "正式生成（预检未通过）"}
                                        </Button>
                                        <small>{!STAGE5_FORMAL_GENERATION_ENABLED ? "本阶段结束时正式开关保持 false；不会自动调用真实模型。" : formalReady ? "提交前会再次复核 handoff、账号、素材和参数，任何变化都会阻断。" : preflight?.blockers[0]}</small>
                                    </div>
                                    {formalBlockers.length ? (
                                        <div className="stage5-return-actions">
                                            <Button size="small" icon={<ArrowLeft className="size-3.5" />} onClick={onGoStoryboard}>返回分镜设计</Button>
                                            <Button size="small" icon={<ArrowRight className="size-3.5" />} onClick={onGoReview}>去第四步完成交接</Button>
                                        </div>
                                    ) : null}
                                </>
                            ) : null}
                        </div>
                    </section>
                </aside>
            </div>

            <section className="stage5-panel stage5-task-panel">
                <Stage5TaskList project={project} kinds={VIDEO_TASK_KINDS} />
            </section>

            <div className="stage5-footer">
                <span>正式生产入口已接入 4F handoff、项目账号、用户确认和幂等签名；Stage 5.2 结束时全局开关仍为 false。</span>
                <div>
                    <Button size="small" onClick={() => onGoWorkspace("assets")}>检查资产</Button>
                    <Button size="small" onClick={() => onGoWorkspace("picture")}>去画面中心</Button>
                </div>
            </div>

            <Modal
                open={confirmOpen}
                title="确认视频正式生产"
                okText={!STAGE5_FORMAL_GENERATION_ENABLED ? "正式开关关闭" : "确认并提交"}
                confirmLoading={submitting}
                okButtonProps={{ disabled: !STAGE5_FORMAL_GENERATION_ENABLED || submitting || !productionPlan?.ready }}
                onCancel={() => setConfirmOpen(false)}
                onOk={() => void confirmProduction()}
                width={720}
            >
                {productionPlan ? (
                    <div className="stage5-confirm">
                        <ul>
                            {stage5VideoProductionSummary(productionPlan).map((line) => <li key={line}>{line}</li>)}
                        </ul>
                        <p><strong>参数：</strong>{stage5VideoProductionParams(productionPlan)}</p>
                        <p><strong>生成镜头数量：</strong>{productionPlan.targets.length} 镜 · {productionPlan.scopeLabel}</p>
                        <p><strong>首帧 / 参考图：</strong>{productionPlan.targets[0]?.firstFrameRef ? "已读取正式首帧" : "缺失"} · {productionPlan.targets[0]?.references.length ?? 0} 张参考图</p>
                        <div className="stage5-confirm-prompts">
                            {productionPlan.targets.slice(0, 3).map((target) => (
                                <div key={target.signature}>
                                    <strong>第 {target.episodeNumber} 集 · 镜 {target.shotNumber}</strong>
                                    <span>{target.prompt}</span>
                                </div>
                            ))}
                            {productionPlan.targets.length > 3 ? <small>另有 {productionPlan.targets.length - 3} 镜，提交前逐镜复核同一份 handoff 与参数。</small> : null}
                        </div>
                        <Alert
                            type="warning"
                            showIcon
                            message="提交风险"
                            description="失败不会自动重试；远端结果未知时不会自动提交；同一 handoff / 参数 / 镜头已有排队任务时会阻断。取消本地任务不等于远端已取消。额度未知时不代表额度充足。"
                        />
                        {productionPlan.blockers.length ? <p className="stage5-danger">{productionPlan.blockers.join(" / ")}</p> : null}
                    </div>
                ) : <p>尚未生成生产计划。</p>}
            </Modal>
        </div>
    );
}
