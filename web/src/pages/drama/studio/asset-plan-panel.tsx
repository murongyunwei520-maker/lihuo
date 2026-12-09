import { useMemo, useState } from "react";
import { App, Alert, Button, Input, Popconfirm, Segmented, Tag, Tooltip } from "antd";
import { Boxes, CheckCircle2, Layers, Plus, Sparkles, Trash2, Wand2 } from "lucide-react";

import { acceptEpisodeSuggestion, applyAssetPlan, updateAssetPlan } from "@/lib/studio/flow-actions";
import { effectiveAnalysis, extractAssetPlan, newPlanItem, runAssetProfile } from "@/lib/studio/asset-plan";
import { useStudioStore } from "@/stores/use-studio-store";
import {
    STUDIO_ASSET_KIND_LABEL,
    STUDIO_ASSET_LAYER_HINT,
    STUDIO_ASSET_LAYER_LABEL,
    type StudioAssetKind,
    type StudioAssetPlanItem,
    type StudioProject,
} from "@/types/studio";

import { StudioEmpty, StudioField, StudioPanel } from "./ui";

// 资产清单：AI 从完整剧本提取人物本体 / 服装造型 / 特殊状态 / 场景 / 道具。
// 用户可改可增可删；确认后才落成正式资产，落成只写设定，不生成任何图片。

const KINDS: { value: StudioAssetKind; label: string }[] = [
    { value: "character", label: "人物" },
    { value: "scene", label: "场景" },
    { value: "prop", label: "道具" },
];

export function StudioAssetPlanPanel({ project, onGoAssets }: { project: StudioProject; onGoAssets: () => void }) {
    const { message, modal } = App.useApp();
    const setStepState = useStudioStore((state) => state.setStepState);
    const [kind, setKind] = useState<StudioAssetKind>("character");
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [adding, setAdding] = useState(false);
    const [newName, setNewName] = useState("");
    const plan = project.assetPlan;
    const analysis = useMemo(() => effectiveAnalysis(project), [project]);
    const items = useMemo(() => (plan?.items ?? []).filter((item) => item.kind === kind), [plan, kind]);
    const item = items.find((entry) => entry.id === selectedId) ?? items[0] ?? null;
    const acceptedCount = (plan?.items ?? []).filter((entry) => entry.decision !== "rejected").length;

    const patchItem = (id: string, patch: Partial<StudioAssetPlanItem>) => {
        updateAssetPlan(project.id, (current) => current
            ? { ...current, updatedAt: new Date().toISOString(), items: current.items.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)) }
            : current);
    };

    const extract = () => {
        if (!analysis) {
            message.warning("先完成剧本分析");
            return;
        }
        const next = extractAssetPlan(project, analysis);
        if (!next.items.length) {
            message.warning("分析结果里还没有可提取的人物、场景或道具");
            return;
        }
        updateAssetPlan(project.id, () => next);
        setSelectedId(null);
        message.success(`已提取 ${next.items.length} 项资产设定，可逐项修改后再确认`);
    };

    const enrich = async () => {
        if (!plan || !analysis) {
            message.warning("先提取资产清单");
            return;
        }
        const ok = await new Promise<boolean>((resolve) => {
            modal.confirm({
                title: "AI 补全人物设定档案与分集建议？",
                content: (
                    <div>
                        <p>模型：{project.novelAnalysis?.model.label ?? "项目文本模型"}。这是一次真实文本调用，会消耗额度。</p>
                        <p>只补全人物五官 / 发型 / 体型、分阶段服装造型与特殊状态，并给出建议集数；不会生成图片，也不会自动进入分集生产。</p>
                    </div>
                ),
                okText: "确认补全",
                cancelText: "取消",
                onOk: () => resolve(true),
                onCancel: () => resolve(false),
            });
        });
        if (!ok) return;
        setBusy(true);
        try {
            const result = await runAssetProfile({ project, plan });
            updateAssetPlan(project.id, (current) => current
                ? { ...current, items: result.items, episodeSuggestion: result.episodeSuggestion ?? current.episodeSuggestion, updatedAt: new Date().toISOString() }
                : current);
            message.success("人物设定档案已补全，请审核后再确认建档");
            result.warnings.forEach((warning) => message.warning(warning));
        } catch (caught) {
            message.error(caught instanceof Error ? caught.message : "补全失败");
        } finally {
            setBusy(false);
        }
    };

    const apply = async () => {
        const ok = await new Promise<boolean>((resolve) => {
            modal.confirm({
                title: "确认资产设定并建档？",
                content: `将把 ${acceptedCount} 项资产写入项目资产库。这一步只保存设定，不生成图片、不消耗额度；图片生成在资产库里逐个选择形式后进行。`,
                okText: "确认建档",
                cancelText: "取消",
                onOk: () => resolve(true),
                onCancel: () => resolve(false),
            });
        });
        if (!ok) return;
        const result = applyAssetPlan(project.id);
        if (!result.ok) {
            message.error(result.error ?? "建档失败");
            return;
        }
        setStepState(project.id, "assets", "waiting_review");
        message.success(`资产已建档：新增 ${result.created ?? 0} 项，更新 ${result.updated ?? 0} 项`);
    };

    const addItem = () => {
        if (!newName.trim()) {
            message.warning("先填写名称");
            return;
        }
        const created = newPlanItem(kind, newName);
        updateAssetPlan(project.id, (current) => current
            ? { ...current, updatedAt: new Date().toISOString(), items: [...current.items, created] }
            : { version: 1, updatedAt: new Date().toISOString(), items: [created] });
        setNewName("");
        setAdding(false);
        setSelectedId(created.id);
    };

    return (
        <div className="studio-asset-plan">
            <div className="studio-workspace-head">
                <div>
                    <h2>资产提取与确认</h2>
                    <p>先形成统一人物设定档案，再生成角色视觉资产。同一人物的本体、服装造型与特殊状态分开管理，全剧不换脸。</p>
                </div>
                <div className="studio-button-row">
                    <Button icon={<Boxes className="size-4" />} onClick={extract} disabled={!analysis}>
                        {plan ? "按分析重新提取" : "从分析提取资产"}
                    </Button>
                    <Button icon={<Wand2 className="size-4" />} loading={busy} disabled={!plan} onClick={() => void enrich()}>AI 补全设定与分集建议</Button>
                    <Button type="primary" icon={<CheckCircle2 className="size-4" />} disabled={!plan || !acceptedCount} onClick={() => void apply()}>
                        {plan?.appliedAt ? "重新确认并建档" : "确认设定并建档"}
                    </Button>
                </div>
            </div>

            {!plan ? (
                <StudioEmpty
                    icon={<Layers className="size-9" />}
                    title="还没有资产清单"
                    description={analysis ? "从剧本分析结果提取人物、场景与道具；提取不消耗额度。" : "先完成剧本分析，AI 才能提取人物、场景与道具。"}
                    action={analysis ? <Button type="primary" onClick={extract}>从分析提取资产</Button> : undefined}
                />
            ) : (
                <>
                    {plan.episodeSuggestion ? (
                        <Alert
                            type="info"
                            showIcon
                            message={`AI 建议分集：${plan.episodeSuggestion.count} 集`}
                            description={
                                <div className="studio-button-row">
                                    <span>{plan.episodeSuggestion.reason}</span>
                                    <Button size="small" disabled={Boolean(plan.episodeSuggestion.acceptedAt)} onClick={() => {
                                        const result = acceptEpisodeSuggestion(project.id);
                                        if (result.ok) message.success(`分集规划已设为 ${plan.episodeSuggestion!.count} 集`);
                                        else message.error(result.error ?? "采纳失败");
                                    }}>{plan.episodeSuggestion.acceptedAt ? "已采纳" : "采纳为分集规划"}</Button>
                                </div>
                            }
                        />
                    ) : null}
                    {plan.appliedAt ? (
                        <Alert
                            type="success"
                            showIcon
                            message={`资产已建档：${new Date(plan.appliedAt).toLocaleString()}`}
                            description={
                                <div className="studio-button-row">
                                    <span>到资产库选择人物生成形式并出图，确认资产后才放行分集与分镜生产。</span>
                                    <Button size="small" type="primary" onClick={onGoAssets}>去资产库</Button>
                                </div>
                            }
                        />
                    ) : null}

                    <div className="studio-assets-body">
                        <aside className="studio-asset-list">
                            <div className="studio-asset-list__head">
                                <Segmented size="small" value={kind} onChange={(value) => { setKind(value as StudioAssetKind); setSelectedId(null); }} options={KINDS} />
                                <Button size="small" type="primary" icon={<Plus className="size-3.5" />} onClick={() => setAdding(true)}>新建</Button>
                            </div>
                            <div className="studio-asset-list__scroll">
                                {items.map((entry) => (
                                    <button key={entry.id} type="button" className={`studio-asset-item${item?.id === entry.id ? " is-active" : ""}${entry.decision === "rejected" ? " is-rejected" : ""}`} onClick={() => setSelectedId(entry.id)}>
                                        <span className="studio-asset-item__meta">
                                            <strong>{entry.name}</strong>
                                            <small>{entry.layer ? STUDIO_ASSET_LAYER_LABEL[entry.layer] : STUDIO_ASSET_KIND_LABEL[entry.kind]}{entry.stageLabel ? ` · ${entry.stageLabel}` : ""}</small>
                                            <em>{entry.decision === "rejected" ? "不生成" : entry.assetId ? "已建档" : "待确认"}</em>
                                        </span>
                                    </button>
                                ))}
                                {!items.length ? <StudioEmpty title={`还没有${STUDIO_ASSET_KIND_LABEL[kind]}提案`} description="可以从分析提取，或手动新建。" /> : null}
                            </div>
                        </aside>

                        {item ? (
                            <div className="studio-asset-detail">
                                <StudioPanel
                                    title={item.name}
                                    extra={
                                        <div className="studio-button-row">
                                            {item.layer ? <Tooltip title={STUDIO_ASSET_LAYER_HINT[item.layer]}><Tag bordered={false}>{STUDIO_ASSET_LAYER_LABEL[item.layer]}</Tag></Tooltip> : null}
                                            <Button size="small" onClick={() => patchItem(item.id, { decision: item.decision === "rejected" ? "pending" : "rejected" })}>
                                                {item.decision === "rejected" ? "恢复生成" : "不生成"}
                                            </Button>
                                            <Popconfirm title="从清单删除这一项？" description="已建档的正式资产不会被删除。" onConfirm={() => {
                                                updateAssetPlan(project.id, (current) => current ? { ...current, items: current.items.filter((entry) => entry.id !== item.id), updatedAt: new Date().toISOString() } : current);
                                                setSelectedId(null);
                                            }} okText="删除">
                                                <Button size="small" danger type="text" icon={<Trash2 className="size-3.5" />} />
                                            </Popconfirm>
                                        </div>
                                    }
                                >
                                    <div className="studio-form-grid">
                                        <div className="studio-form-row">
                                            <StudioField label="名称"><Input value={item.name} onChange={(event) => patchItem(item.id, { name: event.target.value })} /></StudioField>
                                            <StudioField label={item.kind === "character" ? "身份 / 定位" : "归属 / 用途"}><Input value={item.role} onChange={(event) => patchItem(item.id, { role: event.target.value })} /></StudioField>
                                        </div>
                                        {item.kind === "character" ? (
                                            <>
                                                {item.layer !== "identity" ? (
                                                    <div className="studio-form-row">
                                                        <StudioField label="剧情阶段"><Input value={item.stageLabel ?? ""} onChange={(event) => patchItem(item.id, { stageLabel: event.target.value })} placeholder="第 5 集 · 黑衣" /></StudioField>
                                                        <StudioField label="适用集数" hint="用逗号分隔，例如 5,6,7">
                                                            <Input
                                                                value={(item.episodeNos ?? []).join(",")}
                                                                onChange={(event) => patchItem(item.id, {
                                                                    episodeNos: event.target.value.split(/[,，\s]+/).map((part) => Number(part)).filter((no) => Number.isInteger(no) && no > 0),
                                                                })}
                                                            />
                                                        </StudioField>
                                                    </div>
                                                ) : null}
                                                <StudioField label={item.layer === "identity" ? "人物设定（不含单集服装）" : "造型 / 状态说明"}>
                                                    <Input.TextArea rows={3} value={item.description} onChange={(event) => patchItem(item.id, { description: event.target.value })} />
                                                </StudioField>
                                                {item.layer === "identity" ? (
                                                    <>
                                                        <div className="studio-form-row">
                                                            <StudioField label="年龄感"><Input value={item.age} onChange={(event) => patchItem(item.id, { age: event.target.value })} /></StudioField>
                                                            <StudioField label="脸型与五官"><Input value={item.face} onChange={(event) => patchItem(item.id, { face: event.target.value })} placeholder="全剧固定的识别点" /></StudioField>
                                                        </div>
                                                        <div className="studio-form-row">
                                                            <StudioField label="发型发色"><Input value={item.hair} onChange={(event) => patchItem(item.id, { hair: event.target.value })} /></StudioField>
                                                            <StudioField label="体型身高"><Input value={item.body} onChange={(event) => patchItem(item.id, { body: event.target.value })} /></StudioField>
                                                        </div>
                                                    </>
                                                ) : null}
                                                <StudioField label={item.layer === "identity" ? "默认服装" : "本阶段服装"}>
                                                    <Input value={item.costume} onChange={(event) => patchItem(item.id, { costume: event.target.value })} />
                                                </StudioField>
                                            </>
                                        ) : null}
                                        {item.kind === "scene" ? (
                                            <>
                                                <StudioField label="场景设定"><Input.TextArea rows={3} value={item.description} onChange={(event) => patchItem(item.id, { description: event.target.value })} /></StudioField>
                                                <div className="studio-form-row">
                                                    <StudioField label="空间布局"><Input value={item.layout} onChange={(event) => patchItem(item.id, { layout: event.target.value })} /></StudioField>
                                                    <StudioField label="环境氛围"><Input value={item.environment} onChange={(event) => patchItem(item.id, { environment: event.target.value })} /></StudioField>
                                                </div>
                                                <StudioField label="主要材质"><Input value={item.material} onChange={(event) => patchItem(item.id, { material: event.target.value })} /></StudioField>
                                            </>
                                        ) : null}
                                        {item.kind === "prop" ? (
                                            <>
                                                <StudioField label="道具 / 武器设定"><Input.TextArea rows={3} value={item.description} onChange={(event) => patchItem(item.id, { description: event.target.value })} /></StudioField>
                                                <StudioField label="材质"><Input value={item.material} onChange={(event) => patchItem(item.id, { material: event.target.value })} /></StudioField>
                                            </>
                                        ) : null}
                                        {item.source ? <p className="studio-form-hint">来源：剧本分析对象 {item.source.id}；修改只影响本项目资产设定，不改写原文。</p> : null}
                                    </div>
                                </StudioPanel>
                            </div>
                        ) : (
                            <div className="studio-asset-detail studio-asset-detail--empty">
                                <StudioEmpty icon={<Sparkles className="size-9" />} title="选择一项资产设定" description="左侧选择后可编辑名称、设定与剧情阶段。" />
                            </div>
                        )}
                    </div>
                </>
            )}

            {adding ? (
                <div className="studio-origin__confirm">
                    <Input value={newName} onChange={(event) => setNewName(event.target.value)} placeholder={`新建${STUDIO_ASSET_KIND_LABEL[kind]}名称`} onPressEnter={addItem} />
                    <div className="studio-button-row">
                        <Button onClick={() => { setAdding(false); setNewName(""); }}>取消</Button>
                        <Button type="primary" onClick={addItem}>添加到清单</Button>
                    </div>
                </div>
            ) : null}
        </div>
    );
}