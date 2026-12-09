import { imagePreviewUrl } from "@/lib/image-preview-url";
import { useEffect, useRef, useState } from "react";
import type { CanvasNodeContext } from "@/types/canvas-plugin";
import { getImageBlob, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { imageMetadata, videoMetadata } from "@/lib/canvas/canvas-node-factory";

const button = "rounded px-2 py-1 hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40";
const layouts = [[2, 2], [2, 3], [3, 3], [3, 4], [4, 4]];

export function StoryboardContent({ ctx }: { ctx: CanvasNodeContext }) {
    const layout = String(ctx.node.metadata?.layout || "3x3");
    const [rows, cols] = layout.split("x").map(Number);
    const captions = (ctx.node.metadata?.captions || []) as string[];
    const inputs = ctx.getUpstream().filter((n) => n.type === "image").sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
    const [urls, setUrls] = useState<string[]>([]);
    const [busy, setBusy] = useState(false);
    const [editing, setEditing] = useState(false);
    const result = ctx.node.metadata?.content;
    const [error, setError] = useState("");
    const keys = JSON.stringify(inputs.map((n) => [n.metadata?.storageKey, n.metadata?.content]));
    useEffect(() => {
        let active = true;
        Promise.all((JSON.parse(keys) as [string, string][]).map(([key, url]) => resolveImageUrl(key, url))).then((next) => { if (active) setUrls(next); }).catch(() => { if (active) setError("图片读取失败"); });
        return () => { active = false; };
    }, [keys]);
    const exportBoard = async () => {
        setBusy(true); setError("");
        try {
            if (result && !editing) {
                const image = ctx.node.metadata?.storageKey ? await getImageBlob(ctx.node.metadata.storageKey) : await (await fetch(result)).blob();
                if (!image) throw new Error("故事板图片不存在");
                const uploaded = await uploadImage(image);
                ctx.applyOps([{ type: "add_node", nodeType: "image", title: "故事板图片", x: ctx.node.position.x + ctx.node.width + 40, y: ctx.node.position.y, width: 420, height: 420 * uploaded.height / uploaded.width, metadata: imageMetadata(uploaded) }]);
                return;
            }
            const canvas = document.createElement("canvas"); canvas.width = cols * 480; canvas.height = rows * 320;
            const g = canvas.getContext("2d")!;
            g.fillStyle = ctx.theme.node.panel; g.fillRect(0, 0, canvas.width, canvas.height);
            for (let i = 0; i < rows * cols; i++) {
                const x = i % cols * 480, y = Math.floor(i / cols) * 320;
                if (inputs[i]) {
                    const blob = inputs[i].metadata?.storageKey ? await getImageBlob(inputs[i].metadata!.storageKey!) : await (await fetch(urls[i])).blob();
                    if (!blob) throw new Error(`第 ${i + 1} 格图片不存在`);
                    const image = await createImageBitmap(blob);
                    const k = Math.min(464 / image.width, 260 / image.height);
                    g.drawImage(image, x + (480 - image.width * k) / 2, y + (268 - image.height * k) / 2, image.width * k, image.height * k); image.close();
                }
                g.fillStyle = ctx.theme.node.text; g.font = "16px sans-serif"; g.fillText(`${i + 1}. ${captions[i] || ""}`, x + 8, y + 300, 464);
            }
            const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => b ? resolve(b) : reject(new Error("导出失败")), "image/png"));
            const image = await uploadImage(blob);
            ctx.applyOps([{ type: "add_node", nodeType: "image", title: "故事板导出", x: ctx.node.position.x + ctx.node.width + 40, y: ctx.node.position.y, width: 420, height: 420 * canvas.height / canvas.width, metadata: imageMetadata(image) }]);
        } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
    };
    return <div className="flex h-full flex-col gap-2 p-3" style={{ color: ctx.theme.node.text }}>
        <div data-canvas-no-zoom onPointerDown={(e) => e.stopPropagation()} className="flex items-center justify-between text-xs">
            <select aria-label="故事板布局" value={layout} onChange={(e) => ctx.updateMetadata({ layout: e.target.value })} style={{ color: ctx.theme.node.text, background: ctx.theme.node.panel }}>{layouts.map(([r, c]) => <option key={`${r}x${c}`} value={`${r}x${c}`}>{r}×{c}（{r * c}格）</option>)}</select>
            <button className={button} onClick={ctx.openPanel}>生成设置</button>
            {result ? <button className={button} onClick={() => setEditing(!editing)}>{editing ? "查看产物" : "编辑分镜"}</button> : null}
            <button className={button} disabled={busy} onClick={() => void exportBoard()}>{busy ? "导出中…" : "导出图片"}</button>
        </div>
        {result && !editing ? <img className="min-h-0 flex-1 object-contain" src={imagePreviewUrl(result)} alt="生成的故事板" /> : <div className="grid min-h-0 flex-1 gap-2" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))` }}>{Array.from({ length: rows * cols }, (_, i) => <div key={i} className="flex min-h-0 flex-col overflow-hidden rounded border" style={{ borderColor: ctx.theme.node.stroke }}>
            {urls[i] ? <img className="min-h-0 flex-1 object-contain" src={imagePreviewUrl(urls[i])} alt={`分镜 ${i + 1}`} /> : <span className="flex-1 text-center text-xs" style={{ color: ctx.theme.node.muted }}>{i + 1}</span>}
            <input aria-label={`第 ${i + 1} 格说明`} className="w-full bg-transparent px-1 text-xs outline-none" placeholder="镜头说明" value={captions[i] || ""} onPointerDown={(e) => e.stopPropagation()} onChange={(e) => { const next = [...captions]; next[i] = e.target.value; ctx.updateMetadata({ captions: next }); }} />
        </div>)}</div>}
        {(ctx.node.metadata?.images?.length || 0) > 1 ? <div className="flex gap-1" data-canvas-no-zoom onPointerDown={(e) => e.stopPropagation()}>{ctx.node.metadata!.images!.map((image, i) => <button key={image.id} className={button} onClick={() => ctx.updateMetadata({ content: image.content, storageKey: image.storageKey, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight })}>方案 {i + 1}</button>)}</div> : null}
        <div className="text-xs" style={{ color: ctx.theme.node.muted }}>{error || ctx.node.metadata?.errorDetails || (ctx.node.metadata?.status === "loading" ? "故事板生成中，可在生图面板停止" : "点击生成设置选择模型、参数和参考图；也可连接图片编辑分镜") }</div>
    </div>;
}

export function VideoMergeContent({ ctx }: { ctx: CanvasNodeContext }) {
    const clips = ctx.getUpstream().filter((n) => n.type === "video").sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x);
    const controller = useRef<AbortController | null>(null);
    const [progress, setProgress] = useState("");
    const [error, setError] = useState("");
    useEffect(() => () => controller.current?.abort(), []);
    const merge = async () => {
        if (controller.current || clips.length < 2) return;
        const abort = new AbortController(); controller.current = abort; setProgress("读取片段…"); setError("");
        try {
            const { mergeCanvasVideoNodes } = await import("@/lib/canvas/merge-video");
            const video = await mergeCanvasVideoNodes(clips, abort.signal, setProgress);
            abort.signal.throwIfAborted();
            ctx.applyOps([{ type: "add_node", nodeType: "video", title: "合并视频", x: ctx.node.position.x + ctx.node.width + 40, y: ctx.node.position.y, width: 400, height: 225, metadata: videoMetadata(video) }]);
        } catch (e) {
            if (!abort.signal.aborted) {
                setError(e instanceof Error ? e.message : "视频合并失败");
                abort.abort();
            }
        }
        finally { controller.current = null; setProgress(""); }
    };
    return <div className="flex h-full flex-col gap-2 p-3 text-xs" style={{ color: ctx.theme.node.text }}>
        <div style={{ color: ctx.theme.node.muted }}>待合并片段（按画布位置从上到下排序） · {clips.length}</div>
        <div className="min-h-0 flex-1 overflow-auto">{clips.length ? clips.map((clip, i) => <div key={clip.id} className="truncate py-1">{i + 1}. {clip.title}</div>) : "将视频节点连接到本节点后即可合并"}</div>
        <div data-canvas-no-zoom onPointerDown={(e) => e.stopPropagation()}>{progress ? <><span>{progress}</span><button className={button} onClick={() => controller.current?.abort()}>取消</button></> : <button className={button} disabled={clips.length < 2} onClick={() => void merge()}>合并视频（{clips.length}段）</button>}</div>
        <div style={{ color: ctx.theme.node.muted }}>{error || "输出 720p MP4，保留声音；不同画幅等比留边。处理期间请保持页面打开。"}</div>
    </div>;
}
