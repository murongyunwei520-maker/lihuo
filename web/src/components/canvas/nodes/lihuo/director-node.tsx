import { useEffect, useRef, useState } from "react";

import { imageMetadata } from "@/lib/canvas/canvas-node-factory";
import { assetCenterApi } from "@/services/api/lihuo-server";
import { resolveVideoParamSchema } from "@/stores/model-schema";
import type { DirectorShot } from "@/lib/canvas/director-protocol";
import { normalizeAssets, parseDirectorMessage, sessionPayload, shotPrompt } from "@/lib/canvas/director-protocol";
import { uploadImage } from "@/services/image-storage";
import type { CanvasNodeContext } from "@/types/canvas-plugin";

// 3D 导演台（xiaozangao/3d-director-desk，MIT）按官方嵌入协议以 iframe 装进节点。
// 协议：子应用发 ready / captures-sent，宿主收截图后直接在画布上生成图片节点。
export const LIHUO_DIRECTOR_TYPE = "lihuo:director";
export const DIRECTOR_DESK_URL = "/director-3d/";

export function directorDeskSrc(nodeId: string) {
    const params = new URLSearchParams({ instanceId: nodeId, theme: "dark" });
    if (typeof window !== "undefined") params.set("hostOrigin", window.location.origin);
    return `${DIRECTOR_DESK_URL}?${params.toString()}`;
}

export function LihuoDirectorContent({ ctx }: { ctx: CanvasNodeContext }) {
    const frameRef = useRef<HTMLIFrameElement>(null);
    const [ready, setReady] = useState(false);
    const [saved, setSaved] = useState(0);

    // 接收导演台回传的机位截图，直接变成画布上的图片节点。
    // v1 只有 dataUrl/fileName；v2 额外带 shot（机位/焦距/景别/构图/运镜），写进节点 metadata 与提示词。
    useEffect(() => {
        const assets = normalizeAssets(ctx.node.metadata?.directorAssets);
        const handleMessage = (event: MessageEvent) => {
            if (event.source !== frameRef.current?.contentWindow) return;
            const message = parseDirectorMessage(event.data);
            if (!message) return;

            if (message.kind === "ready") {
                setReady(true);
                frameRef.current?.contentWindow?.postMessage(sessionPayload(ctx.node.id, assets), "*");
                return;
            }
            if (message.kind !== "captures") return;

            const captures = message.captures.filter((capture) => capture.dataUrl?.startsWith("data:image/"));
            if (!captures.length) return;
            void (async () => {
                const ops = await Promise.all(
                    captures.map(async (capture, index) => {
                        const dataUrl = capture.dataUrl as string;
                        const base = await uploadImage(dataUrl)
                            .then((uploaded) => imageMetadata(uploaded))
                            .catch(() => ({ content: dataUrl, status: "success" as const }));
                        const prompt = shotPrompt(capture.shot, assets, index);
                        return {
                            type: "add_node" as const,
                            nodeType: "image" as const,
                            title: capture.fileName || "导演预演机位",
                            position: { x: ctx.node.position.x + ctx.node.width + 48, y: ctx.node.position.y + index * 250 },
                            width: 320,
                            height: 240,
                            metadata: {
                                ...base,
                                ...(prompt ? { prompt } : {}),
                                ...(capture.shot ? { directorShot: capture.shot, directorProtocolVersion: message.version } : {}),
                            },
                        };
                    }),
                );
                ctx.applyOps(ops);
                setSaved((count) => count + captures.length);
            })();
        };

        window.addEventListener("message", handleMessage);
        return () => window.removeEventListener("message", handleMessage);
    }, [ctx]);

    return (
        <div className="relative size-full overflow-hidden bg-[#0b0b12]">
            <iframe
                ref={frameRef}
                src={directorDeskSrc(ctx.node.id)}
                title="导演预演"
                className="size-full border-0"
                allow="clipboard-read; clipboard-write; fullscreen"
            />
            {!ready ? (
                <div className="pointer-events-none absolute inset-0 grid place-items-center bg-[#0b0b12]/90 text-center text-[11px] leading-5 text-white/45">
                    <span>
                        正在载入导演预演…
                        <br />
                        首次打开需要下载 3D 资源
                    </span>
                </div>
            ) : null}
            {saved ? <div className="pointer-events-none absolute left-2 top-2 rounded-full bg-[#6b57a8]/85 px-2 py-0.5 text-[10px] text-white">已生成 {saved} 张机位图</div> : null}
        </div>
    );
}

/* ------------------------------ 节点面板：全局资产 + 视频节点连线 ------------------------------ */

const ASSET_KINDS = [
    { key: "characters", type: "character", label: "角色" },
    { key: "scenes", type: "scene", label: "场景" },
    { key: "props", type: "prop", label: "道具" },
] as const;

/**
 * 导演节点可从资产中心选择名称，用于镜头提示词。
 * 同时提供「生成视频节点」：把 v2 机位数据显式连线到下游视频生成节点，
 * 参数按视频模型 Schema 过滤，不支持的字段只进入提示词，不偷偷发给供应商。
 */
export function DirectorAssetsPanel({ ctx, onClose }: { ctx: CanvasNodeContext; onClose: () => void }) {
    const [options, setOptions] = useState<Record<string, Array<{ label: string; value: string }>>>({ characters: [], scenes: [], props: [] });
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const current = normalizeAssets(ctx.node.metadata?.directorAssets);
    const [selected, setSelected] = useState<Record<string, string[]>>({
        characters: current.characters ?? [],
        scenes: current.scenes ?? [],
        props: current.props ?? [],
    });

    useEffect(() => {
        let alive = true;
        void (async () => {
            try {
                const next: Record<string, Array<{ label: string; value: string }>> = {};
                for (const kind of ASSET_KINDS) {
                    const res = await assetCenterApi.list({ assetType: kind.type, limit: 100 });
                    next[kind.key] = res.items.map((item) => ({ label: item.title || item.assetId, value: item.title || item.assetId }));
                }
                if (alive) setOptions(next);
            } catch (e) {
                if (alive) setError(e instanceof Error ? e.message : "云端资产未连接");
            }
        })();
        return () => { alive = false; };
    }, []);

    const save = () => {
        ctx.updateMetadata({
            directorAssets: { characters: selected.characters, scenes: selected.scenes, props: selected.props },
        });
        setMessage("已保存资产名称，重新打开导演预演后生效");
    };

    const linkVideo = () => {
        const source = [...ctx.getNodes()].reverse().find((node) => node.metadata?.directorProtocolVersion) ?? ctx.node;
        const shot = source.metadata?.directorShot as DirectorShot | undefined;
        const prompt = shotPrompt(shot, normalizeAssets(ctx.node.metadata?.directorAssets), 1);
        if (!prompt) {
            setMessage("还没有机位数据，请先从导演预演回传截图");
            return;
        }
        const schemaKeys = new Set(resolveVideoParamSchema(undefined).map((field) => field.key));
        const metadata: Record<string, unknown> = { prompt, directorShot: shot, directorSourceNodeId: source.id };
        if (schemaKeys.has("duration") && shot?.durationMs) metadata.duration = Math.max(4, Math.min(30, Math.round(shot.durationMs / 1000)));
        const id = `director-video-${Date.now().toString(36)}`;
        ctx.applyOps([
            {
                type: "add_node",
                id,
                nodeType: "video",
                title: "导演预演镜头",
                position: { x: ctx.node.position.x + ctx.node.width + 80, y: ctx.node.position.y },
                width: 380,
                height: 300,
                metadata,
            },
            { type: "connect_nodes", fromNodeId: source.id, toNodeId: id },
        ]);
        setMessage("已创建视频节点并建立显式连线");
        onClose();
    };

    return (
        <div className="flex h-full flex-col gap-3 p-3 text-[12px]">
            <div className="font-semibold">导演预演资产与机位</div>
            <p className="opacity-60">可从资产中心选择角色、场景和道具名称，用于镜头提示词。机位数据由预演画面回传。</p>
            {ASSET_KINDS.map((kind) => (
                <label key={kind.key} className="flex flex-col gap-1">
                    <span>{kind.label}</span>
                    <input
                        className="rounded border border-black/10 bg-transparent px-2 py-1 dark:border-white/15"
                        value={(selected[kind.key] ?? []).join("，")}
                        placeholder="输入资产名称，多个用逗号分隔"
                        onChange={(event) => setSelected((prev) => ({ ...prev, [kind.key]: event.target.value.split(/[,，]/).map((v) => v.trim()).filter(Boolean) }))}
                    />
                    {options[kind.key]?.length ? (
                        <select
                            multiple
                            className="max-h-20 rounded border border-black/10 bg-transparent px-1 py-1 text-[11px] dark:border-white/15"
                            value={selected[kind.key] ?? []}
                            onChange={(event) => setSelected((prev) => ({ ...prev, [kind.key]: Array.from(event.target.selectedOptions).map((o) => o.value) }))}
                        >
                            {options[kind.key].map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                    ) : null}
                </label>
            ))}
            {error ? <p className="text-red-500">{error}</p> : null}
            {message ? <p className="opacity-70">{message}</p> : null}
            <div className="mt-auto flex gap-2">
                <button type="button" className="cursor-pointer rounded border border-black/10 px-2 py-1 dark:border-white/15" onClick={save}>保存资产</button>
                <button type="button" className="cursor-pointer rounded border border-black/10 px-2 py-1 dark:border-white/15" onClick={linkVideo}>生成视频节点并连线</button>
            </div>
        </div>
    );
}
