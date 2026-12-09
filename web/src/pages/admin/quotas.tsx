import { useCallback, useState } from "react";
import { Alert, App, Button, Descriptions, Form, InputNumber, Modal, Popconfirm, Select, Space } from "antd";
import { Pencil, Plus, Trash2, UserRound } from "lucide-react";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { DictTag, FormRenderer, type FormField } from "@/components/admin";
import { adminApi, type AdminQuotaPlan } from "@/services/api/lihuo-server";

import { PageHead } from "./shared";

/** 自带密钥额度方案：接口全量返回，CrudPage + 前端分页。 */
const BOOL_DICT = {
    true: { label: "启用", color: "green" },
    false: { label: "停用", color: "default" },
};
const DEFAULT_DICT = { true: { label: "默认", color: "blue" }, false: { label: "", color: "default" } };

const defaults = {
    id: "",
    name: "",
    description: "",
    enabled: true,
    isDefault: false,
    qps: 5,
    burst: 10,
    maxConcurrent: 10,
    dailyRequests: 2000,
    imageDaily: 100,
    imageConcurrent: 3,
    audioDaily: 200,
    audioConcurrent: 3,
    streamConcurrent: 5,
    streamIdleTimeoutMs: 60000,
    streamMaxDurationMs: 300000,
    requestTimeoutMs: 120000,
    maxChatRequestBytes: 1048576,
    maxImageRequestBytes: 209715200,
    maxAudioRequestBytes: 10485760,
    maxResponseBytes: 33554432,
};

const LIMIT_FIELDS: Array<{ name: string; label: string }> = [
    { name: "qps", label: "QPS" },
    { name: "burst", label: "Burst" },
    { name: "maxConcurrent", label: "总并发" },
    { name: "dailyRequests", label: "每日总请求" },
    { name: "imageDaily", label: "图片/日" },
    { name: "imageConcurrent", label: "图片并发" },
    { name: "audioDaily", label: "音频/日" },
    { name: "audioConcurrent", label: "音频并发" },
    { name: "streamConcurrent", label: "流并发" },
];
const SIZE_FIELDS: Array<{ name: string; label: string }> = [
    { name: "streamIdleTimeoutMs", label: "流空闲超时 ms" },
    { name: "streamMaxDurationMs", label: "流总时长 ms" },
    { name: "requestTimeoutMs", label: "请求超时 ms" },
    { name: "maxChatRequestBytes", label: "聊天请求体上限" },
    { name: "maxImageRequestBytes", label: "图片请求体上限" },
    { name: "maxAudioRequestBytes", label: "音频请求体上限" },
    { name: "maxResponseBytes", label: "响应体上限" },
];

const PLAN_FIELDS: FormField[] = [
    {
        name: "id",
        label: "计划 ID",
        type: "text",
        span: 12,
        rules: [{ required: true }, { pattern: /^[a-zA-Z0-9_-]{2,64}$/, message: "字母、数字、下划线、短横线" }],
    },
    { name: "name", label: "名称", type: "text", span: 12, rules: [{ required: true }] },
    { name: "description", label: "说明", type: "text", span: 24 },
    ...LIMIT_FIELDS.map((f) => ({ name: f.name, label: f.label, type: "number" as const, span: 8, min: -1, rules: [{ required: true }] })),
    ...SIZE_FIELDS.map((f) => ({ name: f.name, label: f.label, type: "number" as const, span: 8, min: 1 })),
    { name: "enabled", label: "启用", type: "switch", span: 12 },
    { name: "isDefault", label: "设为默认", type: "switch", span: 12 },
];

export default function AdminQuotasPage() {
    const { message } = App.useApp();
    const [plans, setPlans] = useState<AdminQuotaPlan[]>([]);
    const [reloadKey, setReloadKey] = useState(0);
    const [editing, setEditing] = useState<AdminQuotaPlan | null>(null);
    const [form] = Form.useForm<typeof defaults>();
    const [open, setOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    const [assignOpen, setAssignOpen] = useState(false);
    const [assignUserId, setAssignUserId] = useState<number | null>(null);
    const [assignPlanId, setAssignPlanId] = useState<string | null>(null);
    const [assigning, setAssigning] = useState(false);
    const [userQuota, setUserQuota] = useState<Awaited<ReturnType<typeof adminApi.userQuota>> | null>(null);

    const changed = () => setReloadKey((n) => n + 1);

    const openCreate = () => {
        setEditing(null);
        form.setFieldsValue({ ...defaults });
        setOpen(true);
    };

    const openEdit = (plan: AdminQuotaPlan) => {
        setEditing(plan);
        form.setFieldsValue({ ...plan, description: plan.description });
        setOpen(true);
    };

    const submit = async () => {
        const values = await form.validateFields();
        setSaving(true);
        try {
            if (editing) {
                await adminApi.updateQuotaPlan(editing.id, values);
                message.success("计划已更新");
            } else {
                await adminApi.createQuotaPlan(values);
                message.success("计划已创建");
            }
            setOpen(false);
            changed();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    const remove = async (plan: AdminQuotaPlan) => {
        try {
            await adminApi.deleteQuotaPlan(plan.id);
            message.success("计划已删除");
            changed();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "删除失败");
        }
    };

    const lookupUser = async () => {
        if (!assignUserId) return;
        try {
            const quota = await adminApi.userQuota(assignUserId);
            setUserQuota(quota);
            setAssignPlanId(quota.planId);
        } catch (error) {
            setUserQuota(null);
            message.error(error instanceof Error ? error.message : "读取用户配额失败");
        }
    };

    const assign = async () => {
        if (!assignUserId) return;
        setAssigning(true);
        try {
            const quota = await adminApi.assignUserQuota(assignUserId, { planId: assignPlanId });
            setUserQuota(quota);
            message.success("已更新用户配额计划");
            changed();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "分配失败");
        } finally {
            setAssigning(false);
        }
    };

    const columns: CrudColumn<AdminQuotaPlan>[] = [
        {
            key: "name",
            title: "计划",
            render: (plan) => (
                <div>
                    <div className="font-medium">
                        {plan.name} {plan.isDefault ? <DictTag value={true} dict={DEFAULT_DICT} /> : null}
                    </div>
                    <div className="text-xs text-stone-500">{plan.id}</div>
                </div>
            ),
        },
        { key: "qps", title: "QPS / Burst", width: 110, render: (plan) => `${plan.qps} / ${plan.burst}` },
        { key: "concurrent", title: "并发", width: 80, render: (plan) => plan.maxConcurrent },
        { key: "daily", title: "日请求", width: 90, render: (plan) => plan.dailyRequests },
        { key: "media", title: "图片 / 音频", width: 150, render: (plan) => `${plan.imageDaily} / ${plan.audioDaily}` },
        { key: "stream", title: "流并发", width: 80, render: (plan) => plan.streamConcurrent },
        { key: "enabled", title: "状态", width: 80, render: (plan) => <DictTag value={plan.enabled} dict={BOOL_DICT} /> },
        {
            key: "actions",
            title: "操作",
            width: 150,
            render: (plan) => (
                <Space size={2}>
                    <Button size="small" icon={<Pencil size={14} />} onClick={() => openEdit(plan)}>
                        编辑
                    </Button>
                    <Popconfirm title="删除该计划？" onConfirm={() => void remove(plan)}>
                        <Button size="small" danger icon={<Trash2 size={14} />} />
                    </Popconfirm>
                </Space>
            ),
        },
    ];

    const fetchPlans = useCallback(
        async (q: CrudQuery) => {
            const data = await adminApi.quotaPlans();
            setPlans(data.items);
            const keyword = q.keyword.trim().toLowerCase();
            const filtered = keyword
                ? data.items.filter((plan) => [plan.id, plan.name, plan.description].some((v) => v.toLowerCase().includes(keyword)))
                : data.items;
            return { items: filtered.slice((q.page - 1) * q.limit, q.page * q.limit), total: filtered.length };
        },
        [reloadKey],
    );

    return (
        <>
            <PageHead
                title="额度管理"
                desc="管理用户自带 Key 的 QPS、并发、日请求与图片/音频配额；平台模型计费不受影响。"
                extra={
                    <Space>
                        <Button icon={<UserRound size={16} />} onClick={() => setAssignOpen(true)}>
                            分配用户
                        </Button>
                        <Button type="primary" icon={<Plus size={16} />} onClick={openCreate}>
                            新建计划
                        </Button>
                    </Space>
                }
            />
            <Alert
                className="mb-4"
                type="info"
                showIcon
                message="计划只影响 BYOK 资源准入"
                description="删除仍有用户引用的计划会返回 409；请先在用户分配中解除引用。平台渠道继续使用原有余额/计费逻辑。"
            />
            <CrudPage<AdminQuotaPlan> columns={columns} fetch={fetchPlans} rowKey={(plan) => plan.id} searchPlaceholder="搜索计划 ID / 名称 / 说明" />

            <Modal
                title={editing ? `编辑计划 · ${editing.name}` : "新建 自带密钥额度方案"}
                open={open}
                onCancel={() => setOpen(false)}
                onOk={() => void submit()}
                confirmLoading={saving}
                width={760}
                destroyOnClose
            >
                <FormRenderer form={form} fields={PLAN_FIELDS} columns={3} />
            </Modal>

            <Modal
                title="给用户分配 自带密钥额度方案"
                open={assignOpen}
                onCancel={() => setAssignOpen(false)}
                onOk={() => (userQuota ? void assign() : void lookupUser())}
                okText={userQuota ? "保存分配" : "查询用户"}
                confirmLoading={assigning}
                width={620}
                destroyOnClose
            >
                <Space className="mb-4" wrap>
                    <InputNumber
                        placeholder="用户 ID"
                        min={1}
                        value={assignUserId}
                        onChange={(value) => {
                            setAssignUserId(typeof value === "number" ? value : null);
                            setUserQuota(null);
                        }}
                    />
                    <Button onClick={() => void lookupUser()}>查询</Button>
                    <Select
                        className="w-56"
                        placeholder="选择计划"
                        value={assignPlanId}
                        onChange={(value) => setAssignPlanId(value)}
                        options={plans.filter((plan) => plan.enabled).map((plan) => ({ value: plan.id, label: `${plan.name}（${plan.id}）` }))}
                        allowClear
                    />
                </Space>
                {userQuota ? (
                    <Descriptions size="small" column={2} bordered>
                        <Descriptions.Item label="用户 ID">{userQuota.userId}</Descriptions.Item>
                        <Descriptions.Item label="当前计划">{userQuota.plan.name}</Descriptions.Item>
                        <Descriptions.Item label="今日请求">
                            {userQuota.usage.requests} / {userQuota.limits.dailyRequests}
                        </Descriptions.Item>
                        <Descriptions.Item label="并发">
                            {userQuota.usage.concurrent} / {userQuota.limits.maxConcurrent}
                        </Descriptions.Item>
                        <Descriptions.Item label="图片">
                            {userQuota.usage.image} / {userQuota.limits.imageDaily}
                        </Descriptions.Item>
                        <Descriptions.Item label="音频">
                            {userQuota.usage.audio} / {userQuota.limits.audioDaily}
                        </Descriptions.Item>
                    </Descriptions>
                ) : (
                    <div className="text-xs text-stone-500">输入用户 ID 后查询当前配额，再选择要分配的计划。</div>
                )}
            </Modal>
        </>
    );
}
