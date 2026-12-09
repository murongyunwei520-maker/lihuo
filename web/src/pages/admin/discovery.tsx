import { useCallback, useState } from "react";
import { App, Button, Drawer, Form, Input, Select, Space, Tag } from "antd";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { discoveryConfig } from "@/pages/discovery/recipe";
import { adminDiscoveryApi, listModels, type DiscoveryCase, type DiscoveryStatus, type RegistryModel } from "@/services/api/lihuo-server";
import { uploadBlob } from "@/services/cloud-media";

import { PageHead, time, writeError } from "./shared";

const STATUS: Array<{ value: DiscoveryStatus; label: string }> = [
    { value: "pending", label: "待审核" },
    { value: "approved", label: "已通过" },
    { value: "rejected", label: "已拒绝" },
    { value: "taken_down", label: "已下架" },
];
const STATUS_COLOR: Record<DiscoveryStatus, string> = { pending: "gold", approved: "green", rejected: "red", taken_down: "default" };
type PublicationForm = { title: string; category?: string; description?: string; prompt: string; model: string; params?: string };

/** 灵感广场审核：状态过滤 + 通过 / 拒绝 / 下架；数据来自 /api/admin/discovery */
export default function AdminDiscoveryPage() {
    const { message, modal } = App.useApp();
    const [status, setStatus] = useState<DiscoveryStatus>("pending");
    const [reloadKey, setReloadKey] = useState(0);
    const [open, setOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    const [models, setModels] = useState<RegistryModel[]>([]);
    const [cover, setCover] = useState<File>();
    const [video, setVideo] = useState<File>();
    const [form] = Form.useForm<PublicationForm>();
    const closePublish = () => {
        setOpen(false);
        setCover(undefined);
        setVideo(undefined);
        form.resetFields();
    };

    const beginPublish = async () => {
        try {
            const { items } = await listModels();
            setModels(items.filter((model) => model.enabled && model.usable));
            setOpen(true);
        } catch (error) {
            message.error(writeError(error));
        }
    };

    const publish = async (values: PublicationForm) => {
        if (!cover && !video) return message.warning("请上传封面图片或案例视频");
        const kind = video ? "video" : "image";
        if (!models.some((model) => model.modelId === values.model && model.capability === kind)) return message.warning("请选择与案例类型匹配的模型");
        let params: Record<string, unknown>;
        try {
            params = JSON.parse(values.params?.trim() || "{}");
            const names = kind === "video" ? ["size", "aspect_ratio", "resolution", "duration", "generate_audio", "watermark", "mode"] : ["size", "quality", "background", "n"];
            if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).some((name) => !names.includes(name))) throw new Error();
            if (!Object.values(params).every((value) => ["string", "number", "boolean"].includes(typeof value))) throw new Error();
        } catch {
            return message.error("请填写符合当前模型类型的 JSON 参数对象");
        }
        setSaving(true);
        try {
            const [imageFile, videoFile] = await Promise.all([cover && uploadBlob(cover), video && uploadBlob(video)]);
            const cfg = discoveryConfig({ ...values, params }, kind);
            await adminDiscoveryApi.publish({
                ...values, params, coverMediaKey: imageFile?.key, videoMediaKey: videoFile?.key,
                workflow: { nodes: [{ id: "example", type: kind, metadata: {
                    prompt: values.prompt, model: cfg.videoModel || cfg.imageModel, size: cfg.size,
                    quality: cfg.quality, background: cfg.background, count: cfg.count ? Number(cfg.count) : undefined,
                    seconds: cfg.videoSeconds, vquality: cfg.vquality, generateAudio: cfg.videoGenerateAudio,
                    watermark: cfg.videoWatermark, videoMode: cfg.videoMode,
                } }] },
            });
            message.success("案例已发布");
            closePublish();
            setStatus("approved");
            setReloadKey((key) => key + 1);
        } catch (error) {
            message.error(writeError(error));
        } finally {
            setSaving(false);
        }
    };

    const act = (row: DiscoveryCase, action: "approve" | "reject" | "takedown") =>
        modal.confirm({
            title: action === "approve" ? `通过「${row.title}」？` : action === "reject" ? `拒绝「${row.title}」？` : `下架「${row.title}」？`,
            content: action === "approve" ? "通过后案例对所有用户公开展示，可被一键复用。" : "操作会写入审核记录，可在操作日志中追溯。",
            onOk: async () => {
                try {
                    await adminDiscoveryApi.review(row.id, action, action === "approve" ? "" : "管理员审核");
                    message.success("已处理");
                    setReloadKey((k) => k + 1);
                } catch (e) {
                    message.error(writeError(e));
                }
            },
        });

    const columns: CrudColumn<DiscoveryCase>[] = [
        { key: "title", title: "标题", render: (r) => r.title },
        { key: "author", title: "发布者", width: 120, render: (r) => r.author ?? "—" },
        { key: "category", title: "分类", width: 110, render: (r) => r.category },
        { key: "model", title: "模型", width: 160, render: (r) => r.model || "—" },
        { key: "status", title: "状态", width: 100, render: (r) => <Tag color={STATUS_COLOR[r.status]}>{STATUS.find((s) => s.value === r.status)?.label ?? r.status}</Tag> },
        { key: "favoriteCount", title: "收藏", width: 70, align: "right", render: (r) => r.favoriteCount ?? 0 },
        { key: "reviewNote", title: "审核备注", render: (r) => r.reviewNote ?? "—" },
        {
            key: "actions",
            title: "操作",
            width: 200,
            render: (r) => (
                <Space size={4}>
                    {r.status === "pending" && <Button size="small" type="link" onClick={() => act(r, "approve")}>通过</Button>}
                    {r.status === "pending" && <Button size="small" type="link" danger onClick={() => act(r, "reject")}>拒绝</Button>}
                    {r.status === "approved" && <Button size="small" type="link" danger onClick={() => act(r, "takedown")}>下架</Button>}
                    <Button size="small" type="link" onClick={async () => { try { const res = await adminDiscoveryApi.reviews(r.id); modal.info({ title: "审核记录", width: 560, content: <div style={{ marginTop: 8 }}>{res.items.map((i) => <div key={i.id}>{time(i.createdAt)} · {i.reviewer} · {i.action}{i.note ? `（${i.note}）` : ""}</div>)}</div> }); } catch (e) { message.error(writeError(e)); } }}>
                        记录
                    </Button>
                </Space>
            ),
        },
    ];
    const fetch = useCallback(async (q: CrudQuery) => adminDiscoveryApi.cases(status, q.page), [status]);

    return (
        <>
            <PageHead title="灵感广场审核" desc="发布官方案例，或审核用户提交的案例。" extra={<Button type="primary" onClick={() => void beginPublish()}>发布案例</Button>} />
            <CrudPage<DiscoveryCase>
                key={`${status}-${reloadKey}`}
                title="案例"
                columns={columns}
                fetch={fetch}
                rowKey={(r) => r.id}
                toolbar={<Select value={status} onChange={setStatus} options={STATUS} style={{ width: 140 }} />}
            />
            <Drawer title="发布案例" open={open} onClose={closePublish} closable={!saving} maskClosable={!saving} keyboard={!saving} destroyOnHidden
                extra={<Button type="primary" loading={saving} onClick={() => form.submit()}>发布到广场</Button>}>
                <Form form={form} layout="vertical" disabled={saving} onFinish={publish}>
                    <Form.Item name="title" label="标题" rules={[{ required: true, whitespace: true }]}><Input maxLength={120} /></Form.Item>
                    <Form.Item name="category" label="分类"><Input maxLength={30} /></Form.Item>
                    <Form.Item name="description" label="说明"><Input.TextArea maxLength={4000} /></Form.Item>
                    <Form.Item label="封面图片"><input type="file" accept="image/*" disabled={saving} onChange={(event) => setCover(event.target.files?.[0])} /></Form.Item>
                    <Form.Item label="案例视频"><input type="file" accept="video/*" disabled={saving} onChange={(event) => { setVideo(event.target.files?.[0]); form.setFieldValue("model", undefined); }} /></Form.Item>
                    <Form.Item name="model" label="模型" rules={[{ required: true }]}><Select showSearch options={models.filter((row) => row.capability === (video ? "video" : "image")).map((row) => ({ value: row.modelId, label: row.displayName || row.modelId }))} /></Form.Item>
                    <Form.Item name="prompt" label="提示词" rules={[{ required: true, whitespace: true }]}><Input.TextArea rows={4} maxLength={20000} /></Form.Item>
                    <Form.Item name="params" label="模型参数（JSON）" extra={video ? "支持 size、aspect_ratio、resolution、duration、generate_audio、watermark、mode" : "支持 size、quality、background、n"}>
                        <Input.TextArea rows={4} placeholder={video ? '{"aspect_ratio":"16:9","duration":6}' : '{"size":"1024x1024","quality":"high"}'} />
                    </Form.Item>
                </Form>
            </Drawer>
        </>
    );
}
