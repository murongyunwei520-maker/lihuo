import { useCallback, useMemo, useState } from "react";
import { Alert, App as AntdApp, Button, Drawer, Form, Modal, Popconfirm, Space, Tag, Typography } from "antd";
import { Plus } from "lucide-react";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { DictTag, FormRenderer, type FormField } from "@/components/admin";
import { adminApi, type GenerationPrice, type RegistryModel } from "@/services/api/lihuo-server";

import { PageHead, writeError } from "./shared";

const CAP_OPTIONS = [
    { value: "text", label: "文本" },
    { value: "image", label: "图像" },
    { value: "video", label: "视频" },
    { value: "audio", label: "音频" },
    { value: "embedding", label: "向量" },
];
const CAP_DICT: Record<string, { label: string; color?: string }> = Object.fromEntries(CAP_OPTIONS.map((o) => [o.value, { label: o.label }]));
const BOOL_DICT = {
    true: { label: "是", color: "green" },
    false: { label: "否", color: "default" },
};
const AVAIL_DICT = {
    true: { label: "可用", color: "green" },
    false: { label: "不可用", color: "default" },
};

/** 后端已有生成代理端点的能力（video 现在走异步任务，同样要按次计价） */
const GENERATION_CAPABILITIES = new Set<RegistryModel["capability"]>(["image", "video", "audio", "embedding"]);

interface CreateValues {
    modelId: string;
    displayName?: string;
    provider?: string;
    capability: RegistryModel["capability"];
    inPrice: number;
    outPrice: number;
    enabled: boolean;
}
interface PriceValues {
    inPrice: number;
    outPrice: number;
    displayName?: string;
    accessTier?: RegistryModel["accessTier"];
    contextLength?: number | null;
    maxOutputTokens?: number | null;
    supportsVision?: boolean;
    supportsTools?: boolean;
}
interface PerCallValues {
    centsPerCall: number;
    enabled: boolean;
}
interface ModelMeta {
    gatewayError: string | null;
    unregistered: string[];
    parameterWhitelist: Record<string, string[]>;
    perCallPrices: Map<string, GenerationPrice>;
}

const PRICE_FIELDS: FormField[] = [
    { name: "inPrice", label: "输入价格（分 / 1K）", type: "number", min: 0, precision: 0, rules: [{ required: true, message: "请输入" }] },
    { name: "outPrice", label: "输出价格（分 / 1K）", type: "number", min: 0, precision: 0, rules: [{ required: true, message: "请输入" }] },
];
const AGENT_MODEL_FIELDS: FormField[] = [
    { name: "displayName", label: "展示名称", type: "text", maxLength: 120, span: 24 },
    { name: "accessTier", label: "使用权限", type: "select", span: 24, options: [
        { value: "free", label: "所有登录用户" }, { value: "member", label: "有效会员" }, { value: "admin", label: "管理员" },
    ] },
    { name: "contextLength", label: "上下文长度（Token）", type: "number", min: 1, precision: 0 },
    { name: "maxOutputTokens", label: "最大输出（Token）", type: "number", min: 1, precision: 0 },
    { name: "supportsTools", label: "支持工具调用", type: "switch" },
    { name: "supportsVision", label: "支持图片输入", type: "switch" },
];
const PER_CALL_FIELDS: FormField[] = [
    {
        name: "centsPerCall",
        label: "每次调用价格（分）",
        type: "number",
        min: 0,
        precision: 0,
        rules: [{ required: true, message: "请输入每次调用价格" }],
        extra: "生成类调用按次计费，与 token 单价互不影响。停用后该模型的生成代理会拒绝调用。",
    },
    { name: "enabled", label: "启用", type: "switch", defaultValue: true },
];

/**
 * 模型中心
 * ------------------------------------------------------------
 * 注册表回答「怎么用、多少钱、能不能用」，网关只回答「上游现在有什么」。
 * 上架前必须有价格、参数必须落在能力白名单内——这两条由后端强制校验。
 */
export default function ModelsPage() {
    const { message } = AntdApp.useApp();
    const [meta, setMeta] = useState<ModelMeta | null>(null);
    const [reloadKey, setReloadKey] = useState(0);
    const [createOpen, setCreateOpen] = useState(false);
    const [priceTarget, setPriceTarget] = useState<RegistryModel | null>(null);
    const [perCallTarget, setPerCallTarget] = useState<RegistryModel | null>(null);
    const [busy, setBusy] = useState(false);
    const [form] = Form.useForm<CreateValues>();
    const [priceForm] = Form.useForm<PriceValues>();
    const [perCallForm] = Form.useForm<PerCallValues>();
    const capability = Form.useWatch("capability", form) as RegistryModel["capability"] | undefined;
    const allowedParams = capability ? (meta?.parameterWhitelist[capability] ?? []) : [];

    const changed = () => setReloadKey((n) => n + 1);

    const createFields = useMemo<FormField[]>(
        () => [
            {
                name: "modelId",
                label: "模型 ID",
                type: "text",
                placeholder: "例如 deepseek-chat",
                extra: "必须与网关渠道里的模型名逐字符一致",
                rules: [{ required: true, message: "请输入模型 ID" }],
            },
            { name: "displayName", label: "展示名称", type: "text", placeholder: "留空则使用模型 ID" },
            { name: "provider", label: "服务商", type: "text", placeholder: "例如 deepseek" },
            {
                name: "capability",
                label: "能力类型",
                type: "select",
                options: CAP_OPTIONS,
                defaultValue: "text",
                extra: allowedParams.length > 0 ? (
                    <Space size={[4, 4]} wrap>
                        <Typography.Text type="secondary">该能力支持的参数：</Typography.Text>
                        {allowedParams.map((p) => (
                            <Tag key={p}>{p}</Tag>
                        ))}
                    </Space>
                ) : undefined,
            },
            { name: "inPrice", label: "输入价格（分 / 1K）", type: "number", span: 12, min: 0, precision: 0, defaultValue: 1, rules: [{ required: true, message: "请输入输入价" }] },
            { name: "outPrice", label: "输出价格（分 / 1K）", type: "number", span: 12, min: 0, precision: 0, defaultValue: 2, rules: [{ required: true, message: "请输入输出价" }] },
            {
                name: "enabled",
                label: "立即上架",
                type: "switch",
                defaultValue: true,
                extra: "上架必须有价格；两项都为 0 会被后端拒绝。",
            },
        ],
        [allowedParams],
    );

    const onCreate = async (v: CreateValues) => {
        setBusy(true);
        try {
            await adminApi.createModel({
                modelId: v.modelId.trim(),
                displayName: v.displayName,
                provider: v.provider,
                capability: v.capability,
                enabled: v.enabled,
                price: { inCentsPer1k: Number(v.inPrice), outCentsPer1k: Number(v.outPrice) },
            });
            message.success("模型已注册");
            setCreateOpen(false);
            form.resetFields();
            changed();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const onPrice = async (v: PriceValues) => {
        if (!priceTarget) return;
        setBusy(true);
        try {
            await adminApi.updateModel(priceTarget.modelId, {
                ...(priceTarget.capability === "text" ? {
                    displayName: v.displayName,
                    accessTier: v.accessTier,
                    contextLength: v.contextLength ?? null,
                    maxOutputTokens: v.maxOutputTokens ?? null,
                    ...(priceTarget.channelCount ? {} : { supportsTools: v.supportsTools, supportsVision: v.supportsVision }),
                } : {}),
                price: { inCentsPer1k: Number(v.inPrice), outCentsPer1k: Number(v.outPrice) },
            });
            message.success("模型设置已更新");
            setPriceTarget(null);
            changed();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const onPerCall = async (v: PerCallValues) => {
        if (!perCallTarget) return;
        setBusy(true);
        try {
            await adminApi.setGenerationPrice(perCallTarget.modelId, {
                centsPerCall: Number(v.centsPerCall),
                enabled: v.enabled,
            });
            message.success("按次价格已更新");
            setPerCallTarget(null);
            changed();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const toggleEnabled = async (m: RegistryModel) => {
        setBusy(true);
        try {
            await adminApi.updateModel(m.modelId, { enabled: !m.enabled });
            message.success(m.enabled ? "已下架" : "已上架");
            changed();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const onDelete = async (m: RegistryModel) => {
        setBusy(true);
        try {
            await adminApi.deleteModel(m.modelId);
            message.success("模型已删除");
            changed();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const columns: CrudColumn<RegistryModel>[] = [
        { key: "modelId", title: "模型 ID", render: (m) => m.modelId },
        { key: "displayName", title: "名称", render: (m) => m.displayName },
        { key: "capability", title: "能力", width: 90, render: (m) => <DictTag value={m.capability} dict={CAP_DICT} unknownText={m.capability} /> },
        {
            key: "channels",
            title: "渠道",
            width: 120,
            render: (m) => {
                if (!m.channelCount) return <Tag>旧网关</Tag>;
                const available = m.availableChannels ?? 0;
                return (
                    <Tag color={available > 0 ? "blue" : "red"}>
                        可用 {available}/{m.channelCount}
                    </Tag>
                );
            },
        },
        {
            key: "features",
            title: "能力位",
            width: 170,
            render: (m) => (
                <Space size={4} wrap>
                    {m.streaming && <Tag>流式</Tag>}
                    {m.vision && <Tag color="purple">图片输入</Tag>}
                    {m.toolCalling && <Tag color="cyan">工具</Tag>}
                    {m.supportsVideo && <Tag color="magenta">视频</Tag>}
                    {!m.streaming && !m.vision && !m.toolCalling && !m.supportsVideo && <Tag>仅基础</Tag>}
                </Space>
            ),
        },
        {
            key: "price",
            title: "价格（分/1K）",
            width: 140,
            align: "right",
            render: (m) => (m.price ? `${m.price.inCentsPer1k} / ${m.price.outCentsPer1k}` : <Tag color="orange">未定价</Tag>),
        },
        {
            key: "perCall",
            title: "按次价（分/次）",
            width: 130,
            align: "right",
            render: (m) => {
                if (!GENERATION_CAPABILITIES.has(m.capability)) return "—";
                const p = meta?.perCallPrices.get(m.modelId);
                if (!p) return <Tag color="orange">未设置</Tag>;
                return p.enabled ? `${p.centsPerCall} 分` : <Tag>已停用</Tag>;
            },
        },
        { key: "enabled", title: "上架", width: 80, render: (m) => <DictTag value={m.enabled} dict={BOOL_DICT} /> },
        { key: "available", title: "网关可用", width: 100, render: (m) => <DictTag value={m.available} dict={AVAIL_DICT} /> },
        { key: "usable", title: "可使用", width: 90, render: (m) => <DictTag value={m.usable} dict={BOOL_DICT} /> },
        {
            key: "actions",
            title: "操作",
            width: 300,
            render: (m) => (
                <Space size={4} wrap>
                    <Button
                        type="link"
                        size="small"
                        onClick={() => {
                            priceForm.setFieldsValue({
                                inPrice: m.price?.inCentsPer1k ?? 0,
                                outPrice: m.price?.outCentsPer1k ?? 0,
                                displayName: m.displayName,
                                accessTier: m.accessTier ?? "free",
                                contextLength: m.contextLength,
                                maxOutputTokens: m.maxOutputTokens,
                                supportsTools: m.toolCalling,
                                supportsVision: m.vision,
                            });
                            setPriceTarget(m);
                        }}
                    >
                        {m.capability === "text" ? "模型设置" : "改价"}
                    </Button>
                    {GENERATION_CAPABILITIES.has(m.capability) && (
                        <Button
                            type="link"
                            size="small"
                            onClick={() => {
                                const p = meta?.perCallPrices.get(m.modelId);
                                perCallForm.setFieldsValue({ centsPerCall: p?.centsPerCall ?? 0, enabled: p?.enabled ?? true });
                                setPerCallTarget(m);
                            }}
                        >
                            按次价
                        </Button>
                    )}
                    <Popconfirm
                        title={m.enabled ? "下架该模型？" : "上架该模型？"}
                        description={!m.enabled && !m.generationPrice ? "未设置按次价的模型无法上架，请先改价。" : undefined}
                        onConfirm={() => void toggleEnabled(m)}
                        disabled={!m.enabled && !m.generationPrice}
                    >
                        <Button type="link" size="small" disabled={!m.enabled && !m.generationPrice}>
                            {m.enabled ? "下架" : "上架"}
                        </Button>
                    </Popconfirm>
                    <Popconfirm title={`删除 ${m.modelId}？`} description="已下架的模型才可删除。" onConfirm={() => void onDelete(m)} disabled={m.enabled}>
                        <Button type="link" size="small" danger disabled={m.enabled}>
                            删除
                        </Button>
                    </Popconfirm>
                </Space>
            ),
        },
    ];

    const fetchModels = useCallback(
        async (q: CrudQuery) => {
            const [models, perCall] = await Promise.all([adminApi.models(), adminApi.generationPrices()]);
            setMeta({
                gatewayError: models.gatewayError,
                unregistered: models.unregistered,
                parameterWhitelist: models.parameterWhitelist,
                perCallPrices: new Map(perCall.items.map((item) => [item.model, item])),
            });
            const keyword = q.keyword.trim().toLowerCase();
            const filtered = keyword
                ? models.items.filter((m) => [m.modelId, m.displayName, m.provider, m.capability].some((v) => v.toLowerCase().includes(keyword)))
                : models.items;
            return { items: filtered.slice((q.page - 1) * q.limit, q.page * q.limit), total: filtered.length };
        },
        [reloadKey],
    );

    return (
        <>
            <PageHead
                title="模型中心"
                desc="注册表定义能力、参数与价格；网关只提供上游可用性。上架前必须定价，生成类模型还需设置按次价。"
                extra={
                    <Button type="primary" icon={<Plus size={14} />} onClick={() => setCreateOpen(true)}>
                        注册模型
                    </Button>
                }
            />
            {meta?.gatewayError ? <Alert type="warning" showIcon message="模型网关不可用" description={meta.gatewayError} style={{ marginBottom: 12 }} /> : null}
            {meta && meta.unregistered.length > 0 ? (
                <Alert type="info" showIcon message="网关有但尚未注册的模型" description={meta.unregistered.join("、")} style={{ marginBottom: 12 }} />
            ) : null}
            <CrudPage<RegistryModel> columns={columns} fetch={fetchModels} rowKey={(m) => m.modelId} searchPlaceholder="搜索模型 ID / 名称 / 服务商" />

            <Modal
                title="注册模型"
                open={createOpen}
                onCancel={() => setCreateOpen(false)}
                onOk={() => form.submit()}
                okText="注册"
                cancelText="取消"
                confirmLoading={busy}
                destroyOnHidden
                width={560}
            >
                <FormRenderer<CreateValues> form={form} fields={createFields} onFinish={(v) => void onCreate(v)} />
            </Modal>

            <Drawer
                title={`模型设置 · ${priceTarget?.modelId ?? ""}`}
                open={priceTarget !== null}
                onClose={() => setPriceTarget(null)}
                destroyOnHidden
                extra={<Button type="primary" loading={busy} onClick={() => priceForm.submit()}>保存</Button>}
            >
                {priceTarget?.capability === "text" && <p className="mb-4">Agent 根据上下文长度和最大输出估算费用。渠道绑定的工具和图片能力在渠道管理配置。</p>}
                <FormRenderer<PriceValues> form={priceForm} columns={2} fields={priceTarget?.capability === "text"
                    ? [...AGENT_MODEL_FIELDS.filter((field) => !priceTarget.channelCount || field.type !== "switch"), ...PRICE_FIELDS] : PRICE_FIELDS}
                    onFinish={(v) => void onPrice(v)} />
            </Drawer>

            <Modal
                title={`按次价格 · ${perCallTarget?.modelId ?? ""}`}
                open={perCallTarget !== null}
                onCancel={() => setPerCallTarget(null)}
                onOk={() => perCallForm.submit()}
                okText="保存"
                cancelText="取消"
                confirmLoading={busy}
                destroyOnHidden
            >
                <FormRenderer<PerCallValues> form={perCallForm} fields={PER_CALL_FIELDS} onFinish={(v) => void onPerCall(v)} />
            </Modal>
        </>
    );
}
