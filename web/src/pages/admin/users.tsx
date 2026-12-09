import { useCallback, useState } from "react";
import { App as AntdApp, Button, Form, Modal, Popconfirm, Space, Typography } from "antd";
import { Plus } from "lucide-react";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { DictTag, FormRenderer, type FormField } from "@/components/admin";
import { adminApi, type AdminUser } from "@/services/api/lihuo-server";

import { PageHead, money, time, writeError } from "./shared";

/** 用户中心：接口全量返回，列表用 CrudPage + 前端分页（搜索与切片均在前端）。 */
const ROLE_DICT = {
    admin: { label: "管理员", color: "purple" },
    user: { label: "普通用户", color: "default" },
};
const STATUS_DICT = {
    active: { label: "正常", color: "green" },
    banned: { label: "已封禁", color: "red" },
};

interface CreateValues {
    username: string;
    password: string;
    role: "admin" | "user";
    quotaCents: number;
}
interface AdjustValues {
    amount: number;
    reason: string;
}

const CREATE_FIELDS: FormField[] = [
    { name: "username", label: "用户名", type: "text", rules: [{ required: true, message: "请输入用户名" }] },
    { name: "password", label: "初始密码", type: "text", password: true, rules: [{ required: true, message: "请输入密码" }] },
    {
        name: "role",
        label: "角色",
        type: "select",
        defaultValue: "user",
        options: [
            { value: "user", label: "普通用户" },
            { value: "admin", label: "管理员" },
        ],
    },
    {
        name: "quotaCents",
        label: "初始额度（分）",
        type: "number",
        defaultValue: 0,
        min: 0,
        precision: 0,
        extra: "100 分 = ¥1.00",
    },
];

const ADJUST_FIELDS = (label: string, extra: string, placeholder: string): FormField[] => [
    {
        name: "amount",
        label,
        type: "number",
        precision: 0,
        rules: [{ required: true, message: "请输入数值" }],
        extra,
    },
    {
        name: "reason",
        label: "原因",
        type: "text",
        maxLength: 100,
        placeholder,
        rules: [{ required: true, message: "请填写原因" }],
        extra: "会写进流水，用户也能看到。",
    },
];

export default function UsersPage() {
    const { message } = AntdApp.useApp();
    const [reloadKey, setReloadKey] = useState(0);
    const [createOpen, setCreateOpen] = useState(false);
    const [quotaTarget, setQuotaTarget] = useState<AdminUser | null>(null);
    const [pointsTarget, setPointsTarget] = useState<AdminUser | null>(null);
    const [busy, setBusy] = useState(false);
    const [createForm] = Form.useForm<CreateValues>();
    const [quotaForm] = Form.useForm<AdjustValues>();
    const [pointsForm] = Form.useForm<AdjustValues>();

    const changed = () => setReloadKey((n) => n + 1);

    const onCreate = async (v: CreateValues) => {
        setBusy(true);
        try {
            await adminApi.createUser({
                username: v.username.trim(),
                password: v.password,
                role: v.role,
                quotaCents: Number(v.quotaCents ?? 0),
            });
            message.success("用户已创建");
            setCreateOpen(false);
            createForm.resetFields();
            changed();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const onQuota = async (v: AdjustValues) => {
        if (!quotaTarget) return;
        setBusy(true);
        try {
            const result = await adminApi.creditUser(quotaTarget.id, { amountCents: Number(v.amount), reason: v.reason.trim() });
            message.success(`已入账，当前余额 ${(result.balanceCents / 100).toFixed(2)} 元`);
            setQuotaTarget(null);
            changed();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const onPoints = async (v: AdjustValues) => {
        if (!pointsTarget) return;
        setBusy(true);
        try {
            const result = await adminApi.creditPoints(pointsTarget.id, { amount: Number(v.amount), reason: v.reason.trim() });
            message.success(`已调整，当前积分 ${result.balance}`);
            setPointsTarget(null);
            changed();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const toggleStatus = async (u: AdminUser) => {
        setBusy(true);
        try {
            await adminApi.updateUser(u.id, { status: u.status === "active" ? "banned" : "active" });
            message.success(u.status === "active" ? "已封禁，该用户所有会话立即失效" : "已解封");
            changed();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const columns: CrudColumn<AdminUser>[] = [
        { key: "id", title: "ID", width: 64, render: (u) => u.id },
        { key: "username", title: "用户名", render: (u) => u.username },
        { key: "role", title: "角色", width: 100, render: (u) => <DictTag value={u.role} dict={ROLE_DICT} unknownText={u.role} /> },
        { key: "status", title: "状态", width: 100, render: (u) => <DictTag value={u.status} dict={STATUS_DICT} unknownText={u.status} /> },
        { key: "quotaCents", title: "剩余额度", width: 120, align: "right", render: (u) => money(u.quotaCents) },
        { key: "points", title: "积分", width: 100, align: "right", render: (u) => u.points ?? 0 },
        { key: "createdAt", title: "创建时间", width: 170, render: (u) => time(u.createdAt) },
        {
            key: "actions",
            title: "操作",
            width: 240,
            render: (u) => (
                <Space size={4}>
                    <Button
                        type="link"
                        size="small"
                        onClick={() => {
                            quotaForm.setFieldsValue({ amount: 0, reason: "" });
                            setQuotaTarget(u);
                        }}
                    >
                        调整额度
                    </Button>
                    <Button
                        type="link"
                        size="small"
                        onClick={() => {
                            pointsForm.setFieldsValue({ amount: 0, reason: "" });
                            setPointsTarget(u);
                        }}
                    >
                        调积分
                    </Button>
                    <Popconfirm
                        title={u.status === "active" ? "封禁该用户？" : "解封该用户？"}
                        description="封禁会立即吊销该用户的全部会话。"
                        onConfirm={() => void toggleStatus(u)}
                        okButtonProps={{ danger: u.status === "active" }}
                    >
                        <Button type="link" size="small" danger={u.status === "active"}>
                            {u.status === "active" ? "封禁" : "解封"}
                        </Button>
                    </Popconfirm>
                </Space>
            ),
        },
    ];

    const fetchUsers = useCallback(
        (q: CrudQuery) => adminApi.users(q.page, q.limit, q.keyword),
        [reloadKey],
    );

    return (
        <>
            <PageHead
                title="用户中心"
                desc="用户、角色与额度由平台后端统一管理；封禁会即时吊销会话。"
                extra={
                    <Button type="primary" icon={<Plus size={14} />} onClick={() => setCreateOpen(true)}>
                        新建用户
                    </Button>
                }
            />
            <CrudPage<AdminUser>
                columns={columns}
                fetch={fetchUsers}
                rowKey={(u) => String(u.id)}
                searchPlaceholder="搜索用户名 / 邮箱 / ID"
            />

            <Modal
                title="新建用户"
                open={createOpen}
                onCancel={() => setCreateOpen(false)}
                onOk={() => createForm.submit()}
                okText="创建"
                cancelText="取消"
                confirmLoading={busy}
                destroyOnHidden
            >
                <FormRenderer<CreateValues> form={createForm} fields={CREATE_FIELDS} onFinish={(v) => void onCreate(v)} />
            </Modal>

            <Modal
                title={`调整积分 · ${pointsTarget?.username ?? ""}`}
                open={pointsTarget !== null}
                onCancel={() => setPointsTarget(null)}
                onOk={() => pointsForm.submit()}
                okText="保存"
                cancelText="取消"
                confirmLoading={busy}
                destroyOnHidden
            >
                <Typography.Text type="secondary">当前积分：</Typography.Text>
                <Typography.Text strong>{pointsTarget?.points ?? 0}</Typography.Text>
                <FormRenderer<AdjustValues>
                    form={pointsForm}
                    fields={ADJUST_FIELDS("变动积分（正数发放 / 负数扣减）", "虚拟点数，按流水记账；扣减不能超过当前积分。", "例如：11 月活动奖励")}
                    onFinish={(v) => void onPoints(v)}
                />
            </Modal>

            <Modal
                title={`调整额度 · ${quotaTarget?.username ?? ""}`}
                open={quotaTarget !== null}
                onCancel={() => setQuotaTarget(null)}
                onOk={() => quotaForm.submit()}
                okText="保存"
                cancelText="取消"
                confirmLoading={busy}
                destroyOnHidden
            >
                <Typography.Text type="secondary">当前余额：</Typography.Text>
                <Typography.Text strong>{quotaTarget ? money(quotaTarget.quotaCents) : "—"}</Typography.Text>
                <FormRenderer<AdjustValues>
                    form={quotaForm}
                    fields={ADJUST_FIELDS("变动金额（分，正数入账 / 负数扣减）", "按流水记账，不能直接覆盖余额；正数代表充值或赠送。", "例如：2026-11 充值")}
                    onFinish={(v) => void onQuota(v)}
                />
            </Modal>
        </>
    );
}
