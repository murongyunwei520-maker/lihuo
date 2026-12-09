import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { App, Modal, Radio, Spin } from "antd";
import { createVideoUpgrade, getJob, getVideoUpgrade, verifiedVideoReference, videoUpgradeOptions, readBridgeFile, type VideoUpgradeTask } from "@/services/api/doubao-bridge";
import { storeGeneratedVideo } from "@/services/api/video";
import { videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { CanvasNodeType, type CanvasNodeData, type CanvasConnection } from "@/types/canvas";

function upgradeError(error: unknown) {
    const text = error instanceof Error ? error.message : String(error);
    if (/enhance_video_resolution|网页没有可用升级选项/.test(text)) return "已找到原会话，但豆包暂未显示「变清晰」入口。";
    if (/locator\.|page\.|Timeout|Failed to fetch|https?:\/\//i.test(text)) return "暂时无法核对升级结果，请确认原账号已登录后恢复查询。";
    return text;
}

export function useVideoUpgrade(projectId: string | undefined, nodes: CanvasNodeData[], setNodes: Dispatch<SetStateAction<CanvasNodeData[]>>, setConnections: Dispatch<SetStateAction<CanvasConnection[]>>) {
    const { message } = App.useApp();
    const latest = useRef(nodes);
    latest.current = nodes;
    const [selected, setSelected] = useState<CanvasNodeData | null>(null);
    const [options, setOptions] = useState<{ value: string; label: string }[]>([]);
    const [quality, setQuality] = useState<string>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const epoch = useRef(0);
    const patch = (node: CanvasNodeData, task: VideoUpgradeTask) => setNodes(current => current.map(item => item.id === node.id && item.metadata?.doubaoVideoSource?.assetId === node.metadata?.doubaoVideoSource?.assetId ? { ...item, metadata: { ...item.metadata, videoUpgrade: { id: task.id, quality: task.quality, status: task.status, error: task.error } } } : item));
    useEffect(() => {
        const currentEpoch = ++epoch.current;
        let polling = false;
        async function poll() {
            if (polling) return;
            polling = true;
            try {
                for (const node of latest.current.filter(n => n.metadata?.videoUpgrade?.status === 'running')) {
                    const upgrade = node.metadata!.videoUpgrade!;
                    try {
                        const parentId = node.metadata?.doubaoVideoSource?.jobId;
                        if (!parentId) throw new Error("缺少可验证的高清原任务");
                        const task = await getVideoUpgrade(parentId, upgrade.id);
                        if (epoch.current !== currentEpoch) return;
                        if (task.status === 'succeeded') {
                            const media = await readBridgeFile(parentId, `/api/video-upgrades/${encodeURIComponent(task.id)}/file`);
                            const blob = await media.blob();
                            if (!blob.size || !blob.type.startsWith("video/")) throw new Error("升级任务未返回有效视频");
                            const video = await storeGeneratedVideo({ blob });
                            if (epoch.current !== currentEpoch || latest.current.find(n => n.id === node.id)?.metadata?.doubaoVideoSource?.assetId !== node.metadata?.doubaoVideoSource?.assetId) return;
                            const id = `video-upgrade-${task.id}`;
                            const size = fitNodeSize(task.result!.width, task.result!.height);
                            setNodes(current => {
                                if (!current.some(n => n.id === node.id && n.metadata?.doubaoVideoSource?.assetId === node.metadata?.doubaoVideoSource?.assetId)) return current;
                                const updated = current.map(n => n.id === node.id ? { ...n, metadata: { ...n.metadata, videoUpgrade: { id: task.id, quality: task.quality, status: task.status } } } : n);
                                return updated.some(n => n.id === id) ? updated : [...updated, { id, type: CanvasNodeType.Video, title: `高清视频 · ${task.quality}`, position: { x: node.position.x + node.width + 96, y: node.position.y }, ...size, metadata: { ...videoMetadata(video), naturalWidth: task.result!.width, naturalHeight: task.result!.height, originalVideoNodeId: node.id, upgradeTaskId: task.id } }];
                            });
                            setConnections(current => current.some(c => c.id === id) ? current : [...current, { id, fromNodeId: node.id, toNodeId: id }]);
                        } else patch(node, { ...task, error: task.error ? upgradeError(task.error) : undefined });
                    } catch (err) {
                        if (epoch.current === currentEpoch) patch(node, { ...upgrade, status: 'paused', error: upgradeError(err) });
                    }
                }
            } finally { polling = false; }
        }
        void poll();
        const timer = window.setInterval(() => void poll(), 4000);
        return () => { ++epoch.current; window.clearInterval(timer); };
    }, [projectId]);
    async function open(node: CanvasNodeData) {
        const existing = node.metadata?.videoUpgrade;
        if (existing && existing.status !== 'succeeded') {
            try {
                const parentId = node.metadata?.doubaoVideoSource?.jobId;
                if (!parentId) throw new Error("缺少可验证的高清原任务");
                const task = await getVideoUpgrade(parentId, existing.id, existing.status === 'paused');
                const error = task.error ? upgradeError(task.error) : undefined;
                patch(node, { ...task, error, status: task.status === 'succeeded' ? 'running' : task.status });
                message.info(error || '正在查询原会话升级结果');
            } catch (err) { message.error(upgradeError(err)); }
            return;
        }
        if (!node.metadata?.doubaoVideoSource?.upgradeSupported) return;
        setSelected(node); setOptions([]); setQuality(undefined); setError(""); setBusy(true);
        try {
            const source = node.metadata.doubaoVideoSource;
            const job = await getJob(source.jobId);
            const verified = job && verifiedVideoReference(job, source.index);
            if (!verified?.upgradeSupported || verified.assetId !== source.assetId || verified.accountId !== source.accountId) {
                throw new Error("无法核对当前视频的原任务文件，请在对应原账号中查看原视频。");
            }
            setOptions(await videoUpgradeOptions(source));
        } catch (err) { setError(upgradeError(err)); }
        finally { setBusy(false); }
    }
    async function confirm() {
        const source = selected?.metadata?.doubaoVideoSource;
        if (!selected || !source || !quality) return;
        if (latest.current.find(n => n.id === selected.id)?.metadata?.doubaoVideoSource?.assetId !== source.assetId) { setError('原视频已更换，请重新打开面板'); return; }
        setBusy(true);
        try { const task = await createVideoUpgrade(source, quality); patch(selected, { ...task, status: task.status === 'succeeded' ? 'running' : task.status }); setSelected(null); }
        catch (err) { setError(upgradeError(err)); }
        finally { setBusy(false); }
    }
    return { open, dialog: <Modal title="升级清晰度" open={Boolean(selected)} onCancel={() => !busy && setSelected(null)} onOk={() => void confirm()} okText="确认升级" cancelText="取消" confirmLoading={busy} okButtonProps={{ disabled: !quality || Boolean(error) || busy }}>
        <div data-canvas-no-zoom onPointerDown={event => event.stopPropagation()} className="flex flex-col gap-4 py-3">
            <p>复用原账号和原会话，完成后创建关联高清视频，保留原视频。</p>
            {busy ? <Spin /> : <Radio.Group value={quality} onChange={event => setQuality(event.target.value)} options={options} />}
            {error ? <p role="alert">{error}</p> : <p>请选择豆包「变清晰」菜单中的清晰度。</p>}
        </div>
    </Modal> };
}
