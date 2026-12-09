import { useCallback, useEffect, useMemo, useState } from "react";
import { App, Alert, Button, Checkbox, Input, InputNumber, Segmented, Select, Tag } from "antd";
import { ArrowLeft, ArrowRight, CheckCircle2, CircleHelp, Disc3, Mic, Music, ShieldCheck, XCircle, AlertTriangle } from "lucide-react";

import { audioVoiceOptions } from "@/lib/audio-generation";
import { projectModelOption, effectiveProjectConfig } from "@/lib/studio/model-profile";
import {
    STAGE5_FORMAL_GENERATION_ENABLED,
    STAGE5_HANDOFF_FROZEN_NOTE,
    buildStage5AudioPreflight,
    stage5AudioAdapterSupportsProjectAccount,
    stage5AudioParamFields,
    stage5AudioParamSummary,
    stage5AudioParamValues,
    stage5FrozenConfigChanges,
    stage5ModelMeta,
    stage5ScopeEpisodes,
    stage5ScopeLabel,
    stage5ScopeTargets,
    type Stage5AudioKind,
    type Stage5Check,
    type Stage5ParamField,
    type Stage5ParamValue,
    type Stage5Preflight,
    type Stage5Scope,
} from "@/lib/studio/stage5-workbench";
import { listAccounts, type DoubaoAccount } from "@/services/api/doubao-bridge";
import { useConfigStore } from "@/stores/use-config-store";
import { useStudioStore } from "@/stores/use-studio-store";
import type { StudioEpisode, StudioProject, StudioShot, StudioTaskKind } from "@/types/studio";
import type { StudioStoryboardHandoffGate } from "@/types/studio-production";

import { Stage5TaskList } from "./stage5-task-list";
import { StudioEmpty, StudioField, StudioMediaPreview, StudioModelSelect, StudioStat, StudioStatus } from "./ui";

const AUDIO_TABS = [
    { value: "voices", label: "角色配音" },
    { value: "dialogue", label: "对白" },
    { value: "narration", label: "旁白" },
    { value: "sfx", label: "音效" },
    { value: "bgm", label: "背景音乐" },
];

const AUDIO_SCOPE_OPTIONS: { label: string; value: Stage5Scope }[] = [
    { label: "单镜头", value: "shot" },
    { label: "选中镜头", value: "selected" },
    { label: "整集", value: "episode" },
    { label: "选中集", value: "episodes" },
    { label: "全剧", value: "series" },
];

const AUDIO_TASK_KINDS: StudioTaskKind[] = ["audio"];

function checkTone(status: Stage5Check["status"]) {
    if (status === "pass") return { className: "is-pass", icon: <CheckCircle2 className="size-4" /> };
    if (status === "block") return { className: "is-block", icon: <XCircle className="size-4" /> };
    if (status === "unknown") return { className: "is-unknown", icon: <CircleHelp className="size-4" /> };
    return { className: "is-warn", icon: <AlertTriangle className="size-4" /> };
}

function CheckRow({ check }: { check: Stage5Check }) {
    const tone = checkTone(check.status);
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

function AudioParamControl({ field, value, disabled, onChange }: { field: Stage5ParamField; value: Stage5ParamValue; disabled?: boolean; onChange: (value: Stage5ParamValue) => void }) {
    if (field.type === "select") return <Select disabled={disabled} value={String(value)} options={field.options} onChange={(next) => onChange(next)} />;
    if (field.type === "number" || field.type === "slider") return <InputNumber disabled={disabled} value={Number(value)} min={field.min} max={field.max} step={field.step ?? 1} onChange={(next) => onChange(Number(next ?? field.defaultValue))} style={{ width: "100%" }} />;
    return <Input.TextArea disabled={disabled} rows={2} value={String(value ?? "")} onChange={(event) => onChange(event.target.value)} />;
}

function audioKindForTab(tab: string): Stage5AudioKind | null {
    if (tab === "dialogue") return "dialogue";
    if (tab === "narration") return "narration";
    if (tab === "sfx") return "sfx";
    return null;
}

function matchesAudioKind(shot: StudioShot, kind: Stage5AudioKind) {
    if (kind === "dialogue") return Boolean(shot.line.trim() || shot.speaker.trim());
    if (kind === "narration") return Boolean(shot.narration.trim());
    return Boolean(shot.sfx.trim() || shot.ambience.trim() || shot.sfxRef);
}

function loginLabel(account: DoubaoAccount | undefined, hasAccount: boolean) {
    if (!hasAccount) return "未绑定";
    if (account?.state.loggedIn === true) return "已登录";
    if (account?.state.loggedIn === false) return "未登录";
    return "登录未知";
}

function audioQuotaLabel(account: DoubaoAccount | undefined, hasAccount: boolean) {
    if (!hasAccount) return "未绑定";
    const blocks = [...(account?.state.quotaBlocks ?? []), ...(account?.state.quotaBlock ? [account.state.quotaBlock] : [])];
    if (blocks.some((item) => /audio|音频|语音|tts|配音|voice/i.test(item.capability ?? ""))) return "额度受限";
    return "额度未知";
}

export function StudioSoundWorkspace({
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
    onGoWorkspace: (workspace: "assets" | "director" | "picture" | "video") => void;
    onGoReview: () => void;
    onGoStoryboard: () => void;
}) {
    const { message } = App.useApp();
    const config = useConfigStore((state) => state.config);
    const setProjectModel = useStudioStore((state) => state.setProjectModel);
    const setProjectModelParam = useStudioStore((state) => state.setProjectModelParam);
    const updateSettings = useStudioStore((state) => state.updateSettings);
    const updateProject = useStudioStore((state) => state.updateProject);
    const updateShot = useStudioStore((state) => state.updateShot);
    const bindVoice = useStudioStore((state) => state.bindVoice);

    const [tab, setTab] = useState("voices");
    const [scope, setScope] = useState<Stage5Scope>("shot");
    const [currentShotId, setCurrentShotId] = useState(episode.shots[0]?.id ?? "");
    const [selectedShotIds, setSelectedShotIds] = useState<string[]>(episode.shots[0]?.id ? [episode.shots[0].id] : []);
    const [selectedEpisodeIds, setSelectedEpisodeIds] = useState<string[]>([episode.id]);
    const [accounts, setAccounts] = useState<DoubaoAccount[]>([]);
    const [accountsLoading, setAccountsLoading] = useState(false);
    const [accountsError, setAccountsError] = useState("");
    const [preflight, setPreflight] = useState<Stage5Preflight | null>(null);
    const audioKind = audioKindForTab(tab);

    const audioOption = projectModelOption(project, "audio", config);
    const modelConfig = useMemo(() => effectiveProjectConfig(project, "audio", config), [project, config]);
    const meta = useMemo(() => stage5ModelMeta(modelConfig, "audio", audioOption), [modelConfig, audioOption]);
    const fields = useMemo(() => stage5AudioParamFields(meta), [meta]);
    const values = useMemo(() => stage5AudioParamValues(project, audioOption, fields), [project, audioOption, fields]);
    const targets = useMemo(
        () => stage5ScopeTargets({ project, currentEpisode: episode, scope, selectedEpisodeIds, selectedShotIds, currentShotId }),
        [project, episode, scope, selectedEpisodeIds, selectedShotIds, currentShotId],
    );
    const scopeEpisodes = useMemo(
        () => stage5ScopeEpisodes({ project, currentEpisode: episode, scope, selectedEpisodeIds }),
        [project, episode, scope, selectedEpisodeIds],
    );
    const eligibleTargets = useMemo(() => {
        if (!audioKind) return [];
        return targets.filter(({ shot }) => matchesAudioKind(shot, audioKind));
    }, [audioKind, targets]);
    const episodeTargetCounts = useMemo(() => {
        if (!audioKind) return [];
        return scopeEpisodes.map((item) => {
            const episodeShots = stage5ScopeTargets({ project, currentEpisode: item, scope: "episode" });
            return { episode: item, count: episodeShots.filter(({ shot }) => matchesAudioKind(shot, audioKind)).length };
        });
    }, [audioKind, project, scopeEpisodes]);
    const currentShot = episode.shots.find((shot) => shot.id === currentShotId) ?? episode.shots[0] ?? null;
    const characters = project.assets.filter((asset) => asset.kind === "character" && !asset.archived);
    const lineShots = episode.shots.filter((shot) => shot.line.trim());
    const narrationShots = episode.shots.filter((shot) => shot.narration.trim());
    const sfxShots = episode.shots.filter((shot) => shot.sfx.trim() || shot.ambience.trim() || shot.sfxRef);
    const scopeLabel = preflight?.scopeLabel ?? stage5ScopeLabel({ project, currentEpisode: episode, scope, count: eligibleTargets.length, episodeCount: scopeEpisodes.length });
    const scopeHint = scope === "shot" || scope === "selected" ? `已勾选 ${selectedShotIds.length} 镜` : `已选 ${scopeEpisodes.length} 集`;
    const frozenChanges = useMemo(() => stage5FrozenConfigChanges(project, gate?.handoff), [project, gate?.handoff]);
    const paramsLocked = gate?.status === "ready";
    const audioAdapterSupported = Boolean(audioOption) && stage5AudioAdapterSupportsProjectAccount(audioOption);
    const modelChecks = preflight?.checks.filter((item) => ["model", "channel", "account", "login", "quota", "params", "audio_adapter"].includes(item.key)) ?? [];
    const configurationUsable = preflight ? modelChecks.every((item) => !item.blocking) : meta.registered && meta.ready && fields.length > 0;
    const account = accounts.find((item) => item.id === project.settings.videoAccountId);

    const loadAccounts = useCallback(async () => {
        if (!meta.builtinProvider) {
            setAccounts([]);
            setAccountsError("");
            return;
        }
        setAccountsLoading(true);
        setAccountsError("");
        try {
            setAccounts(await listAccounts(meta.builtinProvider));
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

    useEffect(() => {
        setCurrentShotId(episode.shots[0]?.id ?? "");
        setSelectedShotIds(episode.shots[0]?.id ? [episode.shots[0].id] : []);
        setSelectedEpisodeIds((current) => (current.includes(episode.id) ? current : [...current, episode.id]));
        setPreflight(null);
    }, [episode.id, episode.shots]);

    useEffect(() => {
        if (!episode.shots.some((shot) => shot.id === currentShotId)) setCurrentShotId(episode.shots[0]?.id ?? "");
    }, [currentShotId, episode.shots]);

    const runPreflight = useCallback(() => {
        if (!audioKind) {
            setPreflight(null);
            return;
        }
        setPreflight(buildStage5AudioPreflight({
            project,
            currentEpisode: episode,
            config,
            scope,
            selectedEpisodeIds,
            selectedShotIds,
            currentShotId,
            kind: audioKind,
            accounts,
            unsavedReason,
        }));
    }, [accounts, audioKind, config, currentShotId, episode, project, scope, selectedEpisodeIds, selectedShotIds, unsavedReason]);

    useEffect(() => {
        runPreflight();
    }, [runPreflight]);

    const selectTab = (next: string) => {
        setTab(next);
        setPreflight(null);
        const kind = audioKindForTab(next);
        if (!kind) return;
        setPreflight(buildStage5AudioPreflight({
            project,
            currentEpisode: episode,
            config,
            scope,
            selectedEpisodeIds,
            selectedShotIds,
            currentShotId,
            kind,
            accounts,
            unsavedReason,
        }));
    };

    const handleAudioModel = (value: string) => {
        setProjectModel(project.id, "audio", value);
        setPreflight(null);
    };

    const handleAudioParam = (field: Stage5ParamField, value: Stage5ParamValue) => {
        if (paramsLocked) return;
        if (!project.modelProfiles.selected.audio && audioOption) setProjectModel(project.id, "audio", audioOption);
        setProjectModelParam(project.id, "audio", field.key, value === "" ? undefined : value);
        setPreflight(null);
    };

    const toggleShot = (shotId: string) => {
        setSelectedShotIds((current) => (current.includes(shotId) ? current.filter((id) => id !== shotId) : [...current, shotId]));
    };

    const toggleEpisode = (episodeId: string) => {
        setSelectedEpisodeIds((current) => (current.includes(episodeId) ? current.filter((id) => id !== episodeId) : [...current, episodeId]));
    };

    const formalBlockers = preflight?.checks.filter((item) => item.blocking && ["handoff", "handoff_version", "review", "continuity"].includes(item.key)) ?? [];
    const isVoiceTab = tab === "voices";
    const isBgmTab = tab === "bgm";
    const showShotScope = Boolean(audioKind);

    const preflightBody = preflight ? (
        <>
            <div className="stage5-checks">
                {preflight.checks.map((check) => <CheckRow key={check.key} check={check} />)}
            </div>
            {preflight.warnings.length ? <div className="stage5-warnings">{preflight.warnings.slice(0, 3).map((warning) => <span key={warning}>{warning}</span>)}</div> : null}
            <div className="stage5-formal">
                <Button type="primary" block icon={<ShieldCheck className="size-4" />} disabled={!STAGE5_FORMAL_GENERATION_ENABLED} title="声音生成同样受正式 handoff、审核、连续性、模型和参数预检约束；Stage 5 配置阶段不提交真实音频任务。">
                    {preflight.ready ? "预检通过 · 正式配音待启用" : "正式配音（预检未通过）"}
                </Button>
                <small>{preflight.ready ? "本阶段只完成模型、音色与任务范围配置，不提交真实声音任务。" : preflight.blockers[0]}</small>
            </div>
            {formalBlockers.length ? (
                <div className="stage5-return-actions">
                    <Button size="small" icon={<ArrowLeft className="size-3.5" />} onClick={onGoStoryboard}>返回分镜设计</Button>
                    <Button size="small" icon={<ArrowRight className="size-3.5" />} onClick={onGoReview}>去第四步完成交接</Button>
                </div>
            ) : null}
        </>
    ) : (
        <div className="stage5-inline-loading"><Mic className="size-4" /> {isVoiceTab ? "角色配音页签用于绑定音色，不会创建音频任务。" : isBgmTab ? "背景音乐页签用于记录需求与已导入曲目，当前没有音乐生成模型。" : "切换任务页签后运行声音预检。"}</div>
    );

    return (
        <div className="studio-sound stage5-workbench">
            <div className="studio-workspace-head stage5-head">
                <div>
                    <span className="stage5-kicker">05 · SOUND STUDIO</span>
                    <h2>声音生成工作台</h2>
                    <p>模型、音色与音频参数按项目独立保存。对白、旁白与音效任务分别预检；视频模型通过不代表声音模型通过。</p>
                </div>
                <div className="studio-button-row">
                    <Tag bordered={false}>配置 / 预检阶段</Tag>
                    <Button size="small" onClick={runPreflight} disabled={!audioKind}>
                        运行声音预检
                    </Button>
                </div>
            </div>

            <div className="studio-media-stats stage5-stats">
                <StudioStat label="当前项目" value={project.title} hint={`${project.episodes.length} 集`} />
                <StudioStat label="当前集" value={`第 ${episode.no} 集`} hint={episode.title} />
                <StudioStat label="当前镜头" value={currentShot ? `镜 ${currentShot.no}` : "—"} hint={currentShot ? `${currentShot.seconds}s` : "无镜头"} />
                <StudioStat label="范围 / 预计数量" value={showShotScope ? scopeLabel : "当前页签无任务"} hint={showShotScope ? scopeHint : "角色配音 / 音乐页签不创建任务"} />
            </div>

            <div className="stage5-grid">
                <div className="stage5-main">
                    <section className="stage5-panel">
                        <header className="stage5-panel__head">
                            <div>
                                <span className="stage5-kicker">A · AUDIO MODEL</span>
                                <h3>声音模型与渠道</h3>
                            </div>
                            <div className="stage5-tags">
                                <Tag color={meta.registered ? "success" : "error"} bordered={false}>{meta.registered ? "模型已注册" : "模型未注册"}</Tag>
                                <Tag color={meta.ready ? "success" : "error"} bordered={false}>{meta.ready ? "渠道就绪" : "渠道不可用"}</Tag>
                                <Tag color={audioAdapterSupported ? "success" : "warning"} bordered={false}>{audioAdapterSupported ? "Adapter 支持账号隔离" : "Adapter 阻断内置账号"}</Tag>
                                <Tag color={configurationUsable ? "processing" : "warning"} bordered={false}>{configurationUsable ? "配置可用" : "配置待处理"}</Tag>
                            </div>
                        </header>
                        <div className="stage5-panel__body">
                            <div className="stage5-model-grid">
                                <StudioField label="项目音频模型" hint="与项目视频模型完全独立；真实读取已注册音频模型">
                                    <StudioModelSelect config={config} capability="audio" value={audioOption} onChange={handleAudioModel} allowAuto={false} placeholder="选择项目音频模型" />
                                </StudioField>
                                <StudioField label="项目桥接账号" hint="视频 / 音频共用项目绑定账号；不继承全局账号，不自动换号">
                                    {meta.provider === "builtin" ? (
                                        <div className="stage5-account-row">
                                            <Select
                                                style={{ flex: 1, minWidth: 0 }}
                                                allowClear
                                                showSearch
                                                loading={accountsLoading}
                                                value={project.settings.videoAccountId || undefined}
                                                placeholder={`${meta.accountPool}账号`}
                                                options={accounts.map((item) => ({
                                                    value: item.id,
                                                    label: `${item.name} · ${loginLabel(item, true)} · ${audioQuotaLabel(item, true)}`,
                                                }))}
                                                onChange={(value) => {
                                                    updateSettings(project.id, { videoAccountId: value || "" });
                                                    setPreflight(null);
                                                }}
                                                notFoundContent={accountsLoading ? "读取账号池…" : accountsError || "没有可用的项目账号"}
                                            />
                                            <Tag bordered={false}>{loginLabel(account, Boolean(account))}</Tag>
                                            <Tag bordered={false}>{audioQuotaLabel(account, Boolean(account))}</Tag>
                                        </div>
                                    ) : (
                                        <div className="stage5-account-row">
                                            <span className="stage5-muted">{meta.provider === "channel" ? "普通 API 渠道：使用渠道凭证，不读取浏览器豆包 / Dola 账号池。" : "选择已接入模型后确认渠道凭证。"}</span>
                                        </div>
                                    )}
                                </StudioField>
                                <StudioField label="旁白音色" hint="写入项目设置；进入 4F 生成输入">
                                    <Select
                                        value={project.settings.narratorVoice || ""}
                                        placeholder="未绑定旁白音色"
                                        options={[{ value: "", label: "未绑定" }, ...audioVoiceOptions]}
                                        onChange={(value) => { updateSettings(project.id, { narratorVoice: value }); setPreflight(null); }}
                                    />
                                </StudioField>
                            </div>
                            <div className="stage5-model-meta">
                                <span>渠道：{meta.channelName || "未注册"}</span>
                                <span>账号池：{meta.accountPool}</span>
                                <span>适配：{meta.apiFormat === "gemini" ? "Gemini（请求字段受限）" : "OpenAI 兼容音频字段"}</span>
                                <span>任务：对白 / 旁白 / 音效分别预检</span>
                            </div>
                            <div className="stage5-capability">
                                <Tag bordered={false}>角色音色 {characters.filter((item) => item.voiceId).length} / {characters.length}</Tag>
                                <Tag bordered={false}>对白镜头 {lineShots.length}</Tag>
                                <Tag bordered={false}>旁白镜头 {narrationShots.length}</Tag>
                                <Tag bordered={false}>音效需求 {sfxShots.length}</Tag>
                                <Tag bordered={false}>音乐生成未接入</Tag>
                            </div>
                            <Alert type="info" showIcon message="声音模型独立于视频模型" description="切换视频模型不会改变声音模型；切换声音模型也不会复用视频参数。音频参数按 audio::channel::model 隔离。" />
                            {!audioAdapterSupported && meta.provider === "builtin" ? (
                                <Alert type="warning" showIcon message="内置音频 Adapter 尚未接入项目账号" description="当前音频请求 Adapter 只接受 API 渠道凭证。内置豆包 / Dola 音频模型可以检查账号绑定，但不能创建正式任务；请切换普通 API 音频渠道。" />
                            ) : null}
                            {accountsError ? <Alert type="warning" showIcon message="项目账号池读取失败" description={`${accountsError}。未读取到账号时不会显示可用，也不会回退全局账号。`} /> : null}
                        </div>
                    </section>

                    <section className="stage5-panel">
                        <header className="stage5-panel__head">
                            <div>
                                <span className="stage5-kicker">B · CONTENT</span>
                                <h3>声音任务配置</h3>
                            </div>
                            <Segmented value={tab} onChange={(value) => selectTab(String(value))} options={AUDIO_TABS} />
                        </header>
                        <div className="stage5-panel__body">
                            {showShotScope ? (
                                <>
                                    <div className="stage5-scope-row">
                                        <Segmented value={scope} onChange={(value) => { setScope(value as Stage5Scope); setPreflight(null); }} options={AUDIO_SCOPE_OPTIONS} />
                                        <Tag bordered={false}>{scopeLabel}</Tag>
                                    </div>
                                    {scope === "episodes" ? (
                                        <div className="stage5-scope-episodes">
                                            <span>生成集</span>
                                            <Select
                                                mode="multiple"
                                                value={selectedEpisodeIds}
                                                placeholder="选择要生成的分集"
                                                options={project.episodes.map((item) => ({ value: item.id, label: `第 ${item.no} 集 · ${item.title}` }))}
                                                onChange={(value) => { setSelectedEpisodeIds(value.length ? value : [episode.id]); setPreflight(null); }}
                                                style={{ minWidth: 260 }}
                                            />
                                        </div>
                                    ) : null}
                                    <div className="stage5-content-meta">
                                        <span>项目：{project.title}</span>
                                        <span>当前集：第 {episode.no} 集 · {episode.title}</span>
                                        <span>当前镜头：{currentShot ? `镜 ${currentShot.no}` : "未选择"}</span>
                                        <span>当前选中数量：{selectedShotIds.length}</span>
                                    </div>
                                    {scope === "episodes" || scope === "series" ? (
                                        <div className="stage5-audio-episodes">
                                            {episodeTargetCounts.map(({ episode: item, count }) => (
                                                <div key={item.id} className={item.id === episode.id ? "is-active" : ""}>
                                                    <span>第 {item.no} 集</span>
                                                    <strong>{count}</strong>
                                                    <small>{audioKind === "dialogue" ? "对白镜" : audioKind === "narration" ? "旁白镜" : "音效需求"} · {item.title}</small>
                                                </div>
                                            ))}
                                        </div>
                                    ) : null}
                                    <div className="stage5-audio-shots">
                                        {episode.shots.map((shot) => (
                                            <label key={shot.id} className={`stage5-audio-shot${shot.id === currentShotId ? " is-active" : ""}`} onClick={() => setCurrentShotId(shot.id)}>
                                                <Checkbox checked={selectedShotIds.includes(shot.id)} onClick={(event) => event.stopPropagation()} onChange={() => toggleShot(shot.id)} />
                                                <span>镜 {shot.no}</span>
                                                <strong>{shot.sceneName || "未标场景"}</strong>
                                                <small>{shot.line || shot.narration || shot.sfx || shot.ambience || "无文本"}</small>
                                            </label>
                                        ))}
                                    </div>
                                </>
                            ) : null}

                            {isVoiceTab ? (
                                <div className="stage5-voice-grid">
                                    {characters.map((character) => (
                                        <article key={character.id} className="stage5-voice-card">
                                            <div className="stage5-voice-card__head">
                                                <div className="stage5-voice-card__avatar"><StudioMediaPreview storageKey={character.officialRef} kind="image" /></div>
                                                <div>
                                                    <strong>{character.name}</strong>
                                                    <span>{character.role || "未填身份"}</span>
                                                    <small>{project.episodes.flatMap((item) => item.shots.filter((shot) => shot.speaker === character.name && shot.line.trim())).length} 条台词</small>
                                                </div>
                                            </div>
                                            <StudioField label="绑定音色" hint="跨集生效；修改后已有对白需要重新生成">
                                                <Select
                                                    showSearch
                                                    value={character.voiceId ?? ""}
                                                    options={[{ value: "", label: "未绑定" }, ...audioVoiceOptions]}
                                                    onChange={(value) => {
                                                        bindVoice(project.id, character.id, value);
                                                        message.success("音色已保存；已生成对白需要重新生成才会使用新音色");
                                                    }}
                                                />
                                            </StudioField>
                                            <div className="stage5-voice-card__foot">
                                                {character.audioSampleRef ? <StudioMediaPreview storageKey={character.audioSampleRef} kind="audio" /> : <span className="stage5-muted">还没有音色样本</span>}
                                            </div>
                                        </article>
                                    ))}
                                    {!characters.length ? <StudioEmpty icon={<Mic className="size-8" />} title="还没有人物资产" description="先在资产中心创建人物，再绑定音色。" action={<Button onClick={() => onGoWorkspace("assets")}>去资产中心</Button>} /> : null}
                                </div>
                            ) : null}

                            {tab === "dialogue" ? (
                                <div className="stage5-audio-list">
                                    {lineShots.map((shot) => {
                                        const character = project.assets.find((asset) => asset.kind === "character" && asset.name === shot.speaker);
                                        return (
                                            <article key={shot.id} className="stage5-audio-row">
                                                <header><strong>镜 {shot.no}</strong><Tag bordered={false}>{shot.speaker || "缺说话人"}</Tag><span>{character?.voiceId ? audioVoiceOptions.find((item) => item.value === character.voiceId)?.label ?? character.voiceId : "未绑定音色"}</span><StudioStatus status={shot.audioStatus} /></header>
                                                <p>{shot.line}</p>
                                                <StudioMediaPreview storageKey={shot.audioRef} kind="audio" />
                                            </article>
                                        );
                                    })}
                                    {!lineShots.length ? <StudioEmpty title="这一集没有对白" description="先在导演中心填写台词和说话人。" action={<Button onClick={() => onGoWorkspace("director")}>去导演中心</Button>} /> : null}
                                </div>
                            ) : null}

                            {tab === "narration" ? (
                                <div className="stage5-audio-list">
                                    {narrationShots.map((shot) => (
                                        <article key={shot.id} className="stage5-audio-row">
                                            <header><strong>镜 {shot.no}</strong><span>{audioVoiceOptions.find((item) => item.value === project.settings.narratorVoice)?.label ?? "旁白音色未绑定"}</span><StudioStatus status={shot.narrationStatus} /></header>
                                            <p>{shot.narration}</p>
                                            <StudioMediaPreview storageKey={shot.narrationRef} kind="narration" />
                                        </article>
                                    ))}
                                    {!narrationShots.length ? <StudioEmpty title="这一集没有旁白" description="先在导演中心填写旁白文本。" action={<Button onClick={() => onGoWorkspace("director")}>去导演中心</Button>} /> : null}
                                </div>
                            ) : null}

                            {tab === "sfx" ? (
                                <div className="stage5-audio-list">
                                    <p className="stage5-form-hint">音效生成模型未接入：这里只记录需求，不会用 TTS 伪造音效，也不显示可用的生成按钮。</p>
                                    {sfxShots.map((shot) => (
                                        <article key={shot.id} className="stage5-audio-row">
                                            <header><strong>镜 {shot.no}</strong><StudioStatus status={shot.sfxStatus} /></header>
                                            <div className="stage5-form-row">
                                                <label><span>环境声</span><Input value={shot.ambience} onChange={(event) => updateShot(project.id, episode.id, shot.id, { ambience: event.target.value })} /></label>
                                                <label><span>音效</span><Input value={shot.sfx} onChange={(event) => updateShot(project.id, episode.id, shot.id, { sfx: event.target.value })} /></label>
                                            </div>
                                            {shot.sfxRef ? <StudioMediaPreview storageKey={shot.sfxRef} kind="sfx" /> : null}
                                        </article>
                                    ))}
                                    {!sfxShots.length ? <StudioEmpty title="还没有音效需求" description="在导演中心填写环境声或音效描述。" /> : null}
                                </div>
                            ) : null}

                            {isBgmTab ? (
                                <div className="stage5-bgm">
                                    <StudioField label="配乐需求" hint="记录给后续音乐模型的需求；当前版本不伪装音乐生成">
                                        <Input.TextArea rows={3} value={project.bgmBrief ?? ""} onChange={(event) => updateProject(project.id, { bgmBrief: event.target.value })} placeholder="例如：东方幻想主题，古筝 + 合成器，压迫转悲怆。" />
                                    </StudioField>
                                    <div className="stage5-bgm-grid">
                                        {(project.bgmTracks ?? []).map((track) => (
                                            <article key={track.id} className="stage5-bgm-card">
                                                <header><Disc3 className="size-4" /><strong>{track.name}</strong><Tag bordered={false}>已导入</Tag></header>
                                                <span>{track.purpose || "未填用途"} · {track.mood || "未填情绪"}</span>
                                                <StudioMediaPreview storageKey={track.storageKey} kind="audio" />
                                            </article>
                                        ))}
                                        {!(project.bgmTracks ?? []).length ? <StudioEmpty icon={<Music className="size-8" />} title="还没有已导入 BGM" description="音乐生成模型未接入；当前只保留配乐需求和已有曲目，不创建音乐任务。" /> : null}
                                    </div>
                                </div>
                            ) : null}
                        </div>
                    </section>
                </div>

                <aside className="stage5-side">
                    <section className="stage5-panel">
                        <header className="stage5-panel__head">
                            <div>
                                <span className="stage5-kicker">C · AUDIO PARAMS</span>
                                <h3>音频参数</h3>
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
                                    {fields.map((field) => (
                                        <StudioField key={field.key} label={field.label} hint={field.description}>
                                            <AudioParamControl field={field} value={values[field.key]} disabled={paramsLocked} onChange={(value) => handleAudioParam(field, value)} />
                                        </StudioField>
                                    ))}
                                    <p className="stage5-form-hint">{stage5AudioParamSummary(fields, values)}</p>
                                </div>
                            ) : (
                                <p className="stage5-muted">当前音频模型没有可展示的参数；不会沿用视频参数，也不伪造音频能力。</p>
                            )}
                            <p className="stage5-form-hint">{paramsLocked ? "当前正式交接已冻结音频模型、旁白音色与请求参数；页面展示值与正式请求配置一致。" : STAGE5_HANDOFF_FROZEN_NOTE}</p>
                        </div>
                    </section>

                    <section className="stage5-panel stage5-preflight-panel">
                        <header className="stage5-panel__head">
                            <div>
                                <span className="stage5-kicker">D · AUDIO PREFLIGHT</span>
                                <h3>声音预检</h3>
                            </div>
                            <Tag color={preflight?.ready ? "success" : preflight ? "warning" : "default"} bordered={false}>{preflight?.ready ? "预检通过" : preflight ? "存在阻断" : audioKind ? "待预检" : "当前页签无任务"}</Tag>
                        </header>
                        <div className="stage5-panel__body">{preflightBody}</div>
                    </section>

                    <section className="stage5-panel">
                        <header className="stage5-panel__head">
                            <div>
                                <span className="stage5-kicker">NOTE</span>
                                <h3>准入边界</h3>
                            </div>
                        </header>
                        <div className="stage5-panel__body">
                            <p className="stage5-form-hint">对白 / 旁白使用正式交接中的台词与旁白文本；音效只记录需求，当前没有音效生成模型。所有声音任务都需要正式 handoff、当前版本审核和连续性检查，不能因为视频预检通过而跳过。</p>
                            <Button size="small" onClick={() => onGoWorkspace("video")}>去视频生成工作台</Button>
                        </div>
                    </section>
                </aside>
            </div>

            <section className="stage5-panel stage5-task-panel">
                <Stage5TaskList project={project} kinds={AUDIO_TASK_KINDS} />
            </section>

            <div className="stage5-footer">
                <span>声音工作区与视频工作区共用第五步；没有新增第六步，也不会自动提交任何声音任务。</span>
                <div>
                    <Button size="small" onClick={() => onGoWorkspace("assets")}>检查人物音色</Button>
                    <Button size="small" onClick={() => onGoWorkspace("video")}>去视频生成</Button>
                </div>
            </div>
        </div>
    );
}
