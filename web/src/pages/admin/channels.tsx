import { useCallback, useEffect, useMemo, useState } from "react";
import {
    Alert,
    App as AntdApp,
    Button,
    Drawer,
    Form,
    Input,
    InputNumber,
    Modal,
    Popconfirm,
    Select,
    Space,
    Switch,
    Table,
    Tag,
    Tooltip,
    Typography,
} from "antd";
import { Activity, KeyRound, Plus, RefreshCw, Shuffle, Wallet } from "lucide-react";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { DictTag, FormRenderer, StatCard, TestConnectionButton, type FormField } from "@/components/admin";
import {
    adminApi,
    type ChannelBinding,
    type ChannelBindingWrite,
    type ChannelProvider,
    type ChannelRow,
    type ChannelWrite,
    type RegistryModel,
} from "@/services/api/lihuo-server";

import { PageHead, money, time, writeError } from "./shared";

/** 渠道管理：接口全量返回，列表用 CrudPage + 前端分页；密钥只写不读。 */
const PROVIDER_LABEL: Record<ChannelProvider, string> = {
    openai: "OpenAI",
    anthropic: "Anthropic",
    gemini: "Gemini",
    newapi: "New-API",
    custom: "自定义兼容",
    mock: "Mock（本地）",
};

const HEALTH_DICT: Record<string, { label: string; color?: string }> = {
    healthy: { label: "健康", color: "success" },
    degraded: { label: "降级", color: "warning" },
    unhealthy: { label: "不可用", color: "error" },
    unknown: { label: "未探测", color: "default" },
};

/** 上游成本单位是「微分」：1 元 = 100,000,000 微分 */
const MICROS_PER_YUAN = 100_000_000;
const MICROS_PER_YUAN_PER_1M_TOKENS = 100_000;

function costPer1M(micros: number): number {
    return Number((micros / MICROS_PER_YUAN_PER_1M_TOKENS).toFixed(6));
}

function yuan(valueMicros: number, digits = 4): string {
    return `¥${(valueMicros / MICROS_PER_YUAN).toFixed(digits)}`;
}

function parseJsonObject(text: string | undefined, field: string): Record<string, unknown> {
    if (!text || !text.trim()) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error(`${field} 不是合法 JSON`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${field} 必须是 JSON 对象`);
    return parsed as Record<string, unknown>;
}

interface ChannelFormValues {
    name: string;
    providerType: ChannelProvider;
    baseUrl?: string;
    apiKey?: string;
    priority: number;
    weight: number;
    maxConcurrency: number;
    timeoutMs: number;
    connectTimeoutMs: number;
    extraHeaders?: string;
    providerOptions?: string;
}

interface BindingFormValues {
    modelId: string;
    providerModel: string;
    contextLength?: number | null;
    supportsStreaming: boolean;
    supportsVision: boolean;
    supportsTools: boolean;
    supportsVideo: boolean;
    inCostYuan: number;
    outCostYuan: number;
    callCostYuan: number;
}

interface ChannelMeta {
    providers: ChannelProvider[];
    mockAllowed: boolean;
    models: RegistryModel[];
}

const KEY_FIELDS: FormField[] = [
    {
        name: "apiKey",
        label: "新的 API Key",
        type: "text",
        password: true,
        placeholder: "粘贴新密钥",
        rules: [{ required: true, min: 8, message: "至少 8 位" }],
    },
];

export default function ChannelsPage() {
    const { message } = AntdApp.useApp();
    const [meta, setMeta] = useState<ChannelMeta | null>(null);
    const [reloadKey, setReloadKey] = useState(0);
    const [createOpen, setCreateOpen] = useState(false);
    const [editTarget, setEditTarget] = useState<ChannelRow | null>(null);
    const [keyTarget, setKeyTarget] = useState<ChannelRow | null>(null);
    const [bindingTarget, setBindingTarget] = useState<ChannelRow | null>(null);
    const [usageTarget, setUsageTarget] = useState<ChannelRow | null>(null);
    const [routeOpen, setRouteOpen] = useState(false);
    const [busy, setBusy] = useState(false);

    const [createForm] = Form.useForm<ChannelFormValues>();
    const [editForm] = Form.useForm<ChannelFormValues>();
    const [keyForm] = Form.useForm<{ apiKey: string }>();
    const [bindingForm] = Form.useForm<BindingFormValues>();

    const createProvider = Form.useWatch("providerType", createForm);
    const editProvider = editTarget?.providerType;

    const changed = () => setReloadKey((n) => n + 1);

    const modelsById = useMemo(() => {
        const map = new Map<string, RegistryModel>();
        for (const model of meta?.models ?? []) map.set(model.modelId, model);
        return map;
    }, [meta?.models]);

    const toWrite = (values: ChannelFormValues): ChannelWrite => ({
        name: values.name.trim(),
        providerType: values.providerType,
        baseUrl: values.baseUrl?.trim() || undefined,
        apiKey: values.apiKey?.trim() || undefined,
        priority: Number(values.priority),
        weight: Number(values.weight),
        maxConcurrency: Number(values.maxConcurrency),
        timeoutMs: Number(values.timeoutMs),
        connectTimeoutMs: Number(values.connectTimeoutMs),
        extraHeaders: parseJsonObject(values.extraHeaders, "自定义请求头") as Record<string, string>,
        providerOptions: parseJsonObject(values.providerOptions, "Provider 选项"),
    });

    const createFields: FormField[] = [
        { name: "name", label: "渠道名称", type: "text", placeholder: "例如：OpenAI 主渠道", maxLength: 60, rules: [{ required: true, message: "请输入名称" }] },
        {
            name: "providerType",
            label: "Provider 类型",
            type: "select",
            defaultValue: "openai",
            options: (meta?.providers ?? []).map((provider) => ({
                value: provider,
                label: PROVIDER_LABEL[provider] ?? provider,
                disabled: provider === "mock" && !meta?.mockAllowed,
            })),
            rules: [{ required: true }],
        },
        ...(createProvider !== "mock"
            ? [
                  {
                      name: "baseUrl",
                      label: "API Base URL",
                      type: "text" as const,
                      placeholder: "https://api.openai.com",
                      extra: "只填到域名/版本前缀，例如 https://api.openai.com；内网地址需要服务端显式放行",
                      rules: [{ required: true, message: "请输入 Base URL" }],
                  },
                  {
                      name: "apiKey",
                      label: "API Key",
                      type: "text" as const,
                      password: true,
                      placeholder: "sk-...",
                      extra: "加密存储，保存后不可回读，只能更换",
                      rules: [{ required: true, message: "请输入 API Key" }],
                  },
              ]
            : []),
        { name: "priority", label: "优先级", type: "number", span: 8, defaultValue: 100, min: 0, max: 10000 },
        { name: "weight", label: "权重", type: "number", span: 8, defaultValue: 100, min: 0, max: 10000 },
        { name: "maxConcurrency", label: "最大并发（0=不限）", type: "number", span: 8, defaultValue: 16, min: 0, max: 1000 },
        { name: "timeoutMs", label: "请求超时(ms)", type: "number", span: 12, defaultValue: 120000, min: 1000, max: 600000, step: 1000 },
        { name: "connectTimeoutMs", label: "建连超时(ms)", type: "number", span: 12, defaultValue: 10000, min: 500, max: 120000, step: 500 },
        {
            name: "extraHeaders",
            label: "自定义请求头（JSON）",
            type: "json",
            objectOnly: true,
            defaultValue: "{}",
            extra: "Authorization / Host / Content-Type 由系统管理，不允许覆盖",
        },
        { name: "providerOptions", label: "Provider 选项（JSON）", type: "json", objectOnly: true, defaultValue: "{}", extra: "适配器私有参数，例如自定义鉴权头、apiRoot" },
    ];

    const editFields: FormField[] = [
        { name: "name", label: "渠道名称", type: "text", maxLength: 60, rules: [{ required: true }] },
        ...(editProvider !== "mock"
            ? [{ name: "baseUrl", label: "API Base URL", type: "text" as const, rules: [{ required: true }] }]
            : []),
        { name: "priority", label: "优先级", type: "number" as const, span: 8, min: 0, max: 10000 },
        { name: "weight", label: "权重", type: "number" as const, span: 8, min: 0, max: 10000 },
        { name: "maxConcurrency", label: "最大并发（0=不限）", type: "number" as const, span: 8, min: 0, max: 1000 },
        { name: "timeoutMs", label: "请求超时(ms)", type: "number" as const, span: 12, min: 1000, max: 600000, step: 1000 },
        { name: "connectTimeoutMs", label: "建连超时(ms)", type: "number" as const, span: 12, min: 500, max: 120000, step: 500 },
        { name: "extraHeaders", label: "自定义请求头（JSON）", type: "json" as const, objectOnly: true },
        { name: "providerOptions", label: "Provider 选项（JSON）", type: "json" as const, objectOnly: true },
    ];

    const onCreate = async (values: ChannelFormValues) => {
        setBusy(true);
        try {
            await adminApi.createChannel(toWrite(values));
            message.success("渠道已创建");
            setCreateOpen(false);
            createForm.resetFields();
            changed();
        } catch (err) {
            message.error(writeError(err));
        } finally {
            setBusy(false);
        }
    };

    const onEdit = async (values: ChannelFormValues) => {
        if (!editTarget) return;
        setBusy(true);
        try {
            const payload = toWrite(values);
            delete payload.providerType;
            delete payload.apiKey;
            if (editTarget.providerType === "mock") payload.baseUrl = undefined;
            await adminApi.updateChannel(editTarget.id, payload);
            message.success("渠道已更新");
            setEditTarget(null);
            changed();
        } catch (err) {
            message.error(writeError(err));
        } finally {
            setBusy(false);
        }
    };

    const onRotateKey = async (values: { apiKey: string }) => {
        if (!keyTarget) return;
        setBusy(true);
        try {
            const result = await adminApi.rotateChannelKey(keyTarget.id, values.apiKey.trim());
            message.success(`密钥已更新到 v${result.keyVersion}（${result.apiKeyHint}），旧密钥立即失效`);
            setKeyTarget(null);
            keyForm.resetFields();
            changed();
        } catch (err) {
            message.error(writeError(err));
        } finally {
            setBusy(false);
        }
    };

    const onToggle = async (channel: ChannelRow, enabled: boolean) => {
        try {
            await adminApi.updateChannel(channel.id, { status: enabled ? "enabled" : "disabled" });
            message.success(enabled ? "渠道已启用" : "渠道已禁用");
            changed();
        } catch (err) {
            message.error(writeError(err));
        }
    };

    const onHealth = async (channel: ChannelRow) => {
        setBusy(true);
        try {
            const result = await adminApi.healthCheckChannel(channel.id, true);
            if (result.ok) message.success(`探活成功 · ${result.latencyMs}ms`);
            else message.warning(`探活失败：${result.error ?? `HTTP ${result.status}`}`);
            changed();
        } catch (err) {
            message.error(writeError(err));
        } finally {
            setBusy(false);
        }
    };

    const onDelete = async (channel: ChannelRow) => {
        try {
            await adminApi.deleteChannel(channel.id);
            message.success("渠道已删除");
            changed();
        } catch (err) {
            message.error(writeError(err));
        }
    };

    const openEdit = (channel: ChannelRow) => {
        setEditTarget(channel);
        editForm.setFieldsValue({
            name: channel.name,
            providerType: channel.providerType,
            baseUrl: channel.baseUrl,
            priority: channel.priority,
            weight: channel.weight,
            maxConcurrency: channel.maxConcurrency,
            timeoutMs: channel.timeoutMs,
            connectTimeoutMs: channel.connectTimeoutMs,
            extraHeaders: JSON.stringify(channel.extraHeaders ?? {}, null, 2),
            providerOptions: JSON.stringify(channel.providerOptions ?? {}, null, 2),
        });
    };

    const columns: CrudColumn<ChannelRow>[] = [
        {
            key: "name",
            title: "渠道",
            render: (row) => (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                    <Space size={6}>
                        <Typography.Text strong>{row.name}</Typography.Text>
                        <Tag>{PROVIDER_LABEL[row.providerType] ?? row.providerType}</Tag>
                        {row.source === "migrated" && <Tag color="blue">迁移</Tag>}
                    </Space>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {row.id}
                    </Typography.Text>
                </div>
            ),
        },
        {
            key: "baseUrl",
            title: "接入地址",
            width: 240,
            render: (row) => (
                <Typography.Text style={{ fontSize: 12 }} copyable={{ text: row.baseUrl || row.id }}>
                    {row.providerType === "mock" ? "（进程内 mock）" : row.baseUrl}
                </Typography.Text>
            ),
        },
        {
            key: "status",
            title: "状态",
            width: 150,
            render: (row) => (
                <Space direction="vertical" size={2}>
                    <Switch
                        size="small"
                        checked={row.status === "enabled"}
                        checkedChildren="启用"
                        unCheckedChildren="停用"
                        onChange={(checked) => void onToggle(row, checked)}
                    />
                    <Tooltip
                        title={
                            <div style={{ fontSize: 12 }}>
                                <div>最后探活：{row.lastHealthCheckAt ? time(row.lastHealthCheckAt) : "未探测"}</div>
                                <div>超时 {row.timeoutMs}ms / 建连 {row.connectTimeoutMs}ms</div>
                                <div>创建 {time(row.createdAt)}</div>
                                <div>最近错误：{row.lastError ?? "无"}</div>
                            </div>
                        }
                    >
                        <Space size={2}>
                            <DictTag value={row.healthStatus} dict={HEALTH_DICT} />
                            {row.consecutiveFailures > 0 ? (
                                <Typography.Text type="secondary">×{row.consecutiveFailures}</Typography.Text>
                            ) : null}
                        </Space>
                    </Tooltip>
                </Space>
            ),
        },
        {
            key: "schedule",
            title: "调度",
            width: 150,
            render: (row) => (
                <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                    <div>优先级 {row.priority}</div>
                    <div>权重 {row.weight}</div>
                    <div>并发 {row.maxConcurrency === 0 ? "不限" : row.maxConcurrency}</div>
                    <div>超时 {row.timeoutMs}ms / 建连 {row.connectTimeoutMs}ms</div>
                </div>
            ),
        },
        {
            key: "today",
            title: "今日",
            width: 170,
            render: (row) => {
                const today = row.today;
                const rate = today.requests ? Math.round((today.success / today.requests) * 100) : 0;
                return (
                    <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                        <div>
                            {today.requests} 次 · 成功 {rate}%
                        </div>
                        <div>
                            成本 {yuan(today.upstreamCostMicros)}
                            <Typography.Text type="secondary"> / 收入 {money(today.salesCents)}</Typography.Text>
                        </div>
                        <div>平均 {today.avgLatencyMs}ms</div>
                    </div>
                );
            },
        },
        {
            key: "key",
            title: "Key",
            width: 110,
            render: (row) => (
                <div style={{ fontSize: 12 }}>
                    <div>{row.hasApiKey ? row.apiKeyHint : "未配置"}</div>
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                        v{row.apiKeyVersion}
                    </Typography.Text>
                </div>
            ),
        },
        {
            key: "actions",
            title: "操作",
            width: 300,
            render: (row) => (
                <Space size={4} wrap>
                    <TestConnectionButton channelId={row.id} onTested={changed} />
                    <Button size="small" onClick={() => void onHealth(row)} loading={busy}>
                        探活
                    </Button>
                    <Button size="small" icon={<Shuffle size={13} />} onClick={() => setBindingTarget(row)}>
                        映射 {row.bindingCount}
                    </Button>
                    <Button size="small" icon={<Wallet size={13} />} onClick={() => setUsageTarget(row)}>
                        用量
                    </Button>
                    <Button size="small" icon={<KeyRound size={13} />} onClick={() => setKeyTarget(row)}>
                        换钥
                    </Button>
                    <Button size="small" onClick={() => openEdit(row)}>
                        编辑
                    </Button>
                    <Popconfirm title="删除渠道？" description="有模型绑定时无法删除。" onConfirm={() => void onDelete(row)}>
                        <Button size="small" danger>
                            删除
                        </Button>
                    </Popconfirm>
                </Space>
            ),
        },
    ];

    const fetchChannels = useCallback(
        async (q: CrudQuery) => {
            const [result, models] = await Promise.all([adminApi.channels(), adminApi.models()]);
            setMeta({ providers: result.providers, mockAllowed: result.mockAllowed, models: models.items });
            const keyword = q.keyword.trim().toLowerCase();
            const filtered = keyword
                ? result.items.filter((c) => [c.name, c.id, c.baseUrl, c.providerType].some((v) => v.toLowerCase().includes(keyword)))
                : result.items;
            return { items: filtered.slice((q.page - 1) * q.limit, q.page * q.limit), total: filtered.length };
        },
        [reloadKey],
    );

    return (
        <>
            <PageHead
                title="渠道管理"
                desc="统一管理上游连接：优先级、权重、并发、健康与成本。模型通过绑定接入渠道，密钥只写不读。"
                extra={
                    <>
                        <Button icon={<Activity size={14} />} onClick={() => setRouteOpen(true)}>
                            路由决策
                        </Button>
                        <Button icon={<RefreshCw size={14} />} onClick={changed}>
                            刷新
                        </Button>
                        <Button type="primary" icon={<Plus size={14} />} onClick={() => setCreateOpen(true)}>
                            新建渠道
                        </Button>
                    </>
                }
            />
            <Alert
                type="info"
                showIcon
                style={{ marginBottom: 16 }}
                message="渠道 ≠ 模型"
                description="一个模型可以绑定多个渠道，一个渠道也能提供多个模型。用户侧模型列表只展示能力由渠道计算后的结果；未绑定渠道的模型继续走旧网关。"
            />
            <CrudPage<ChannelRow>
                columns={columns}
                fetch={fetchChannels}
                rowKey={(row) => row.id}
                searchPlaceholder="搜索渠道名称 / ID / 地址"
            />

            <Modal title="新建渠道" open={createOpen} onCancel={() => setCreateOpen(false)} onOk={() => createForm.submit()} confirmLoading={busy} width={640} destroyOnClose>
                <FormRenderer<ChannelFormValues> form={createForm} fields={createFields} onFinish={(values) => void onCreate(values)} />
            </Modal>

            <Modal
                title={`编辑渠道 · ${editTarget?.name ?? ""}`}
                open={Boolean(editTarget)}
                onCancel={() => setEditTarget(null)}
                onOk={() => editForm.submit()}
                confirmLoading={busy}
                width={640}
                destroyOnClose
            >
                <FormRenderer<ChannelFormValues> form={editForm} fields={editFields} onFinish={(values) => void onEdit(values)} />
            </Modal>

            <Modal
                title={`更换 API Key · ${keyTarget?.name ?? ""}`}
                open={Boolean(keyTarget)}
                onCancel={() => setKeyTarget(null)}
                onOk={() => keyForm.submit()}
                confirmLoading={busy}
                destroyOnClose
            >
                <Alert
                    type="warning"
                    showIcon
                    style={{ marginBottom: 16 }}
                    message="旧密钥会立即失效"
                    description="保存后密文会被覆盖、密钥版本 +1，进行中的请求不受影响，新请求只用新密钥。"
                />
                <FormRenderer<{ apiKey: string }> form={keyForm} fields={KEY_FIELDS} onFinish={(values) => void onRotateKey(values)} />
            </Modal>

            {bindingTarget ? (
                <BindingsDrawer
                    channel={bindingTarget}
                    models={meta?.models ?? []}
                    modelsById={modelsById}
                    form={bindingForm}
                    onClose={() => setBindingTarget(null)}
                    onChanged={changed}
                />
            ) : null}

            {usageTarget ? <UsageDrawer channel={usageTarget} onClose={() => setUsageTarget(null)} /> : null}

            <RouteDecisionModal open={routeOpen} onClose={() => setRouteOpen(false)} />
        </>
    );
}

/* ------------------------------ 模型映射 ------------------------------ */

function BindingsDrawer({
    channel,
    models,
    modelsById,
    form,
    onClose,
    onChanged,
}: {
    channel: ChannelRow;
    models: RegistryModel[];
    modelsById: Map<string, RegistryModel>;
    form: ReturnType<typeof Form.useForm<BindingFormValues>>[0];
    onClose: () => void;
    onChanged: () => void;
}) {
    const { message } = AntdApp.useApp();
    const [reloadKey, setReloadKey] = useState(0);
    const [busy, setBusy] = useState(false);

    const changed = () => {
        setReloadKey((n) => n + 1);
        onChanged();
    };

    const bind = async (values: BindingFormValues) => {
        setBusy(true);
        try {
            const payload: ChannelBindingWrite & { modelId: string; providerModel: string } = {
                modelId: values.modelId,
                providerModel: values.providerModel.trim(),
                contextLength: values.contextLength ?? null,
                supportsStreaming: values.supportsStreaming,
                supportsVision: values.supportsVision,
                supportsTools: values.supportsTools,
                supportsVideo: values.supportsVideo,
                upstreamInMicrosPer1k: Math.round(Number(values.inCostYuan ?? 0) * MICROS_PER_YUAN_PER_1M_TOKENS),
                upstreamOutMicrosPer1k: Math.round(Number(values.outCostYuan ?? 0) * MICROS_PER_YUAN_PER_1M_TOKENS),
                upstreamCallMicros: Math.round(Number(values.callCostYuan ?? 0) * MICROS_PER_YUAN),
            };
            await adminApi.bindChannelModel(channel.id, payload);
            message.success("已绑定");
            form.resetFields(["providerModel", "contextLength", "inCostYuan", "outCostYuan", "callCostYuan"]);
            changed();
        } catch (err) {
            message.error(writeError(err));
        } finally {
            setBusy(false);
        }
    };

    const patch = async (binding: ChannelBinding, payload: ChannelBindingWrite) => {
        try {
            await adminApi.updateChannelBinding(binding.id, payload);
            message.success("已更新");
            changed();
        } catch (err) {
            message.error(writeError(err));
        }
    };

    const remove = async (binding: ChannelBinding) => {
        try {
            await adminApi.deleteChannelBinding(binding.id);
            message.success("已解绑");
            changed();
        } catch (err) {
            message.error(writeError(err));
        }
    };

    const columns: CrudColumn<ChannelBinding>[] = [
        {
            key: "model",
            title: "逻辑模型 / 上游模型",
            render: (row) => (
                <div style={{ fontSize: 12 }}>
                    <div style={{ fontWeight: 500 }}>{modelsById.get(row.modelId)?.displayName ?? row.modelId}</div>
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                        {row.providerModel}
                    </Typography.Text>
                </div>
            ),
        },
        {
            key: "features",
            title: "能力",
            width: 210,
            render: (row) => (
                <Space size={4} wrap>
                    {row.supportsStreaming && <Tag color="blue">流式</Tag>}
                    {row.supportsVision && <Tag color="purple">图片输入</Tag>}
                    {row.supportsTools && <Tag color="cyan">工具调用</Tag>}
                    {row.supportsVideo && <Tag color="magenta">视频</Tag>}
                    {!row.supportsStreaming && !row.supportsVision && !row.supportsTools && !row.supportsVideo && <Tag>仅基础</Tag>}
                </Space>
            ),
        },
        {
            key: "cost",
            title: "上游成本",
            width: 180,
            render: (row) => (
                <div style={{ fontSize: 12, lineHeight: 1.7 }}>
                    <div>入 {costPer1M(row.upstreamInMicrosPer1k)} 元/1M</div>
                    <div>出 {costPer1M(row.upstreamOutMicrosPer1k)} 元/1M</div>
                    {row.upstreamCallMicros > 0 && <div>按次 {yuan(row.upstreamCallMicros)}</div>}
                </div>
            ),
        },
        {
            key: "enabled",
            title: "启用",
            width: 70,
            render: (row) => <Switch size="small" checked={row.enabled} onChange={(checked) => void patch(row, { enabled: checked })} />,
        },
        {
            key: "actions",
            title: "",
            width: 70,
            render: (row) => (
                <Popconfirm title="解除绑定？" onConfirm={() => void remove(row)}>
                    <Button size="small" danger type="text">
                        解绑
                    </Button>
                </Popconfirm>
            ),
        },
    ];

    const fetchBindings = useCallback(
        async (q: CrudQuery) => {
            const detail = await adminApi.channel(channel.id);
            const items = detail.bindings ?? [];
            return { items: items.slice((q.page - 1) * q.limit, q.page * q.limit), total: items.length };
        },
        [channel.id, reloadKey],
    );

    return (
        <Drawer title={`模型映射 · ${channel.name}`} open onClose={onClose} width={820} destroyOnClose>
            <CrudPage<ChannelBinding> columns={columns} fetch={fetchBindings} rowKey={(row) => String(row.id)} searchPlaceholder="搜索绑定" />
            <Typography.Title level={5} style={{ marginTop: 24 }}>
                新增绑定
            </Typography.Title>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
                能力位必须按上游实际情况勾选，前端模型选择器依赖它判断「能不能用某个功能」。
            </Typography.Paragraph>
            <Form
                form={form}
                layout="vertical"
                initialValues={{
                    supportsStreaming: true,
                    supportsVision: false,
                    supportsTools: false,
                    supportsVideo: false,
                    inCostYuan: 0,
                    outCostYuan: 0,
                    callCostYuan: 0,
                }}
                onFinish={(values) => void bind(values)}
            >
                <Space size={12} style={{ display: "flex" }} align="start">
                    <Form.Item name="modelId" label="逻辑模型" rules={[{ required: true }]} style={{ flex: 1 }}>
                        <Select
                            showSearch
                            optionFilterProp="label"
                            options={models.map((model) => ({
                                value: model.modelId,
                                label: `${model.displayName}（${model.modelId}）`,
                            }))}
                        />
                    </Form.Item>
                    <Form.Item name="providerModel" label="上游模型名" rules={[{ required: true }]} style={{ flex: 1 }}>
                        <Input placeholder="例如 gpt-4o-mini" />
                    </Form.Item>
                    <Form.Item name="contextLength" label="上下文长度" style={{ width: 140 }}>
                        <InputNumber min={1} style={{ width: "100%" }} placeholder="可选" />
                    </Form.Item>
                </Space>
                <Space size={12} style={{ display: "flex" }} align="start">
                    <Form.Item name="inCostYuan" label="输入成本（元/1M tokens）" style={{ flex: 1 }}>
                        <InputNumber min={0} step={0.1} style={{ width: "100%" }} />
                    </Form.Item>
                    <Form.Item name="outCostYuan" label="输出成本（元/1M tokens）" style={{ flex: 1 }}>
                        <InputNumber min={0} step={0.1} style={{ width: "100%" }} />
                    </Form.Item>
                    <Form.Item name="callCostYuan" label="按次成本（元/次）" style={{ flex: 1 }}>
                        <InputNumber min={0} step={0.01} style={{ width: "100%" }} />
                    </Form.Item>
                </Space>
                <Space size={20} style={{ display: "flex", marginBottom: 12 }}>
                    <Form.Item name="supportsStreaming" label="流式" valuePropName="checked" style={{ marginBottom: 0 }}>
                        <Switch size="small" />
                    </Form.Item>
                    <Form.Item name="supportsVision" label="图片输入" valuePropName="checked" style={{ marginBottom: 0 }}>
                        <Switch size="small" />
                    </Form.Item>
                    <Form.Item name="supportsTools" label="工具调用" valuePropName="checked" style={{ marginBottom: 0 }}>
                        <Switch size="small" />
                    </Form.Item>
                    <Form.Item name="supportsVideo" label="视频生成" valuePropName="checked" style={{ marginBottom: 0 }}>
                        <Switch size="small" />
                    </Form.Item>
                    <Button type="primary" htmlType="submit" loading={busy} style={{ marginLeft: "auto" }}>
                        绑定
                    </Button>
                </Space>
            </Form>
        </Drawer>
    );
}

/* ------------------------------ 用量 ------------------------------ */

function UsageDrawer({ channel, onClose }: { channel: ChannelRow; onClose: () => void }) {
    const [summary, setSummary] = useState<Awaited<ReturnType<typeof adminApi.channelUsage>> | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const loadUsage = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            setSummary(await adminApi.channelUsage(channel.id, 7));
        } catch (e) {
            setError(writeError(e));
        } finally {
            setLoading(false);
        }
    }, [channel.id]);

    useEffect(() => {
        void loadUsage();
    }, [loadUsage]);

    return (
        <Drawer title={`渠道用量 · ${channel.name}`} open onClose={onClose} width={720} destroyOnClose>
            <Space direction="vertical" size={16} style={{ width: "100%" }}>
                <Button icon={<RefreshCw size={14} />} onClick={() => void loadUsage()} loading={loading}>
                    刷新
                </Button>
                {error ? <Alert type="error" showIcon message={error} /> : null}
                <div className="grid gap-3 sm:grid-cols-3">
                    <StatCard label="请求数" value={summary?.summary.requests ?? 0} />
                    <StatCard label="成功率" value={`${summary?.summary.requests ? Math.round(((summary.summary.success ?? 0) / summary.summary.requests) * 100) : 0}%`} />
                    <StatCard label="上游成本" value={yuan(summary?.summary.upstreamCostMicros ?? 0)} />
                    <StatCard label="用户消费" value={money(summary?.summary.salesCents ?? 0)} />
                    <StatCard label="毛利" value={yuan(summary?.summary.grossMarginMicros ?? 0)} />
                    <StatCard label="平均延迟" value={`${summary?.summary.avgLatencyMs ?? 0}ms`} />
                </div>
                <Table
                    rowKey="modelId"
                    size="small"
                    pagination={false}
                    loading={loading}
                    dataSource={summary?.models ?? []}
                    columns={[
                        { title: "模型", dataIndex: "modelId" },
                        { title: "请求", dataIndex: "requests" },
                        { title: "失败", dataIndex: "failed" },
                        { title: "上游成本", render: (_, row) => yuan(row.upstreamCostMicros) },
                        { title: "用户消费", render: (_, row) => money(row.salesCents) },
                    ]}
                />
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12 }}>
                    统计窗口：最近 7 天。上游成本按绑定时填写的单价与实际 token 计算，与售价分开累计。
                </Typography.Paragraph>
            </Space>
        </Drawer>
    );
}

/* ------------------------------ 路由决策 ------------------------------ */

function RouteDecisionModal({ open, onClose }: { open: boolean; onClose: () => void }) {
    const columns: CrudColumn<Record<string, unknown>>[] = [
        { key: "created_at", title: "时间", width: 150, render: (row) => time(Number(row.created_at)) },
        { key: "endpoint", title: "端点", width: 110, render: (row) => String(row.endpoint ?? "") },
        { key: "model_id", title: "模型", width: 150, render: (row) => String(row.model_id ?? "") },
        { key: "channel_id", title: "渠道", width: 150, render: (row) => String(row.channel_id ?? "—") },
        { key: "attempt", title: "尝试", width: 56, render: (row) => Number(row.attempt ?? 0) },
        { key: "reason", title: "原因", width: 110, render: (row) => String(row.reason ?? "") },
        {
            key: "key_source",
            title: "来源",
            width: 90,
            render: (row) => (row.key_source === "byok" ? <Tag color="purple">BYOK</Tag> : <Tag>平台</Tag>),
        },
        {
            key: "status",
            title: "结果",
            width: 80,
            render: (row) => <Tag color={row.status === "success" ? "success" : "error"}>{String(row.status ?? "")}</Tag>,
        },
        { key: "latency_ms", title: "耗时", width: 70, render: (row) => `${Number(row.latency_ms ?? 0)}ms` },
        {
            key: "candidates",
            title: "候选",
            render: (row) => {
                const candidates = (row.candidates ?? []) as Array<{ channelId: string; channelName: string; reason: string }>;
                return (
                    <Tooltip
                        title={
                            <div style={{ fontSize: 12 }}>
                                {candidates.map((item) => (
                                    <div key={`${item.channelId}-${item.reason}`}>
                                        {item.channelName || item.channelId}：{item.reason}
                                    </div>
                                ))}
                            </div>
                        }
                    >
                        <Typography.Text style={{ fontSize: 12 }}>{candidates.length} 个</Typography.Text>
                    </Tooltip>
                );
            },
        },
    ];
    const fetchDecisions = useCallback(async (q: CrudQuery) => {
        const result = await adminApi.routeDecisions({ limit: 100 });
        const items = result.items as unknown as Array<Record<string, unknown>>;
        return { items: items.slice((q.page - 1) * q.limit, q.page * q.limit), total: items.length };
    }, []);

    return (
        <Modal title="最近路由决策" open={open} onCancel={onClose} footer={null} width={980}>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
                每次尝试一条记录：选中的渠道、原因（pinned / priority / weighted / failover / legacy_fallback），以及其它候选被淘汰的原因。
            </Typography.Paragraph>
            <CrudPage<Record<string, unknown>> columns={columns} fetch={fetchDecisions} rowKey={(row) => String(row.id)} pageSize={12} searchPlaceholder="搜索决策" />
        </Modal>
    );
}
