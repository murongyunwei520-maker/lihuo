import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { App, Alert, Button, Dropdown, Select, Spin, Tag, Tooltip } from "antd";
import {
    ArrowRight,
    BookOpen,
    Clapperboard,
    Download,
    FolderKanban,
    ListChecks,
    Lock,
    Mic,
    MoreHorizontal,
    PlayCircle,
    Plus,
    Settings2,
    Users,
    Workflow,
} from "lucide-react";

import { exportStudioProject } from "@/lib/studio/export";
import { bypassFlowForLegacyProject } from "@/lib/studio/flow-actions";
import { resolveStudioFlow, STUDIO_FLOW_ACTION_LABEL } from "@/lib/studio/flow";
import { defaultStepForProject, mapLegacyWorkspace, resolveStudioLocation, type DramaSubView } from "@/lib/studio/navigation";
import { buildStoryboardHandoffGate } from "@/lib/studio/stage4f-handoff";
import { isLegacyStudioEpisode, legacyContentSummary } from "@/lib/studio/legacy-content";
import { openStudioWorkflow } from "@/lib/studio/workflow";
import { ensureStudioMigrated, persistStudioStoreNow, refreshStudioStoreFromPersistence, useStudioStore } from "@/stores/use-studio-store";
import { useStudioTasks } from "@/stores/use-studio-tasks";
import {
    DRAMA_STEP_LABEL,
    type DramaStep,
    type DramaStepStatus,
    type StudioEpisode,
    type StudioProject,
    type StudioWorkspace,
} from "@/types/studio";

import { StudioAnalysisWorkspace } from "./studio/analysis-workspace";
import { StudioAssetsWorkspace } from "./studio/assets-workspace";
import { StudioDirectorWorkspace } from "./studio/director-workspace";
import { StudioPictureWorkspace } from "./studio/picture-workspace";
import { Stage3Workspace } from "./studio/production";
import { Stage4ReviewWorkspace } from "./studio/review-workspace";
import { StudioProjectManager } from "./studio/project-manager";
import { StudioProjectSettingsModal } from "./studio/project-settings";
import { StudioScriptWorkspace } from "./studio/script-workspace";
import { StudioSoundWorkspace } from "./studio/sound-workspace";
import { StudioTaskCenter } from "./studio/task-center";
import { StudioEmpty } from "./studio/ui";
import { StudioVideoWorkspace } from "./studio/video-workspace";
import "./studio.css";

// Lihuo 短剧工坊：以剧本为起点 —— 剧本 → AI 分析 → 资产确认 → 分集分镜与视频生产。
// 左导航只保留项目 / 剧本 / 资产库 / 分镜与制作 / 任务中心；Workflow 画布等高级入口收进「更多」。
// 旧六工作区组件全部保留，通过 URL 映射和内部页签继续服务旧项目；不删旧 store、不改画布核心。

type StudioNavKey = "projects" | "script" | "assets" | "production";

const NAV_ITEMS: { key: StudioNavKey; label: string; icon: typeof BookOpen; step?: DramaStep }[] = [
    { key: "projects", label: "项目", icon: FolderKanban },
    { key: "script", label: "剧本", icon: BookOpen, step: "analysis" },
    { key: "assets", label: "资产库", icon: Users, step: "assets" },
    { key: "production", label: "分镜与制作", icon: Clapperboard, step: "script" },
];

const PRODUCTION_TABS: { key: string; label: string; step: DramaStep; view?: DramaSubView }[] = [
    { key: "script", label: "分集与分镜", step: "script", view: "script" },
    { key: "review", label: "分镜审核", step: "review" },
    { key: "video", label: "视频与声音", step: "video", view: "video" },
];

function navKeyOf(location: "projects" | DramaStep): StudioNavKey {
    if (location === "projects") return "projects";
    if (location === "analysis") return "script";
    if (location === "assets") return "assets";
    return "production";
}

const STEP_STATUS_LABEL: Record<DramaStepStatus, string> = {
    idle: "未开始",
    pending: "待开始",
    running: "进行中",
    waiting_review: "待审核",
    completed: "完成",
    partial: "部分完成",
    failed: "失败",
    paused: "暂停",
};

const SUBVIEW_LABEL: Partial<Record<DramaSubView, string>> = {
    script: "分集剧本",
    storyboard: "分镜设计",
    review: "审核",
    video: "视频生成",
    sound: "声音生成",
};

export default function DramaStudioPage() {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const navigate = useNavigate();
    const [params, setParams] = useSearchParams();
    const [taskOpen, setTaskOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [saveError, setSaveError] = useState<string | null>(null);
    const [retryingSave, setRetryingSave] = useState(false);
    const hydrationError = useStudioStore((state) => state.hydrationError);
    const projects = useStudioStore((state) => state.projects);
    const hydrated = useStudioStore((state) => state.hydrated);
    const createEpisode = useStudioStore((state) => state.createEpisode);
    const archiveProject = useStudioStore((state) => state.archiveProject);
    const running = useStudioTasks((state) => state.tasks.filter((task) => task.status === "running" || task.status === "submitting" || task.status === "cancelling").length);
    const queued = useStudioTasks((state) => state.tasks.filter((task) => task.status === "queued").length);

    useEffect(() => {
        void ensureStudioMigrated();
    }, []);

    useEffect(() => {
        const onBlocked = (event: Event) => {
            const detail = (event as CustomEvent<{ reason?: string }>).detail;
            const reason = detail?.reason ? `保存失败：${detail.reason}` : "保存失败：工作区数据未写入，请刷新后重试";
            setSaveError(reason);
            message.error({ content: reason, key: "studio-save-blocked" });
        };
        window.addEventListener("lihuo:studio-store-write-blocked", onBlocked);
        return () => window.removeEventListener("lihuo:studio-store-write-blocked", onBlocked);
    }, [message]);

    const retrySave = async () => {
        setRetryingSave(true);
        const result = await persistStudioStoreNow();
        setRetryingSave(false);
        if (result.ok) {
            setSaveError(null);
            message.success("工作区已重新保存");
            return;
        }
        setSaveError(`保存失败：${result.error ?? "工作区数据未写入"}`);
        message.error(`保存失败：${result.error ?? "工作区数据未写入"}`);
    };

    const reloadLatest = async () => {
        const ok = await refreshStudioStoreFromPersistence();
        if (!ok) {
            message.error("重新读取失败：本地工作区仍不可用");
            return;
        }
        setSaveError(null);
        message.info("已重新读取 IndexedDB 最新数据；未保存的内存修改已放弃");
    };

    const activeProject = useMemo(() => projects.find((project) => project.id === params.get("project")) ?? null, [projects, params]);
    const episodeId = params.get("episode") ?? "";
    const activeEpisode = activeProject?.episodes.find((episode) => episode.id === episodeId) ?? activeProject?.episodes[0] ?? null;
    const resolved = resolveStudioLocation({
        step: params.get("step"),
        workspace: params.get("workspace"),
        view: params.get("view"),
        project: activeProject,
    });
    const location = activeProject ? resolved.location : "projects";
    const subView = activeProject ? resolved.subView : undefined;
    const unsavedReason = saveError ?? hydrationError ?? undefined;
    const videoGate = useMemo(
        () => activeProject && activeEpisode ? buildStoryboardHandoffGate({ project: activeProject, episode: activeEpisode, unsavedReason }) : undefined,
        [activeProject, activeEpisode, unsavedReason],
    );
    const flow = useMemo(() => activeProject ? resolveStudioFlow(activeProject) : undefined, [activeProject]);
    const navKey = navKeyOf(location);

    const patchParams = (patch: Record<string, string | undefined>, replace = true) => {
        const next = new URLSearchParams(params);
        Object.entries(patch).forEach(([key, value]) => {
            if (value === undefined || value === "") next.delete(key);
            else next.set(key, value);
        });
        if (patch.step !== undefined || patch.workspace !== undefined) next.delete("workspace");
        setParams(next, { replace });
    };

    const openProject = (projectId: string, nextEpisodeId: string, nextStep?: DramaStep) => {
        const project = projects.find((item) => item.id === projectId);
        const step = nextStep ?? defaultStepForProject(project);
        patchParams({ project: projectId, episode: nextEpisodeId || undefined, step, view: step === "script" ? "script" : step === "video" ? "video" : undefined, workspace: undefined });
    };

    const goStep = (step: DramaStep, nextView?: DramaSubView, _options?: { afterHandoff?: boolean }) => {
        if (!activeProject) return;
        // 第五步允许以配置视图进入；正式生成仍由工作区内的 4F 预检逐项阻断。
        patchParams({ step, view: nextView ?? (step === "script" ? "script" : step === "video" ? "video" : undefined), workspace: undefined });
    };

    const goHome = () => {
        patchParams({ project: undefined, episode: undefined, step: undefined, view: undefined, workspace: undefined });
    };

    /** 旧组件仍调用六工作区名；这里统一翻译成五步位置，不新增第六步。 */
    const goLegacyWorkspace = (workspace: StudioWorkspace) => {
        const mapped = mapLegacyWorkspace(workspace);
        if (!mapped) return;
        if (mapped.location === "projects") {
            goHome();
            return;
        }
        goStep(mapped.location, mapped.subView);
    };

    const openWorkflowFor = (projectId: string, episodeId: string, shotIds: string[] = []) => {
        const project = projects.find((item) => item.id === projectId);
        const episode = project?.episodes.find((item) => item.id === episodeId) ?? project?.episodes[0];
        if (!project || !episode) {
            message.warning("先打开一个项目");
            return;
        }
        const canvasId = openStudioWorkflow(project, episode, shotIds);
        if (!canvasId) {
            message.error("画布项目创建失败");
            return;
        }
        message.success(shotIds.length ? "镜头已发送到 Workflow 画布" : "已打开项目 Workflow 画布");
        navigate(`/canvas/${canvasId}`);
    };

    const openWorkflow = (shotIds: string[] = []) => {
        if (!activeProject || !activeEpisode) {
            message.warning("先打开一个有分集的项目");
            return;
        }
        openWorkflowFor(activeProject.id, activeEpisode.id, shotIds);
    };

    const addEpisode = () => {
        if (!activeProject) return;
        const id = createEpisode(activeProject.id);
        if (!id) {
            message.error("新建分集失败");
            return;
        }
        patchParams({ project: activeProject.id, episode: id });
        message.success("已补建一集；不会改变当前五步状态");
    };

    // 旧 ?workspace=director / picture / sound URL 映射到五步后，原地规范成 step + view。
    useEffect(() => {
        if (params.get("step") || !params.get("workspace")) return;
        const mapped = resolveStudioLocation({ workspace: params.get("workspace"), project: activeProject });
        patchParams({ step: mapped.location, view: mapped.subView });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [params, activeProject]);

    useEffect(() => {
        if (!activeProject) return;
        if (activeEpisode && activeEpisode.id !== episodeId) {
            patchParams({ project: activeProject.id, episode: activeEpisode.id });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeProject?.id, activeEpisode?.id]);

    if (!hydrated && !projects.length) {
        return (
            <div className="drama-studio drama-studio--loading">
                <Spin tip="正在读取本地项目与旧短剧数据…" size="large" />
            </div>
        );
    }

    const locationLabel = location === "projects" ? "项目" : location === "analysis" ? "剧本" : location === "assets" ? "资产库" : DRAMA_STEP_LABEL[location];

    return (
        <div className="drama-studio">
            <div className="drama-studio-shell">
                <aside className="drama-studio-sidebar">
                    <div className="drama-studio-sidebar__brand" onClick={goHome} role="button" tabIndex={0}>
                        <span className="drama-studio-sidebar__mark"><Clapperboard className="size-5" /></span>
                        <div><strong>{t("navigation.drama")}</strong><small>剧本 · 资产 · 分镜 · 成片</small></div>
                    </div>

                    {activeProject ? (
                        <div className="drama-studio-sidebar__project">
                            <div className="drama-studio-sidebar__project-title">
                                <strong>{activeProject.title}</strong>
                                {activeProject.archived ? <Tag bordered={false}>已归档</Tag> : null}
                                {legacyContentSummary(activeProject).episodeCount ? <Tag color="warning" bordered={false}>旧遗留</Tag> : null}
                            </div>
                            <span>{activeProject.episodes.length} 集 · {activeProject.assets.length} 资产</span>
                            {navKey === "production" && activeProject.episodes.length ? (
                                <Select
                                    size="small"
                                    value={activeEpisode?.id}
                                    options={activeProject.episodes.map((episode) => ({ value: episode.id, label: `第 ${episode.no} 集 · ${episode.title}${isLegacyStudioEpisode(episode) ? "（旧项目遗留）" : ""}` }))}
                                    onChange={(value) => patchParams({ project: activeProject.id, episode: value })}
                                    popupMatchSelectWidth={false}
                                />
                            ) : null}
                            {!activeProject.episodes.length ? (
                                <small className="drama-studio-sidebar__empty-hint">分集由剧本分析与改编规划产生，无需先填集数</small>
                            ) : null}
                        </div>
                    ) : (
                        <div className="drama-studio-sidebar__project drama-studio-sidebar__project--empty">
                            <strong>还没有打开项目</strong>
                            <span>从项目库选择，或新建一个。</span>
                        </div>
                    )}

                    <nav className="drama-studio-nav">
                        {NAV_ITEMS.map((item) => {
                            const Icon = item.icon;
                            const status = item.key === "production"
                                ? (["video", "review", "script"] as DramaStep[]).map((step) => activeProject?.stepStates[step] ?? "idle").find((value) => value !== "idle") ?? "idle"
                                : item.step ? activeProject?.stepStates[item.step] ?? "idle" : "idle";
                            const locked = item.key === "production" && Boolean(flow) && !flow!.productionAllowed;
                            return (
                                <button
                                    key={item.key}
                                    type="button"
                                    className={`drama-studio-nav__item${navKey === item.key ? " is-active" : ""}`}
                                    disabled={item.key !== "projects" && !activeProject}
                                    onClick={() => (item.key === "projects" ? goHome() : goStep(item.step!))}
                                >
                                    <Icon className="size-4" />
                                    <span>{item.label}</span>
                                    {item.key === "projects" && projects.length ? <em>{projects.length}</em> : null}
                                    {locked ? <Lock className="size-3.5" /> : status !== "idle" && item.key !== "projects" ? <em>{STEP_STATUS_LABEL[status]}</em> : null}
                                </button>
                            );
                        })}
                    </nav>

                    <div className="drama-studio-sidebar__bottom">
                        <button type="button" className="drama-studio-task-button" onClick={() => setTaskOpen(true)}>
                            <ListChecks className="size-4" />
                            <div><strong>任务中心</strong><span>{running ? `${running} 个运行中` : queued ? `${queued} 个排队中` : "暂无运行任务"}</span></div>
                            {running + queued ? <b>{running + queued}</b> : null}
                        </button>
                        <p>项目与产物默认保存在本机；每个阶段都由你确认后才会发起模型调用。</p>
                    </div>
                </aside>

                <main className="drama-studio-main">
                    <header className="drama-studio-topbar">
                        <div className="drama-studio-topbar__title">
                            {location === "projects" ? (
                                <strong>{t("navigation.drama")} · 项目</strong>
                            ) : (
                                <>
                                    <button type="button" className="drama-studio-breadcrumb" onClick={goHome}>项目</button>
                                    <span className="drama-studio-breadcrumb__sep">/</span>
                                    <strong>{activeProject?.title ?? "未打开项目"}</strong>
                                    <Tag bordered={false}>{locationLabel}</Tag>
                                    {subView && SUBVIEW_LABEL[subView] ? <Tag bordered={false}>{SUBVIEW_LABEL[subView]}</Tag> : null}
                                    {activeEpisode && location !== "analysis" && location !== "assets" ? <Tag bordered={false}>第 {activeEpisode.no} 集</Tag> : null}
                                    {activeEpisode && isLegacyStudioEpisode(activeEpisode) ? <Tag color="warning" bordered={false}>旧项目遗留</Tag> : null}
                                    {activeEpisode ? <span className="drama-studio-topbar__status">{activeEpisode.shots.length} 镜 · 目标 {activeEpisode.targetSeconds}s</span> : null}
                                </>
                            )}
                        </div>
                        <div className="drama-studio-topbar__actions">
                            {activeProject ? (
                                <>
                                    <Button size="small" icon={<Settings2 className="size-3.5" />} onClick={() => setSettingsOpen(true)}>项目设置</Button>
                                    <Dropdown
                                        trigger={["click"]}
                                        menu={{
                                            items: [
                                                { key: "workflow", icon: <Workflow className="size-3.5" />, label: "Workflow 画布", disabled: !activeEpisode },
                                                { key: "export", icon: <Download className="size-3.5" />, label: "导出项目 JSON" },
                                                { key: "episode", icon: <Plus className="size-3.5" />, label: "手动补建一集" },
                                                { type: "divider" },
                                                { key: "switch", label: "切换项目", children: projects.map((project) => ({ key: `open:${project.id}`, label: project.title })) },
                                                { key: "archive", label: activeProject.archived ? "恢复到项目库" : "归档项目" },
                                            ],
                                            onClick: ({ key }) => {
                                                if (key === "workflow") openWorkflow();
                                                else if (key === "export") { exportStudioProject(activeProject); message.success("项目 JSON 已导出"); }
                                                else if (key === "episode") addEpisode();
                                                else if (key === "archive") archiveProject(activeProject.id, !activeProject.archived);
                                                else if (key.startsWith("open:")) {
                                                    const id = key.slice(5);
                                                    const next = projects.find((project) => project.id === id);
                                                    if (next) openProject(id, next.episodes[0]?.id ?? "", defaultStepForProject(next));
                                                }
                                            },
                                        }}
                                    >
                                        <Button size="small" icon={<MoreHorizontal className="size-3.5" />}>更多</Button>
                                    </Dropdown>
                                </>
                            ) : null}
                            <Button size="small" icon={<ListChecks className="size-3.5" />} onClick={() => setTaskOpen(true)}>任务中心{running ? ` · ${running}` : ""}</Button>
                        </div>
                    </header>

                    {hydrationError || saveError ? (
                        <Alert
                            type="error"
                            showIcon
                            message={hydrationError ? "工作区读取失败" : "工作区尚未保存"}
                            description={hydrationError
                                ? `${hydrationError}。为避免空项目覆盖 IndexedDB，已暂停写入；当前内存未载入最新正式项目，请重新读取。`
                                : `${saveError}。当前内存中的修改仍保留；重试会先校验 IndexedDB 版本，不会覆盖其他标签页的新数据。也可以重新读取最新数据，但会放弃未保存修改。`}
                            action={
                                <div className="flex flex-col gap-2">
                                    {hydrationError ? null : <Button size="small" loading={retryingSave} onClick={() => void retrySave()}>重试保存</Button>}
                                    <Button size="small" type={hydrationError ? "primary" : "text"} onClick={() => void reloadLatest()}>重新读取</Button>
                                </div>
                            }
                            closable={false}
                            style={{ margin: "8px 16px 0" }}
                        />
                    ) : null}

                    {activeProject && navKey === "production" ? (
                        <div className="studio-production-bar">
                            {PRODUCTION_TABS.map((tab) => (
                                <button key={tab.key} type="button" className={location === tab.step ? "is-active" : ""} onClick={() => goStep(tab.step, tab.view)}>
                                    {tab.label}
                                </button>
                            ))}
                            {flow && !flow.productionAllowed ? <Tag bordered={false} color="warning">待资产确认</Tag> : null}
                        </div>
                    ) : null}

                    <div className="drama-studio-content">
                        {!activeProject || location === "projects" ? (
                            <StudioProjectManager projects={projects} activeId={activeProject?.id} onOpen={(projectId, nextEpisodeId, step) => openProject(projectId, nextEpisodeId, step)} onWorkflow={(projectId, episodeId) => openWorkflowFor(projectId, episodeId)} />
                        ) : location === "analysis" ? (
                            <StudioAnalysisWorkspace project={activeProject} onOpenSettings={() => setSettingsOpen(true)} onGoAssets={() => goStep("assets")} />
                        ) : location === "assets" ? (
                            <StudioAssetsWorkspace project={activeProject} onGoWorkspace={goLegacyWorkspace} onGoProduction={() => goStep("script", "script")} />
                        ) : flow && !flow.productionAllowed ? (
                            <div className="studio-step-host">
                                <div className="studio-flow-gate">
                                    <Lock className="size-8" />
                                    <h3>先完成资产确认，再进入分镜与制作</h3>
                                    <p>短剧工坊以剧本为起点：剧本确认 → AI 分析 → 资产确认，之后才放行分集剧本、分镜与视频生产。</p>
                                    <ul>
                                        {flow.reasons.map((reason) => <li key={reason}>{reason}</li>)}
                                    </ul>
                                    <div className="studio-button-row">
                                        <Button type="primary" icon={<ArrowRight className="size-4" />} onClick={() => goStep(flow.nextAction === "confirm_assets" || flow.nextAction === "generate_assets" || flow.nextAction === "apply_assets" ? "assets" : "analysis")}>
                                            {STUDIO_FLOW_ACTION_LABEL[flow.nextAction]}
                                        </Button>
                                        {activeProject.episodes.length || activeProject.assets.length ? (
                                            <Tooltip title="旧项目或已手动建过内容的项目可以沿用原有流程；只记录决定，不改任何既有内容。">
                                                <Button onClick={() => {
                                                    const result = bypassFlowForLegacyProject(activeProject.id);
                                                    if (result.ok) message.success("已按旧流程放行；既有分集、资产与生产记录保持不变");
                                                    else message.error(result.error ?? "操作失败");
                                                }}>沿用原有流程</Button>
                                            </Tooltip>
                                        ) : null}
                                    </div>
                                </div>
                            </div>
                        ) : location === "script" && activeProject.adaptation && !activeEpisode ? (
                            <div className="studio-step-host studio-step-host--stage3">
                                <Stage3Workspace
                                    project={activeProject}
                                    view={subView === "storyboard" ? "storyboard" : "script"}
                                    onViewChange={(next) => goStep("script", next)}
                                    onOpenEpisode={(id) => patchParams({ project: activeProject.id, episode: id })}
                                    onOpenSettings={() => setSettingsOpen(true)}
                                    onOpenPreviousStep={() => goStep("analysis")}
                                />
                            </div>
                        ) : !activeEpisode ? (
                            <div className="studio-step-host">
                                {location === "script" ? (
                                    <SubViewBar
                                        items={[{ key: "script", label: "剧本", icon: <BookOpen className="size-3.5" /> }, { key: "storyboard", label: "分镜", icon: <Clapperboard className="size-3.5" /> }]}
                                        active={subView === "storyboard" ? "storyboard" : "script"}
                                        onChange={(value) => goStep("script", value as DramaSubView)}
                                    />
                                ) : location === "video" ? (
                                    <SubViewBar
                                        items={[{ key: "video", label: "视频生成", icon: <PlayCircle className="size-3.5" /> }, { key: "sound", label: "声音生成", icon: <Mic className="size-3.5" /> }]}
                                        active={subView === "sound" ? "sound" : "video"}
                                        onChange={(value) => goStep("video", value as DramaSubView)}
                                    />
                                ) : null}
                                <div className="drama-studio-empty">
                                    <StudioEmpty
                                        icon={<Clapperboard className="size-8" />}
                                        title="这个项目还没有分集"
                                        description={activeProject.legacySequenceId ? "旧项目通常自带分集；如果确实为空，可以手动补建一集继续原有流程。" : "分集数量由 AI 依据完整剧本分析后规划，不需要先填集数。完成剧本改编规划后会自动生成分集；也可以手动补建一集做基础检查。"}
                                        action={<Button type="primary" onClick={addEpisode}>补建一集</Button>}
                                    />
                                </div>
                            </div>
                        ) : StepWorkspace({
                            location,
                            subView,
                            project: activeProject,
                            episode: activeEpisode,
                            onOpenEpisode: (id) => patchParams({ project: activeProject.id, episode: id }),
                            onGoWorkspace: goLegacyWorkspace,
                            onGoStep: goStep,
                            onOpenSettings: () => setSettingsOpen(true),
                            onSendToWorkflow: (shotId) => openWorkflow([shotId]),
                            videoGate,
                            unsavedReason,
                        })}
                    </div>
                </main>
            </div>

            <StudioTaskCenter open={taskOpen} onClose={() => setTaskOpen(false)} projectId={activeProject?.id} />
            <StudioProjectSettingsModal open={settingsOpen} project={activeProject} onClose={() => setSettingsOpen(false)} />
        </div>
    );

    // 该函数定义在组件体内，不能以 <StepWorkspace /> 渲染：每次父组件渲染都会产生新的组件类型，
    // 使第四步审核工作区整棵重挂载并丢失 Drawer、批量报告、筛选与选择状态。这里直接调用，返回元素按稳定类型协调。
    function StepWorkspace({
        location,
        subView,
        project,
        episode,
        onOpenEpisode,
        onGoWorkspace,
        onGoStep,
        onOpenSettings,
        onSendToWorkflow,
        videoGate,
        unsavedReason,
    }: {
        location: DramaStep;
        subView?: DramaSubView;
        project: StudioProject;
        episode: StudioEpisode;
        onOpenEpisode: (episodeId: string) => void;
        onGoWorkspace: (workspace: StudioWorkspace) => void;
        onGoStep: (step: DramaStep, view?: DramaSubView, options?: { afterHandoff?: boolean }) => void;
        onOpenSettings: () => void;
        onSendToWorkflow: (shotId: string) => void;
        videoGate?: ReturnType<typeof buildStoryboardHandoffGate>;
        unsavedReason?: string;
    }) {
        if (location === "script") {
            if (project.adaptation) {
                return (
                    <div className="studio-step-host studio-step-host--stage3">
                        <Stage3Workspace
                            project={project}
                            episode={episode}
                            view={subView === "storyboard" ? "storyboard" : "script"}
                            onViewChange={(next) => onGoStep("script", next)}
                            onOpenEpisode={onOpenEpisode}
                            onOpenSettings={onOpenSettings}
                            onOpenPreviousStep={() => onGoStep("analysis")}
                        />
                    </div>
                );
            }
            return (
                <div className="studio-step-host">
                    <div className="studio-step-note">旧 V2 项目未接入 2B handoff，继续沿用原剧本 / 分镜工作区；新建项目请先在第二步完成改编规划。</div>
                    <SubViewBar
                        items={[{ key: "script", label: "剧本", icon: <BookOpen className="size-3.5" /> }, { key: "storyboard", label: "分镜", icon: <Clapperboard className="size-3.5" /> }]}
                        active={subView === "storyboard" ? "storyboard" : "script"}
                        onChange={(value) => onGoStep("script", value as DramaSubView)}
                    />
                    {subView === "storyboard" ? (
                        <StudioDirectorWorkspace project={project} episode={episode} onGoWorkspace={onGoWorkspace} />
                    ) : (
                        <StudioScriptWorkspace project={project} episode={episode} onOpenEpisode={onOpenEpisode} onGoWorkspace={onGoWorkspace} />
                    )}
                </div>
            );
        }
        if (location === "review") {
            if (project.adaptation) {
                return (
                    <div className="studio-step-host studio-step-host--stage4">
                        <Stage4ReviewWorkspace
                            project={project}
                            episode={episode}
                            onOpenEpisode={onOpenEpisode}
                            onGoStoryboard={() => onGoStep("script", "storyboard")}
                            onGoVideo={() => onGoStep("video", "video", { afterHandoff: true })}
                            unsavedReason={unsavedReason}
                        />
                    </div>
                );
            }
            return (
                <div className="studio-step-host">
                    <div className="studio-step-note">旧 V2 项目未接入结构化分镜，继续沿用原画面工作区；新建项目请先在第三步生成正式分镜。</div>
                    <StudioPictureWorkspace project={project} episode={episode} onGoWorkspace={onGoWorkspace} onSendToWorkflow={onSendToWorkflow} />
                </div>
            );
        }
        if (location === "video") {
            const gate = videoGate ?? buildStoryboardHandoffGate({ project, episode, unsavedReason });
            return (
                <div className="studio-step-host">
                    <SubViewBar
                        items={[{ key: "video", label: "视频生成", icon: <PlayCircle className="size-3.5" /> }, { key: "sound", label: "声音生成", icon: <Mic className="size-3.5" /> }]}
                        active={subView === "sound" ? "sound" : "video"}
                        onChange={(value) => onGoStep("video", value as DramaSubView)}
                    />
                    {gate.status === "legacy_readonly" ? (
                        <Alert
                            className="stage5-gate-alert"
                            type="warning"
                            showIcon
                            message="旧项目只读 · 第五步以配置视图打开"
                            description="这个项目没有正式分镜和正式交接。模型、账号、参数和范围可以查看与配置，但正式生成会被 4F 预检阻断；已有历史视频与声音记录仍可查看和导出。"
                        />
                    ) : null}
                    {gate.status === "blocked" || gate.status === "stale" ? (
                        <Alert
                            className="stage5-gate-alert"
                            type={gate.status === "stale" ? "warning" : "error"}
                            showIcon
                            message={gate.status === "stale" ? "正式交接已过期 · 第五步仅可配置" : "正式交接尚未完成 · 第五步仅可配置"}
                            description={(
                                <div className="stage5-gate-alert__body">
                                    <p>{gate.status === "stale" ? "正式分镜、审核、连续性、资产或生成输入已经变化，旧交接不能创建新任务。配置仍可查看和保存，正式生成会被预检阻断。" : "第四步最终验收或显式交接尚未通过。配置仍可查看和保存，正式生成会被预检阻断。"}</p>
                                    <div className="stage5-gate-alert__reasons">
                                        {gate.reasons.slice(0, 5).map((reason) => <span key={reason}>{reason}</span>)}
                                        {gate.reasons.length > 5 ? <small>另有 {gate.reasons.length - 5} 项阻塞</small> : null}
                                    </div>
                                    <div className="stage5-return-actions">
                                        <Button size="small" icon={<ArrowRight className="size-3.5" />} onClick={() => onGoStep("review")}>去第四步完成交接</Button>
                                        <Button size="small" onClick={() => onGoStep("script", "storyboard")}>返回分镜设计</Button>
                                    </div>
                                </div>
                            )}
                        />
                    ) : null}
                    {subView === "sound" ? (
                        <StudioSoundWorkspace
                            project={project}
                            episode={episode}
                            gate={gate}
                            unsavedReason={unsavedReason}
                            onGoWorkspace={onGoWorkspace}
                            onGoReview={() => onGoStep("review")}
                            onGoStoryboard={() => onGoStep("script", "storyboard")}
                        />
                    ) : (
                        <StudioVideoWorkspace
                            project={project}
                            episode={episode}
                            gate={gate}
                            unsavedReason={unsavedReason}
                            onGoWorkspace={onGoWorkspace}
                            onGoReview={() => onGoStep("review")}
                            onGoStoryboard={() => onGoStep("script", "storyboard")}
                        />
                    )}
                </div>
            );
        }
        return <StudioAssetsWorkspace project={project} onGoWorkspace={onGoWorkspace} />;
    }

    function SubViewBar({ items, active, onChange }: { items: { key: string; label: string; icon: ReactNode }[]; active: string; onChange: (key: string) => void }) {
        return (
            <div className="studio-subview-bar">
                {items.map((item) => (
                    <button key={item.key} type="button" className={active === item.key ? "is-active" : ""} onClick={() => onChange(item.key)}>
                        {item.icon}
                        {item.label}
                    </button>
                ))}
            </div>
        );
    }
}
