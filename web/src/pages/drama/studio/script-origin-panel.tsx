import { useRef, useState } from "react";
import { App, Alert, Button, Input, Segmented, Tag } from "antd";
import { CheckCircle2, FileUp, Sparkles, Wand2 } from "lucide-react";

import { confirmScriptOrigin, updateScriptOrigin } from "@/lib/studio/flow-actions";
import { scriptConfirmed } from "@/lib/studio/flow";
import { projectModelOption } from "@/lib/studio/model-profile";
import { appendDraftVersion, inspirationToNovel, runInspirationDraft } from "@/lib/studio/script-origin";
import { modelOptionLabel, useConfigStore } from "@/stores/use-config-store";
import { useStudioStore } from "@/stores/use-studio-store";
import type { NovelImportProgress, StudioNovel } from "@/types/novel";
import type { StudioProject } from "@/types/studio";

import { NovelImportPanel } from "./analysis/novel-import-panel";
import { StudioField, StudioModelSelect, StudioPanel } from "./ui";

// 创作起点：上传已有剧本，或输入灵感由用户选定的文本模型生成完整剧本。
// 两条入口都必须由用户确认剧本后才进入分析；生成只产草稿，不自动写原文、不自动分析。

export function StudioScriptOriginPanel({
    project,
    novel,
    importing,
    progress,
    error,
    onFile,
    onPaste,
    onDelete,
    onDismissError,
}: {
    project: StudioProject;
    novel?: StudioNovel;
    importing: boolean;
    progress: NovelImportProgress | null;
    error: string;
    onFile: (file: File) => void;
    onPaste: () => void;
    onDelete: () => void;
    onDismissError: () => void;
}) {
    const { message, modal } = App.useApp();
    const config = useConfigStore((state) => state.config);
    const setNovel = useStudioStore((state) => state.setNovel);
    const setProjectModel = useStudioStore((state) => state.setProjectModel);
    const setStepState = useStudioStore((state) => state.setStepState);
    const setProjectStatus = useStudioStore((state) => state.setProjectStatus);
    const draft = project.scriptOrigin?.inspiration;
    const [mode, setMode] = useState<"upload" | "inspiration">(project.scriptOrigin?.kind === "inspiration" && !novel ? "inspiration" : "upload");
    const [idea, setIdea] = useState(draft?.idea ?? "");
    const [requirements, setRequirements] = useState(draft?.requirements ?? "");
    const [text, setText] = useState(draft?.text ?? "");
    const [busy, setBusy] = useState(false);
    const [runError, setRunError] = useState("");
    const abortRef = useRef<AbortController | null>(null);
    const textOption = projectModelOption(project, "text", config);
    const confirmed = scriptConfirmed(project);

    const saveDraftText = (next: string) => {
        setText(next);
        updateScriptOrigin(project.id, (current) => current?.inspiration
            ? { ...current, inspiration: { ...current.inspiration, text: next, updatedAt: new Date().toISOString() } }
            : current);
    };

    const generate = async () => {
        if (busy) return;
        if (!textOption) {
            message.warning("先选择本项目使用的文本模型");
            return;
        }
        const ok = await new Promise<boolean>((resolve) => {
            modal.confirm({
                title: "用当前文本模型生成完整剧本？",
                content: (
                    <div>
                        <p>模型：{modelOptionLabel(config, textOption)}。这是一次真实文本调用，会消耗该模型额度。</p>
                        <p>生成结果只是草稿，你可以逐字修改；确认剧本之前不会进入分析，也不会生成任何图片。</p>
                    </div>
                ),
                okText: "确认生成",
                cancelText: "取消",
                onOk: () => resolve(true),
                onCancel: () => resolve(false),
            });
        });
        if (!ok) return;
        setBusy(true);
        setRunError("");
        abortRef.current = new AbortController();
        updateScriptOrigin(project.id, (current) => ({
            kind: "inspiration",
            confirmedAt: current?.confirmedAt,
            confirmedHash: current?.confirmedHash,
            updatedAt: new Date().toISOString(),
            inspiration: {
                id: `idea-${Date.now().toString(36)}`,
                idea: idea.trim(),
                requirements: requirements.trim(),
                model: { option: textOption, channelId: "", modelId: "", label: modelOptionLabel(config, textOption) },
                text: "",
                versions: current?.inspiration?.versions ?? [],
                status: "running",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            },
        }));
        try {
            const result = await runInspirationDraft({ project, idea, requirements, signal: abortRef.current.signal });
            setText(result.text);
            updateScriptOrigin(project.id, (current) => ({
                kind: "inspiration",
                confirmedAt: current?.confirmedAt,
                confirmedHash: current?.confirmedHash,
                updatedAt: new Date().toISOString(),
                inspiration: { ...result.draft, text: result.text, status: "ready", versions: current?.inspiration?.versions ?? [] },
            }));
            message.success("剧本草稿已生成，请审核修改后再确认");
        } catch (caught) {
            const reason = caught instanceof Error ? caught.message : String(caught);
            setRunError(reason);
            updateScriptOrigin(project.id, (current) => current?.inspiration
                ? { ...current, inspiration: { ...current.inspiration, status: "failed", error: reason, updatedAt: new Date().toISOString() } }
                : current);
        } finally {
            setBusy(false);
            abortRef.current = null;
        }
    };

    const confirmUpload = () => {
        const result = confirmScriptOrigin(project.id, "upload");
        if (!result.ok) {
            message.error(result.error ?? "确认失败");
            return;
        }
        message.success("剧本已确认，可以开始 AI 分析");
    };

    const confirmInspiration = async () => {
        const body = text.trim();
        if (!body) {
            message.warning("剧本正文为空");
            return;
        }
        if (novel?.status === "ready" && novel.chapters.length) {
            const ok = await new Promise<boolean>((resolve) => {
                modal.confirm({
                    title: "用这份灵感剧本替换当前原文？",
                    content: "旧原文、旧分析、旧资产清单和阶段确认都会被清空；已生成的资产图片与分集内容不会被删除。",
                    okText: "确认替换",
                    cancelText: "取消",
                    onOk: () => resolve(true),
                    onCancel: () => resolve(false),
                });
            });
            if (!ok) return;
        }
        try {
            const nextNovel = inspirationToNovel(body, project.title);
            setNovel(project.id, nextNovel);
            const result = confirmScriptOrigin(project.id, "inspiration");
            if (!result.ok) {
                message.error(result.error ?? "确认失败");
                return;
            }
            setStepState(project.id, "analysis", "pending");
            setProjectStatus(project.id, "draft");
            message.success("灵感剧本已确认为项目原文，可以开始 AI 分析");
        } catch (caught) {
            message.error(caught instanceof Error ? caught.message : "剧本确认失败");
        }
    };

    return (
        <div className="studio-origin">
            <div className="studio-origin__head">
                <Segmented
                    value={mode}
                    onChange={(value) => setMode(value as "upload" | "inspiration")}
                    options={[
                        { value: "upload", label: "上传已有剧本", icon: <FileUp className="size-3.5" /> },
                        { value: "inspiration", label: "灵感创作", icon: <Sparkles className="size-3.5" /> },
                    ]}
                />
                <Tag bordered={false} color={confirmed ? "success" : "warning"}>{confirmed ? "剧本已确认" : "剧本待确认"}</Tag>
            </div>

            {mode === "upload" ? (
                <>
                    <NovelImportPanel subject="剧本" novel={novel} importing={importing} progress={progress} error={error} onFile={onFile} onPaste={onPaste} onDelete={onDelete} onDismiss={onDismissError} />
                    {novel?.status === "ready" && novel.chapters.length ? (
                        <div className="studio-origin__confirm">
                            <span>{confirmed ? `已确认：${new Date(project.scriptOrigin!.confirmedAt!).toLocaleString()}` : "确认剧本后才会进入 AI 分析；确认前不产生任何模型调用。"}</span>
                            <Button type="primary" icon={<CheckCircle2 className="size-4" />} disabled={confirmed} onClick={confirmUpload}>
                                {confirmed ? "已确认" : "确认剧本，进入分析"}
                            </Button>
                        </div>
                    ) : null}
                </>
            ) : (
                <StudioPanel title="灵感创作" extra={<Tag bordered={false}>模型可选</Tag>}>
                    <div className="studio-form-grid">
                        <StudioField label="故事创意" hint="一句话到几百字都可以：题材、主角、核心冲突、想要的爽点。">
                            <Input.TextArea rows={5} value={idea} onChange={(event) => setIdea(event.target.value)} placeholder="例如：落魄剑修被逐出宗门，在山门外卖馄饨，却靠一碗馄饨认出了当年救他的师姐……" />
                        </StudioField>
                        <StudioField label="补充要求（可选）">
                            <Input.TextArea rows={2} value={requirements} onChange={(event) => setRequirements(event.target.value)} placeholder="风格、禁忌、必须出现的场景或道具、结局倾向" />
                        </StudioField>
                        <div className="studio-form-row">
                            <StudioField label="文本模型" hint="使用本项目选定的模型，不强制固定模型。">
                                <StudioModelSelect
                                    config={config}
                                    capability="text"
                                    value={textOption}
                                    allowAuto={false}
                                    onChange={(value) => {
                                        setProjectModel(project.id, "text", value);
                                        message.success("已切换本项目文本模型");
                                    }}
                                />
                            </StudioField>
                            <StudioField label=" ">
                                <div className="studio-button-row">
                                    <Button type="primary" icon={<Wand2 className="size-4" />} loading={busy} onClick={() => void generate()}>
                                        {draft?.text ? "重新生成剧本" : "生成完整剧本"}
                                    </Button>
                                    {busy ? <Button danger onClick={() => abortRef.current?.abort()}>取消</Button> : null}
                                </div>
                            </StudioField>
                        </div>
                    </div>
                    {runError ? <Alert type="error" showIcon message="生成未完成" description={runError} closable onClose={() => setRunError("")} /> : null}
                    {text ? (
                        <>
                            <StudioField label="剧本草稿（可直接修改）" hint={`${text.length.toLocaleString()} 字；确认后才写入项目原文并进入分析。`}>
                                <Input.TextArea rows={16} value={text} onChange={(event) => saveDraftText(event.target.value)} />
                            </StudioField>
                            <div className="studio-origin__confirm">
                                <span>确认即把这份草稿作为项目剧本原文；随后由 AI 分析人物、场景、道具与分集。</span>
                                <div className="studio-button-row">
                                    {draft?.versions.length ? (
                                        <Button
                                            onClick={() => {
                                                const previous = draft.versions[0];
                                                updateScriptOrigin(project.id, (current) => current?.inspiration
                                                    ? { ...current, inspiration: appendDraftVersion({ ...current.inspiration, versions: current.inspiration.versions.slice(1) }, previous.text, "回退上一版") }
                                                    : current);
                                                setText(previous.text);
                                                message.success("已回退到上一版草稿");
                                            }}
                                        >
                                            回退上一版
                                        </Button>
                                    ) : null}
                                    <Button type="primary" icon={<CheckCircle2 className="size-4" />} onClick={() => void confirmInspiration()}>确认剧本，进入分析</Button>
                                </div>
                            </div>
                        </>
                    ) : (
                        <p className="studio-form-hint">还没有草稿。写好创意后点「生成完整剧本」，模型会输出可直接修改的剧本正文。</p>
                    )}
                </StudioPanel>
            )}
        </div>
    );
}