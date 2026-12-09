import { App, Button, Dropdown, Input, InputNumber, Tooltip } from "antd";
import { ArrowUp, Clapperboard, Clock3, Image, LayoutGrid, Link2, Paperclip, Plus, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { APP_BRAND } from "@/constant/app";
import type { CanvasTheme } from "@/lib/canvas-theme";
import { videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { movraAgent, type AgentCanvasTool, type AgentMode, type AgentThread } from "@/services/api/movra-agent";
import { getMediaUrl } from "@/services/api/lihuo-server";
import { ensureCloudKey, uploadBlob } from "@/services/cloud-media";
import { getImageBlob } from "@/services/image-storage";
import { useAgentStore } from "@/stores/use-agent-store";
import { useAuthStore } from "@/stores/use-auth-store";
import { CanvasNodeType } from "@/types/canvas";

const name = `${APP_BRAND.name} Agent`;
const autoName = `${APP_BRAND.name} Auto`;
const modes: Array<[AgentMode, string, string]> = [
    ["auto", "自动执行", "按需自主操作当前画布"],
    ["step", "逐步确认", "确认每项画布写入后执行"],
    ["plan", "规划模式", "查看方案，确认后再执行"],
    ["chat", "对话模式", "对话与建议，不修改画布"],
];
const shortcuts = [
    [LayoutGrid, "拆解分镜", "请把下面的故事拆解成分镜，逐镜给出景别、画面和动作。\n\n"],
    [Image, "构思图片", "请帮我设计一张图片，先给出画面构图、光线和可用于生成的提示词。\n\n"],
    [Sparkles, "发散创意", "请围绕下面的主题给出三个可落地的创作方向。\n\n"],
    [Clapperboard, "写短片脚本", "请为下面的主题写一个短视频脚本，包含镜头、动作和旁白。\n\n"],
] as const;
const underway = (thread?: AgentThread) => Boolean(thread?.turn && !["done", "failed", "cancelled"].includes(thread.turn.status));
const detail = (label: string, description: string) => <div className="py-1"><div>{label}</div><div className="text-xs opacity-65">{description}</div></div>;

async function applyTool(project: string, tool: AgentCanvasTool, signal: AbortSignal, onProgress: (value: string) => void) {
    const canvas = useAgentStore.getState().canvasContext;
    if (!canvas || canvas.snapshot.projectId !== project) return false;
    const { nodes, connections } = canvas.snapshot;
    if (tool.name !== "canvas_connect_nodes") {
        if (nodes.some((node) => node.id === tool.nodeId)) return true;
        const right = nodes.reduce((x, node) => Math.max(x, node.position.x + node.width + 32), 0);
        if (tool.name === "canvas_add_node") {
            canvas.applyOps([{ type: "add_node", id: tool.nodeId, nodeType: CanvasNodeType.Text, title: tool.title, x: right, y: 0,
                metadata: { content: tool.text } }]);
        } else {
            const clips = tool.nodeIds.flatMap((id) => nodes.filter((node) => node.id === id && node.type === CanvasNodeType.Video));
            if (clips.length !== tool.nodeIds.length) return false;
            const { mergeCanvasVideoNodes } = await import("@/lib/canvas/merge-video");
            const video = await mergeCanvasVideoNodes(clips, signal, onProgress);
            signal.throwIfAborted();
            const target = useAgentStore.getState().canvasContext;
            if (target?.snapshot.projectId !== project) return false;
            target.applyOps([{ type: "add_node", id: tool.nodeId, nodeType: CanvasNodeType.Video, title: "合并视频", x: right, y: 0,
                metadata: videoMetadata(video) }]);
        }
        return true;
    }
    if (tool.fromNodeId === tool.toNodeId || ![tool.fromNodeId, tool.toNodeId].every((id) => nodes.some((node) => node.id === id))) return false;
    if (!connections.some((connection) => connection.fromNodeId === tool.fromNodeId && connection.toNodeId === tool.toNodeId)) {
        canvas.applyOps([{ type: "connect_nodes", id: tool.id, fromNodeId: tool.fromNodeId, toNodeId: tool.toNodeId }]);
    }
    return true;
}

export function MovraAgentPanel({ project, theme }: { project: string; theme: CanvasTheme }) {
    const { modal } = App.useApp();
    const close = useAgentStore((state) => state.closePanel);
    const userId = useAuthStore((state) => state.user?.id);
    const canvas = useAgentStore((state) => state.canvasContext);
    const nodes = canvas?.snapshot.projectId === project ? canvas.snapshot.nodes : [];
    const [thread, setThread] = useState<AgentThread>();
    const current = useRef<AgentThread | undefined>(undefined);
    const [draft, setDraft] = useState("");
    const [mode, setMode] = useState<AgentMode>(project ? "step" : "chat");
    const [skill, setSkill] = useState("auto");
    const [model, setModel] = useState("auto");
    const [collaborate, setCollaborate] = useState(false);
    const [budget, setBudget] = useState(0);
    const [files, setFiles] = useState<File[]>([]);
    const [references, setReferences] = useState<string[]>([]);
    const [delta, setDelta] = useState("");
    const [progress, setProgress] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [page, setPage] = useState(1);
    const operation = useRef<AbortController | null>(null);
    const attachment = useRef<HTMLInputElement>(null);
    const list = useRef<HTMLDivElement>(null);
    const following = useRef(true);
    const options = useQuery({ queryKey: ["movra-agent-options", userId], queryFn: movraAgent.options, enabled: Boolean(userId) });
    const history = useQuery({ queryKey: ["movra-agent-history", userId, project, page], queryFn: () => movraAgent.history(project, page),
        enabled: Boolean(userId && historyOpen) });
    const available = options.data;
    const imageReferences = nodes.filter((node) => references.includes(node.id) && node.type === CanvasNodeType.Image);

    useEffect(() => () => operation.current?.abort(), []);
    useEffect(() => {
        if (list.current && following.current) list.current.scrollTop = list.current.scrollHeight;
    }, [delta, thread?.items.length, thread?.turn?.status]);

    const show = (next?: AgentThread) => {
        current.current = next;
        setThread(next);
        setDelta("");
    };
    const run = async (work: (signal: AbortSignal) => Promise<void>) => {
        if (operation.current) return;
        const controller = new AbortController();
        operation.current = controller;
        setBusy(true);
        setError("");
        try {
            await work(controller.signal);
        } catch (failure) {
            if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "请求未完成");
        } finally {
            if (operation.current === controller) {
                operation.current = null;
                setBusy(false);
            }
        }
    };
    const advance = async (first: AgentThread, signal: AbortSignal) => {
        let next = first;
        const action = async (type: string, extra?: object) => {
            next = await movraAgent.action(next, type, signal, (event) => {
                if ("thread" in event) show(event.thread);
                else setDelta((text) => text + event.delta);
            }, extra);
            show(next);
        };
        while (!signal.aborted) {
            if (next.turn?.status === "ready") {
                await action("next");
            } else if (next.turn?.tool && ["tool", "applying"].includes(next.turn.status)) {
                const tool = next.turn.tool;
                const context = useAgentStore.getState().canvasContext;
                if (context?.snapshot.projectId !== project || next.projectId !== project) return;
                if (next.turn.status === "tool") {
                    await action("claim", { project, toolId: tool.id });
                    signal.throwIfAborted();
                } else {
                    // 仅在服务端已发出操作且浏览器可辨识相同产物时恢复回执。
                    const alreadyApplied = tool.name !== "canvas_connect_nodes"
                        ? context.snapshot.nodes.some((node) => node.id === tool.nodeId)
                        : context.snapshot.connections.some((edge) => edge.fromNodeId === tool.fromNodeId && edge.toNodeId === tool.toNodeId);
                    if (!alreadyApplied) {
                        setError("尚未发现此操作的产物。可等待原画布完成，或取消任务。");
                        return;
                    }
                    await action("result", { project, toolId: tool.id, applied: true });
                    continue;
                }
                let applied = false;
                try {
                    applied = await applyTool(project, tool, signal, setProgress);
                } catch (failure) {
                    if (!signal.aborted) setError(failure instanceof Error ? failure.message : "画布操作失败");
                } finally {
                    setProgress("");
                }
                signal.throwIfAborted();
                await action("result", { project, toolId: tool.id, applied });
            } else return;
        }
    };
    const onAction = (action: string) => {
        void run(async (signal) => {
            const active = current.current;
            if (!active) return;
            if (action === "continue") return advance(active, signal);
            const next = await movraAgent.action(active, action, signal, () => undefined);
            show(next);
            await advance(next, signal);
        });
    };
    const submit = () => {
        if (busy || underway(thread) || !draft.trim() || !available?.enabled) return;
        const send = () => run(async (signal) => {
            const selected = references.flatMap((id) => {
                const node = nodes.find((item) => item.id === id);
                if (!node) return [];
                return [{ id, type: node.type, title: node.title, text: node.type === CanvasNodeType.Text ? node.metadata?.content : undefined }];
            });
            const attachments = [];
            for (const file of files) {
                signal.throwIfAborted();
                const upload = await uploadBlob(file);
                attachments.push({ key: upload.key, name: file.name });
            }
            for (const node of imageReferences) {
                signal.throwIfAborted();
                const storageKey = node.metadata?.storageKey;
                const key = storageKey ? await ensureCloudKey(storageKey) : "";
                if (key && await getMediaUrl(key).then(() => true, () => false)) {
                    attachments.push({ key, name: node.title });
                    continue;
                }
                const src = node.metadata?.content ?? "";
                const blob = storageKey ? await getImageBlob(storageKey) : /^(blob:|data:image\/)/.test(src)
                    ? await fetch(src, { signal }).then((response) => response.blob()) : null;
                if (!blob) throw new Error(`无法读取引用图片「${node.title}」`);
                attachments.push({ key: (await uploadBlob(blob)).key, name: node.title });
            }
            signal.throwIfAborted();
            following.current = true;
            const next = await movraAgent.turn(thread?.id ?? crypto.randomUUID(), {
                turnId: crypto.randomUUID(), revision: thread?.revision ?? 0, project, prompt: draft, attachments, budget, mode, skill, model, collaborate,
                canvas: project ? { title: canvas?.snapshot.title, nodes: nodes.map(({ id, type, title }) => ({ id, type, title })), references: selected } : undefined,
            });
            signal.throwIfAborted();
            show(next);
            setDraft("");
            setFiles([]);
            setReferences([]);
            void history.refetch();
            await advance(next, signal);
        });
        if (budget > 0) modal.confirm({ title: "确认本次费用上限", content: `授权本次模型调用累计使用最多 ${budget} 分，按实际用量结算。`,
            okText: "确认并发送", cancelText: "返回", onOk: () => { void send(); } });
        else void send();
    };
    const stop = async () => {
        const active = current.current;
        if (!active || !underway(active)) {
            operation.current?.abort();
            return;
        }
        try {
            const latest = await movraAgent.thread(active.id);
            if (current.current?.id !== latest.id || current.current.turn?.id !== latest.turn?.id) return;
            if (underway(latest)) {
                const next = await movraAgent.action(latest, "cancel", new AbortController().signal, () => undefined);
                operation.current?.abort();
                show(next);
            } else show(latest);
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : "无法取消任务");
        }
    };
    const reset = () => { show(); setDraft(""); setFiles([]); setReferences([]); setError(""); setHistoryOpen(false); };
    const turn = thread?.turn;
    const sendEnabled = Boolean(draft.trim() && !busy && !underway(thread) && available?.enabled &&
        available.models.some((item) => item.allowed && (model === "auto" || model === item.id) &&
            (mode === "chat" || item.tools) && ((!files.length && !imageReferences.length) || item.vision)));
    const dropdown = (label: string, options: Array<{ key: string; label: React.ReactNode; disabled?: boolean }>, select: (id: string) => void) =>
        <Dropdown trigger={["click"]} menu={{ items: options, onClick: ({ key }) => select(key) }}><Button size="small" type="text" disabled={busy}>{label}</Button></Dropdown>;
    return <section className="flex h-full min-h-0 w-full flex-col text-[13px]" aria-label={name}>
        <header className="flex h-12 shrink-0 items-center gap-1 px-3">
            <span className="mr-auto truncate font-medium">{name}</span>
            <Tooltip title="历史会话"><Button type="text" aria-label="历史会话" icon={<Clock3 size={16} />} disabled={busy} onClick={() => setHistoryOpen(!historyOpen)} /></Tooltip>
            <Tooltip title="新建会话"><Button type="text" aria-label="新建会话" icon={<Plus size={17} />} disabled={busy} onClick={reset} /></Tooltip>
            <Tooltip title="关闭"><Button type="text" aria-label="关闭智能体" icon={<X size={16} />} onClick={close} /></Tooltip>
        </header>
        {historyOpen ? <div className="min-h-0 flex-1 overflow-auto p-3">
            <h2 className="mb-2 text-sm font-medium">历史会话</h2>
            {history.isPending ? <p>正在加载…</p> : history.isError ? <Button onClick={() => void history.refetch()}>重新加载</Button> : null}
            {history.data?.items.map((item) => <Button className="mb-1 block !w-full !text-left" key={item.id} type="text" onClick={() => void run(async (signal) => {
                const next = await movraAgent.thread(item.id);
                if (signal.aborted || next.projectId !== project) return;
                show(next);
                setHistoryOpen(false);
            })}>{item.title}</Button>)}
            {!history.data?.items.length && !history.isPending && !history.isError ? <p>这一页没有会话</p> : null}
            <div className="mt-2 flex gap-2"><Button size="small" disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</Button>
                <Button size="small" disabled={!history.data?.items.length} onClick={() => setPage(page + 1)}>下一页</Button></div>
        </div> : <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-4" onScroll={() => {
            const box = list.current;
            if (box) following.current = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
        }}>
            {!thread?.items.length ? <div className="flex min-h-full flex-col justify-center gap-4 py-6">
                <h2 className="text-[24px] leading-tight font-medium">今天想做什么？</h2>
                <div className="grid grid-cols-2 gap-2">
                    {shortcuts.map(([Icon, title, prompt]) => <button type="button" key={title}
                        className="flex min-h-12 items-center gap-2 rounded-lg border px-2 text-left hover:bg-[var(--agent-hover)]"
                        style={{ borderColor: theme.node.stroke, color: theme.node.text, "--agent-hover": theme.toolbar.itemHover } as React.CSSProperties}
                        onClick={() => setDraft(prompt)}><Icon size={15} style={{ color: theme.canvas.relationText }} />{title}</button>)}
                </div>
            </div> : <div className="space-y-4 py-3">
                {thread.items.map((item) => <article key={`${item.turnId}:${item.id}`} className="space-y-1">
                    <div className="text-xs font-medium" style={{ color: theme.node.muted }}>
                        {{ user: "你", assistant: name, plan: "任务计划", tool: "画布操作" }[item.role]}
                    </div>
                    <div className="whitespace-pre-wrap break-words leading-relaxed">{item.text}</div>
                    {item.attachments?.map((file, index) => <div key={`${file.key}:${index}`} className="text-xs" style={{ color: theme.canvas.relationText }}>{file.name}</div>)}
                    {item.nodeIds?.map((id) => nodes.some((node) => node.id === id) && <Button key={id} size="small" type="link"
                        onClick={() => canvas?.focusNode?.(id)}>定位{nodes.find((node) => node.id === id)?.title}</Button>)}
                </article>)}
                {delta ? <div aria-live="off" className="whitespace-pre-wrap break-words leading-relaxed">{delta}</div> : null}
                {turn?.status === "running" || progress ? <p role="status">{progress || "模型正在处理…"}</p> : null}
                {turn?.status === "cancelled" ? <p role="status">任务已取消</p> : null}
                {turn?.error ? <p role="alert">{turn.error}</p> : null}
                {turn?.status === "plan" || turn?.status === "approval" ? <div className="space-y-2 rounded-lg border p-3" style={{ borderColor: theme.canvas.selectionStroke }}>
                    <div>{turn.status === "plan" ? "确认执行计划" : turn.tool?.name === "canvas_add_node" ? `添加文本节点「${turn.tool.title}」` : turn.tool?.name === "canvas_merge_video" ? `合并 ${turn.tool.nodeIds.length} 段视频` : "连接指定画布节点"}</div>
                    {turn.tool?.name === "canvas_add_node" ? <div className="line-clamp-4 whitespace-pre-wrap">{turn.tool.text}</div> : null}
                    <Button size="small" disabled={busy} onClick={() => onAction("approve")}>确认并继续</Button>
                </div> : null}
                {turn?.status === "failed" ? <Button size="small" disabled={busy} onClick={() => onAction("retry")}>重试</Button> : null}
                {turn && ["ready", "tool", "applying"].includes(turn.status) && !busy ?
                    <Button size="small" onClick={() => onAction("continue")}>继续任务</Button> : null}
                {turn ? <div className="text-xs" style={{ color: theme.node.muted }}>已结算 {turn.spent} 分 · 已授权 {turn.budget} 分
                    {project && canvas?.canUndo ? <Button size="small" type="link" onClick={() => {
                        if (!canvas.undoOps()) setError("画布已发生其他修改，无法安全撤销这次操作");
                    }}>撤销上次操作</Button> : null}
                </div> : null}
            </div>}
        </div>}
        <div className="shrink-0 space-y-2 p-3">
            {!userId ? <a href="/login">登录后使用 {name}</a> : options.isError ? <Button size="small" onClick={() => void options.refetch()}>重新加载模型与技能</Button>
                : available && (!available.enabled || !available.models.some((item) => item.allowed)) ? <p role="status">暂时没有可用模型，请联系管理员启用渠道。</p> : null}
            {error ? <div role="alert">{error}{thread && <Button size="small" type="link" onClick={() => void run(async () => show(await movraAgent.thread(thread.id)))}>重新加载会话</Button>}</div> : null}
            <div className="rounded-xl border p-2" style={{ borderColor: theme.node.stroke }}>
                <div className="flex flex-wrap gap-1">
                    {files.map((file, index) => <Button size="small" type="text" key={`${file.name}:${index}`} onClick={() => setFiles(files.filter((_, i) => i !== index))}>{file.name} ×</Button>)}
                    {references.map((id) => <Button size="small" type="text" key={id} style={{ color: theme.canvas.relationText }}
                        onClick={() => setReferences(references.filter((value) => value !== id))}>@{nodes.find((node) => node.id === id)?.title ?? id} ×</Button>)}
                </div>
                <Input.TextArea variant="borderless" autoSize={{ minRows: 2, maxRows: 6 }} aria-label="创作需求" placeholder="描述你的需求，或引用画布节点…"
                    value={draft} onChange={(event) => setDraft(event.target.value)} onPressEnter={(event) => {
                        if (event.shiftKey || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        submit();
                    }} />
                <div className="flex flex-wrap items-center gap-1">
                    <input hidden ref={attachment} type="file" accept="image/*" multiple onChange={(event) => {
                        setFiles((old) => [...old, ...Array.from(event.target.files ?? [])]);
                        event.target.value = "";
                    }} />
                    <Tooltip title="上传图片素材"><Button size="small" type="text" disabled={busy} aria-label="上传素材" icon={<Paperclip size={15} />} onClick={() => attachment.current?.click()} /></Tooltip>
                    {nodes.length ? <Dropdown trigger={["click"]} menu={{ items: nodes.map((node) => ({ key: node.id, label: node.title })),
                        onClick: ({ key }) => setReferences((old) => [...new Set([...old, key])]) }}>
                        <Button size="small" type="text" disabled={busy} icon={<Link2 size={15} />} aria-label="引用画布节点" /></Dropdown> : null}
                    {dropdown(available?.skills.find((item) => item.id === skill)?.name ?? "技能", [
                        { key: "auto", label: detail("自动匹配", "根据任务关键词选择已启用技能") },
                        ...(available?.skills.map((item) => ({ key: item.id, label: detail(item.name, item.description) })) ?? []),
                    ], setSkill)}
                    {dropdown(modes.find(([key]) => key === mode)![1], modes.map(([key, label, help]) => ({
                        key, label: detail(label, help), disabled: !project && key !== "chat",
                    })), (key) => setMode(key as AgentMode))}
                    {available?.collaborate ? dropdown(collaborate ? "协作" : "单体", [
                        { key: "solo", label: detail("单体", "所选模型直接处理任务") },
                        { key: "team", label: detail("协作", "独立规划模型先拟方案，执行模型接手") },
                    ], (key) => setCollaborate(key === "team")) : null}
                    {dropdown(available?.models.find((item) => item.id === model)?.name ?? autoName, [
                        { key: "auto", label: detail(autoName, "根据当前任务能力和权限自动选用服务端模型") },
                        ...(available?.models.map((item) => ({ key: item.id, disabled: !item.allowed || (mode !== "chat" && !item.tools), label: detail(item.name,
                            `流式${item.tools ? " · 工具调用" : ""}${item.vision ? " · 视觉" : ""} · ${item.price.inCentsPer1k}/${item.price.outCentsPer1k} 分每千输入/输出 Token · ${{ free: "登录可用", member: "会员", admin: "管理员" }[item.tier] ?? item.tier}`,
                        ) })) ?? []),
                    ], setModel)}
                    <div className="ml-auto flex items-center gap-1">
                        {underway(thread) || busy ? <Button size="small" type="text" onClick={() => void stop()}>取消</Button>
                            : <Button size="small" type="primary" disabled={!sendEnabled} aria-label="发送" icon={<ArrowUp size={15} />} onClick={submit} />}
                    </div>
                </div>
            </div>
            {Boolean(available?.maxTurnCents) && <label className="flex items-center gap-2 text-xs" style={{ color: theme.node.muted }}>
                本次模型费用上限（分）<InputNumber size="small" min={0} max={available?.maxTurnCents} precision={0} value={budget} disabled={busy}
                    onChange={(value) => setBudget(value ?? 0)} />
            </label>}
        </div>
    </section>;
}
