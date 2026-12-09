import { useCallback, useEffect, useMemo, useState } from "react";
import {
    Alert,
    App as AntdApp,
    Button,
    Card,
    Descriptions,
    Form,
    Input,
    InputNumber,
    Modal,
    Select,
    Space,
    Table,
    Tabs,
    Typography,
} from "antd";
import { Plus, RefreshCw } from "lucide-react";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { DictTag, FormRenderer, type FormField } from "@/components/admin";
import { adminApi } from "@/services/api/lihuo-server";
import {
    createErrorRule,
    getChannelCapabilities,
    getChannelContract,
    listCompensations,
    listErrorRules,
    verifyChannelCapability,
    verifyErrorRule,
    type ChannelContract,
    type CompensationItem,
    type ErrorRule,
} from "@/services/api/provider-governance";

import { PageHead, time, writeError } from "./shared";

/**
 * 供应商管理
 * ------------------------------------------------------------
 * 能力矩阵（固定 7 行，不做分页）、错误规则（接口全量返回 → 前端分页）、
 * 任务补偿（接口支持 page/limit/total → 真分页）。页面只登记证据，不改账。
 */
const LEVEL_DICT: Record<string, { label: string; color?: string }> = {
    verified: { label: "已验证", color: "green" },
    declared: { label: "仅声明", color: "blue" },
    not_tested: { label: "未验证", color: "default" },
    unknown: { label: "未知", color: "default" },
    unsupported: { label: "不支持", color: "red" },
};
const RULE_STATUS_DICT: Record<string, { label: string; color?: string }> = {
    verified: { label: "已验证", color: "green" },
    unverified: { label: "未验证", color: "orange" },
    disabled: { label: "已停用", color: "default" },
};
const COMP_STATUS_DICT: Record<string, { label: string; color?: string }> = {
    pending: { label: "待核对", color: "blue" },
    checking: { label: "核对中", color: "gold" },
    needs_attention: { label: "需人工", color: "orange" },
    resolved: { label: "已解决", color: "green" },
    exhausted: { label: "已耗尽", color: "red" },
};
const COMP_KIND_DICT: Record<string, { label: string }> = {
    create_unknown: { label: "创建结果未知" },
    persist_unconfirmed: { label: "落库未确认" },
    cancel_unconfirmed: { label: "取消未确认" },
};

const RULE_STATUS_OPTIONS = [
    { value: "", label: "全部状态" },
    { value: "verified", label: "已验证" },
    { value: "unverified", label: "未验证" },
    { value: "disabled", label: "已停用" },
];
const COMP_STATUS_OPTIONS = [
    { value: "", label: "全部状态" },
    { value: "pending", label: "待核对" },
    { value: "checking", label: "核对中" },
    { value: "needs_attention", label: "需人工" },
    { value: "resolved", label: "已解决" },
    { value: "exhausted", label: "已耗尽" },
];
const COMP_KIND_OPTIONS = [
    { value: "", label: "全部类型" },
    { value: "create_unknown", label: "创建结果未知" },
    { value: "persist_unconfirmed", label: "落库未确认" },
    { value: "cancel_unconfirmed", label: "取消未确认" },
];

export default function AdminProviderGovernancePage() {
    return (
        <>
            <PageHead
                title="供应商管理"
                desc="能力验证、错误规则与任务补偿。未验证的能力不会影响账务；未验证的规则不会触发自动退款。"
            />
            <Tabs
                defaultActiveKey="capabilities"
                items={[
                    { key: "capabilities", label: "渠道能力", children: <CapabilitiesPanel /> },
                    { key: "rules", label: "错误规则", children: <ErrorRulesPanel /> },
                    { key: "compensations", label: "任务补偿", children: <CompensationsPanel /> },
                ]}
            />
        </>
    );
}

/* ------------------------------ 渠道能力 ------------------------------ */

function CapabilitiesPanel() {
    const { message } = AntdApp.useApp();
    const [channels, setChannels] = useState<Awaited<ReturnType<typeof adminApi.channels>> | null>(null);
    const [channelsLoading, setChannelsLoading] = useState(true);
    const [channelsError, setChannelsError] = useState<string | null>(null);
    const [channelId, setChannelId] = useState("");
    const [contract, setContract] = useState<ChannelContract | null>(null);
    const [idempotency, setIdempotency] = useState<Awaited<ReturnType<typeof getChannelCapabilities>> | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [target, setTarget] = useState<{ capability: string; label: string } | null>(null);
    const [reloadKey, setReloadKey] = useState(0);

    useEffect(() => {
        let alive = true;
        setChannelsLoading(true);
        setChannelsError(null);
        adminApi
            .channels()
            .then((result) => {
                if (alive) setChannels(result);
            })
            .catch((e: unknown) => {
                if (alive) setChannelsError(writeError(e));
            })
            .finally(() => {
                if (alive) setChannelsLoading(false);
            });
        return () => {
            alive = false;
        };
    }, [reloadKey]);

    const load = useCallback(async (id: string) => {
        if (!id) return;
        setLoading(true);
        setError(null);
        try {
            const [nextContract, nextIdempotency] = await Promise.all([getChannelContract(id), getChannelCapabilities(id)]);
            setContract(nextContract);
            setIdempotency(nextIdempotency);
        } catch (e) {
            setError(writeError(e));
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (!channelId && channels?.items?.length) {
            const first = channels.items[0].id;
            setChannelId(first);
            void load(first);
        }
    }, [channels, channelId, load]);

    const columns = useMemo<CrudColumn<ChannelContract["capabilities"][number]>[]>(
        () => [
            { key: "label", title: "能力", width: 160, render: (row) => row.label },
            { key: "level", title: "等级", width: 110, render: (row) => <DictTag value={row.level} dict={LEVEL_DICT} unknownText={row.level} /> },
            {
                key: "adapter",
                title: "适配器",
                width: 90,
                render: (row) => (row.adapterSupported ? "已实现" : <Typography.Text type="danger">未实现</Typography.Text>),
            },
            { key: "note", title: "说明", render: (row) => <Typography.Text type="secondary" style={{ fontSize: 12 }}>{row.note}</Typography.Text> },
            {
                key: "verification",
                title: "最近证据",
                render: (row) =>
                    row.verification ? (
                        <Typography.Text style={{ fontSize: 12 }} ellipsis={{ tooltip: row.verification.evidence }}>
                            {row.verification.status} · {time(row.verification.verifiedAt)}
                        </Typography.Text>
                    ) : (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            无记录
                        </Typography.Text>
                    ),
            },
            {
                key: "actions",
                title: "操作",
                width: 100,
                render: (row) => (
                    <Button size="small" onClick={() => setTarget({ capability: row.capability, label: row.label })}>
                        登记验证
                    </Button>
                ),
            },
        ],
        [],
    );

    if (channelsLoading) return <div style={{ padding: 48, textAlign: "center" }}>加载渠道中…</div>;
    if (channelsError) return <Alert type="error" showIcon message="加载失败" description={channelsError} />;
    if (channels && channels.items.length === 0) {
        return <Alert type="info" showIcon message="还没有任何渠道" description="先在「渠道管理」创建渠道，再回来登记能力验证。" />;
    }

    return (
        <Space direction="vertical" size={16} style={{ width: "100%" }}>
            <Space wrap>
                <Select
                    style={{ minWidth: 260 }}
                    value={channelId}
                    onChange={(value) => {
                        setChannelId(value);
                        void load(value);
                    }}
                    options={(channels?.items ?? []).map((channel) => ({
                        value: channel.id,
                        label: `${channel.name}（${channel.providerType}）`,
                    }))}
                />
                <Button icon={<RefreshCw size={14} />} onClick={() => void load(channelId)} loading={loading}>
                    刷新
                </Button>
                <Button icon={<RefreshCw size={14} />} onClick={() => setReloadKey((n) => n + 1)}>
                    刷新渠道
                </Button>
            </Space>

            {error ? <Alert type="error" showIcon message={error} /> : null}

            <Card size="small" title="能力矩阵">
                <Table
                    rowKey="capability"
                    size="small"
                    loading={loading}
                    columns={columns}
                    dataSource={contract?.capabilities ?? []}
                    pagination={false}
                />
            </Card>

            <Card size="small" title="费用能力">
                {contract?.fee ? (
                    <Descriptions size="small" column={3}>
                        <Descriptions.Item label="可查询费用">
                            {contract.fee.queryable ? <DictTag value={true} dict={{ true: { label: "已验证", color: "green" } }} /> : <DictTag value={false} dict={{ false: { label: "未验证" } }} />}
                        </Descriptions.Item>
                        <Descriptions.Item label="币种">{contract.fee.currency ?? "—"}</Descriptions.Item>
                        <Descriptions.Item label="单位">{contract.fee.unit ?? "—"}</Descriptions.Item>
                        <Descriptions.Item label="说明" span={3}>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                {contract.fee.note}
                            </Typography.Text>
                        </Descriptions.Item>
                    </Descriptions>
                ) : (
                    <Typography.Text type="secondary">选择渠道后显示</Typography.Text>
                )}
            </Card>

            <Card size="small" title="创建请求幂等（决定「结果未知时能否自动重放」）">
                {idempotency ? (
                    <Descriptions size="small" column={3}>
                        <Descriptions.Item label="等级">
                            <DictTag value={idempotency.level} dict={LEVEL_DICT} unknownText={idempotency.level} />
                        </Descriptions.Item>
                        <Descriptions.Item label="渠道声明">
                            {idempotency.declared === null ? "未声明" : idempotency.declared ? "声明支持" : "声明不支持"}
                        </Descriptions.Item>
                        <Descriptions.Item label="最近验证">
                            {idempotency.latest ? `${idempotency.latest.status} · ${time(idempotency.latest.verifiedAt)}` : "无"}
                        </Descriptions.Item>
                        <Descriptions.Item label="说明" span={3}>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                只有「已验证」才允许在结果未知时自动重放创建请求；渠道声明不等于上游行为。
                            </Typography.Text>
                        </Descriptions.Item>
                    </Descriptions>
                ) : (
                    <Typography.Text type="secondary">选择渠道后显示</Typography.Text>
                )}
            </Card>

            <VerifyCapabilityModal
                channelId={channelId}
                target={target}
                onClose={() => setTarget(null)}
                onDone={async () => {
                    setTarget(null);
                    message.success("验证记录已写入");
                    await load(channelId);
                }}
            />
        </Space>
    );
}

function VerifyCapabilityModal({
    channelId,
    target,
    onClose,
    onDone,
}: {
    channelId: string;
    target: { capability: string; label: string } | null;
    onClose: () => void;
    onDone: () => Promise<void>;
}) {
    const { message } = AntdApp.useApp();
    const [form] = Form.useForm<{ status: "verified" | "failed"; evidence: string; note?: string }>();
    const [saving, setSaving] = useState(false);

    const fields: FormField[] = [
        {
            name: "status",
            label: "结论",
            type: "select",
            rules: [{ required: true }],
            options: [
                { value: "verified", label: "已验证可用" },
                { value: "failed", label: "验证失败 / 不可用" },
            ],
        },
        {
            name: "evidence",
            label: "证据",
            type: "textarea",
            rows: 4,
            maxLength: 4000,
            showCount: true,
            placeholder: "例：官方文档 /v1/videos 返回字段说明；或隔离环境实测：同一幂等键重放返回同一 task id",
            rules: [{ required: true, min: 10, message: "至少 10 个字符" }],
        },
        { name: "note", label: "备注", type: "text", maxLength: 500, placeholder: "验证人、环境、时间等" },
    ];

    const submit = async () => {
        if (!target) return;
        const values = await form.validateFields();
        setSaving(true);
        try {
            await verifyChannelCapability(channelId, target.capability, values);
            await onDone();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal
            open={Boolean(target)}
            title={target ? `登记验证 · ${target.label}` : ""}
            onCancel={onClose}
            onOk={() => void submit()}
            okText="写入验证记录"
            confirmLoading={saving}
            destroyOnClose
        >
            <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 12 }}
                message="证据必须可追溯"
                description="请填写官方文档链接、错误码说明，或隔离环境的实际响应摘要；不要粘贴 API Key。"
            />
            <FormRenderer form={form} fields={fields} />
        </Modal>
    );
}

/* ------------------------------ 错误规则 ------------------------------ */

function ErrorRulesPanel() {
    const { message } = AntdApp.useApp();
    const [status, setStatus] = useState("");
    const [providerType, setProviderType] = useState("");
    const [hasVerified, setHasVerified] = useState(true);
    const [reloadKey, setReloadKey] = useState(0);
    const [creating, setCreating] = useState(false);
    const [verifying, setVerifying] = useState<ErrorRule | null>(null);

    const columns: CrudColumn<ErrorRule>[] = [
        { key: "id", title: "#", width: 60, render: (row) => row.id },
        {
            key: "scope",
            title: "作用域",
            width: 110,
            render: (row) => (row.scope === "channel" ? `渠道 ${row.channelId ?? ""}` : `Provider ${row.providerType}`),
        },
        {
            key: "statusCode",
            title: "状态码",
            width: 110,
            render: (row) => (row.statusMin === row.statusMax ? String(row.statusMin) : `${row.statusMin}-${row.statusMax}`),
        },
        { key: "errorType", title: "错误类型", width: 180, render: (row) => row.errorType ?? <Typography.Text type="secondary">任意</Typography.Text> },
        {
            key: "semantics",
            title: "语义",
            width: 120,
            render: (row) => (row.semantics === "not_accepted" ? "未受理（可退款）" : "未知"),
        },
        { key: "status", title: "状态", width: 100, render: (row) => <DictTag value={row.status} dict={RULE_STATUS_DICT} unknownText={row.status} /> },
        { key: "version", title: "版本", width: 70, render: (row) => row.version },
        { key: "evidence", title: "证据", render: (row) => row.evidence ?? "—" },
        { key: "updatedAt", title: "更新时间", width: 170, render: (row) => time(row.updatedAt) },
        {
            key: "actions",
            title: "操作",
            width: 100,
            render: (row) => (
                <Button size="small" onClick={() => setVerifying(row)}>
                    {row.status === "verified" ? "停用" : "验证"}
                </Button>
            ),
        },
    ];

    const fetchRules = useCallback(
        async (q: CrudQuery) => {
            const data = await listErrorRules({ status: status || undefined, providerType: providerType || undefined });
            setHasVerified(data.hasVerifiedRejectionRules);
            const keyword = q.keyword.trim().toLowerCase();
            const filtered = keyword
                ? data.items.filter((row) => [row.errorType ?? "", row.evidence ?? "", row.providerType, row.channelId ?? ""].some((v) => v.toLowerCase().includes(keyword)))
                : data.items;
            return { items: filtered.slice((q.page - 1) * q.limit, q.page * q.limit), total: filtered.length };
        },
        [status, providerType, reloadKey],
    );

    return (
        <Space direction="vertical" size={16} style={{ width: "100%" }}>
            {!hasVerified ? (
                <Alert
                    type="warning"
                    showIcon
                    message="当前没有任何已验证的拒绝规则"
                    description="这意味着所有 4xx 都会被当作「结果未知」：不自动退款、不重试创建，全部进入人工核对。这是有意的保守默认值。"
                />
            ) : null}

            <CrudPage<ErrorRule>
                columns={columns}
                fetch={fetchRules}
                rowKey={(row) => String(row.id)}
                searchPlaceholder="搜索错误类型 / 证据 / Provider"
                toolbar={
                    <Space wrap>
                        <Select style={{ width: 180 }} value={status} onChange={setStatus} options={RULE_STATUS_OPTIONS} />
                        <Input
                            style={{ width: 200 }}
                            placeholder="Provider（openai / newapi）"
                            value={providerType}
                            onChange={(e) => setProviderType(e.target.value.trim())}
                            allowClear
                        />
                        <Button icon={<RefreshCw size={14} />} onClick={() => setReloadKey((n) => n + 1)}>
                            刷新
                        </Button>
                        <Button type="primary" icon={<Plus size={14} />} onClick={() => setCreating(true)}>
                            新建规则
                        </Button>
                    </Space>
                }
            />

            <CreateRuleModal
                open={creating}
                onClose={() => setCreating(false)}
                onDone={async () => {
                    setCreating(false);
                    message.success("规则已创建（默认未验证，不会影响账务）");
                    setReloadKey((n) => n + 1);
                }}
            />
            <VerifyRuleModal
                rule={verifying}
                onClose={() => setVerifying(null)}
                onDone={async () => {
                    setVerifying(null);
                    message.success("规则状态已更新");
                    setReloadKey((n) => n + 1);
                }}
            />
        </Space>
    );
}

function CreateRuleModal({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => Promise<void> }) {
    const { message } = AntdApp.useApp();
    const [form] = Form.useForm();
    const [saving, setSaving] = useState(false);
    const scope = Form.useWatch("scope", form) as "provider" | "channel" | undefined;

    const fields: FormField[] = [
        {
            name: "scope",
            label: "作用域",
            type: "select",
            rules: [{ required: true }],
            options: [
                { value: "provider", label: "整个 Provider（谨慎）" },
                { value: "channel", label: "单个渠道（推荐）" },
            ],
        },
        {
            name: "providerType",
            label: "Provider",
            type: "select",
            rules: [{ required: true }],
            options: [
                { value: "openai", label: "openai" },
                { value: "newapi", label: "newapi" },
                { value: "custom", label: "custom" },
            ],
        },
        ...(scope === "channel"
            ? [{ name: "channelId", label: "渠道 ID", type: "text" as const, placeholder: "ch_xxx", rules: [{ required: true }] }]
            : []),
        { name: "statusMin", label: "状态码下限", type: "number", span: 12, min: 400, max: 599, rules: [{ required: true }] },
        { name: "statusMax", label: "状态码上限", type: "number", span: 12, min: 400, max: 599, rules: [{ required: true }] },
        {
            name: "errorType",
            label: "错误类型（可空）",
            type: "text",
            placeholder: "invalid_request_error",
            extra: "例如 invalid_request_error；留空表示匹配该状态码下的任意错误体",
        },
        {
            name: "semantics",
            label: "拒绝语义",
            type: "select",
            rules: [{ required: true }],
            options: [
                { value: "not_accepted", label: "明确未受理（允许退款）" },
                { value: "unknown", label: "未知（不退款）" },
            ],
        },
        { name: "note", label: "备注", type: "text", maxLength: 500 },
    ];

    const submit = async () => {
        const values = await form.validateFields();
        setSaving(true);
        try {
            await createErrorRule({
                scope: values.scope,
                providerType: values.providerType,
                channelId: values.scope === "channel" ? values.channelId : null,
                statusMin: Number(values.statusMin),
                statusMax: Number(values.statusMax),
                errorType: values.errorType ? String(values.errorType).trim() : null,
                semantics: values.semantics,
                note: values.note ? String(values.note) : null,
            });
            await onDone();
            form.resetFields();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal open={open} title="新建拒绝规则" onCancel={onClose} onOk={() => void submit()} okText="创建（未验证）" confirmLoading={saving} destroyOnClose>
            <Alert
                type="info"
                showIcon
                style={{ marginBottom: 12 }}
                message="规则创建后是「未验证」状态"
                description="未验证规则不参与任何账务判断。验证需要单独一步，并填写可追溯证据。"
            />
            <FormRenderer
                form={form}
                fields={fields}
                columns={2}
                initialValues={{ scope: "provider", providerType: "openai", statusMin: 400, statusMax: 499, semantics: "not_accepted" }}
            />
        </Modal>
    );
}

function VerifyRuleModal({ rule, onClose, onDone }: { rule: ErrorRule | null; onClose: () => void; onDone: () => Promise<void> }) {
    const { message } = AntdApp.useApp();
    const [form] = Form.useForm<{ status: "verified" | "disabled"; evidence?: string }>();
    const [saving, setSaving] = useState(false);

    const fields: FormField[] = [
        {
            name: "status",
            label: "目标状态",
            type: "select",
            rules: [{ required: true }],
            options: [
                { value: "verified", label: "验证通过" },
                { value: "disabled", label: "停用（回到未知）" },
            ],
        },
        {
            name: "evidence",
            label: "验证证据",
            type: "textarea",
            rows: 4,
            maxLength: 4000,
            showCount: true,
            placeholder: "官方文档链接 / 错误码说明 / 隔离环境实测响应摘要",
            extra: "仅「验证通过」必填，至少 10 个字符；停用可不填",
        },
    ];

    const submit = async () => {
        if (!rule) return;
        const values = await form.validateFields();
        setSaving(true);
        try {
            await verifyErrorRule(rule.id, values);
            await onDone();
            form.resetFields();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal
            open={Boolean(rule)}
            title={rule ? `规则 #${rule.id}` : ""}
            onCancel={onClose}
            onOk={() => void submit()}
            okText="提交"
            confirmLoading={saving}
            destroyOnClose
        >
            <FormRenderer form={form} fields={fields} initialValues={{ status: rule?.status === "verified" ? "disabled" : "verified" }} />
        </Modal>
    );
}

/* ------------------------------ 任务补偿 ------------------------------ */

function CompensationsPanel() {
    const [status, setStatus] = useState("");
    const [kind, setKind] = useState("");
    const [reloadKey, setReloadKey] = useState(0);
    const [detail, setDetail] = useState<CompensationItem | null>(null);

    const columns: CrudColumn<CompensationItem>[] = [
        { key: "id", title: "#", width: 60, render: (row) => row.id },
        { key: "kind", title: "类型", width: 130, render: (row) => <DictTag value={row.kind} dict={COMP_KIND_DICT} unknownText={row.kind} /> },
        {
            key: "status",
            title: "状态",
            width: 100,
            render: (row) => <DictTag value={row.status} dict={COMP_STATUS_DICT} unknownText={row.status} />,
        },
        { key: "taskId", title: "任务", width: 180, render: (row) => row.taskId ?? "—" },
        { key: "providerTaskId", title: "上游任务 ID", width: 180, render: (row) => row.providerTaskId ?? "—" },
        { key: "model", title: "模型", width: 140, render: (row) => row.model },
        { key: "attempts", title: "尝试", width: 70, render: (row) => row.attempts },
        { key: "lastError", title: "最后错误", render: (row) => row.lastError ?? "—" },
        { key: "nextCheckAt", title: "下次核对", width: 170, render: (row) => (row.nextCheckAt ? time(row.nextCheckAt) : "—") },
        {
            key: "actions",
            title: "操作",
            width: 90,
            render: (row) => (
                <Button size="small" onClick={() => setDetail(row)}>
                    详情
                </Button>
            ),
        },
    ];

    const fetchCompensations = useCallback(
        async (q: CrudQuery) => {
            const result = await listCompensations({ status: status || undefined, kind: kind || undefined, page: q.page, limit: q.limit });
            return { items: result.items, total: result.total };
        },
        [status, kind, reloadKey],
    );

    return (
        <Space direction="vertical" size={16} style={{ width: "100%" }}>
            <Alert
                type="info"
                showIcon
                message="补偿记录只提供证据，不直接动账"
                description="核对器只读上游状态；结算 / 退款必须去「用量审核」由管理员确认。同一记录可能被核对多次，`attempts` 即尝试次数。"
            />
            <CrudPage<CompensationItem>
                columns={columns}
                fetch={fetchCompensations}
                rowKey={(row) => String(row.id)}
                searchPlaceholder="搜索任务 / 错误"
                toolbar={
                    <Space wrap>
                        <Select style={{ width: 160 }} value={status} onChange={setStatus} options={COMP_STATUS_OPTIONS} />
                        <Select style={{ width: 200 }} value={kind} onChange={setKind} options={COMP_KIND_OPTIONS} />
                        <Button icon={<RefreshCw size={14} />} onClick={() => setReloadKey((n) => n + 1)}>
                            刷新
                        </Button>
                    </Space>
                }
            />
            <Modal open={Boolean(detail)} title={detail ? `补偿记录 #${detail.id}` : ""} footer={null} width={760} onCancel={() => setDetail(null)}>
                {detail ? (
                    <Descriptions size="small" column={2} bordered>
                        <Descriptions.Item label="类型">
                            <DictTag value={detail.kind} dict={COMP_KIND_DICT} unknownText={detail.kind} />
                        </Descriptions.Item>
                        <Descriptions.Item label="状态">
                            <DictTag value={detail.status} dict={COMP_STATUS_DICT} unknownText={detail.status} />
                        </Descriptions.Item>
                        <Descriptions.Item label="用户">{detail.userId}</Descriptions.Item>
                        <Descriptions.Item label="预扣记录">{detail.usageRecordId ?? "—"}</Descriptions.Item>
                        <Descriptions.Item label="任务">{detail.taskId ?? "—"}</Descriptions.Item>
                        <Descriptions.Item label="上游任务">{detail.providerTaskId ?? "—"}</Descriptions.Item>
                        <Descriptions.Item label="渠道">{detail.channelId ?? "—"}</Descriptions.Item>
                        <Descriptions.Item label="上游模型">{detail.providerModel ?? "—"}</Descriptions.Item>
                        <Descriptions.Item label="幂等键" span={2}>
                            {detail.idempotencyKey ?? "—"}
                        </Descriptions.Item>
                        <Descriptions.Item label="最后错误" span={2}>
                            {detail.lastError ?? "—"}
                        </Descriptions.Item>
                        <Descriptions.Item label="Provider 结果" span={2}>
                            <pre style={{ margin: 0, maxHeight: 240, overflow: "auto", fontSize: 12 }}>
                                {detail.providerResult ? JSON.stringify(detail.providerResult, null, 2) : "—"}
                            </pre>
                        </Descriptions.Item>
                    </Descriptions>
                ) : null}
            </Modal>
        </Space>
    );
}
