import { useCallback, useState } from "react";
import {
    App as AntdApp,
    Button,
    Descriptions,
    Drawer,
    Form,
    Input,
    Modal,
    Space,
    Spin,
    Typography,
} from "antd";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { DictTag, FormRenderer, type FormField } from "@/components/admin";
import {
    getUsageReview,
    listUsageReviews,
    refundUsageReview,
    settleUsageReview,
    type UsageReviewDetail,
    type UsageReviewFilterStatus,
    type UsageReviewItem,
} from "@/services/api/usage-reviews";

import { PageHead, money, time, writeError } from "./shared";

/**
 * 用量审核：接口支持 page/limit/total，使用 CrudPage 真分页。
 * 结算 / 退款都要求填写原因，后端写审计并做并发保护。
 */
const STATUS_DICT: Record<string, { label: string; color?: string }> = {
    review: { label: "待处理", color: "gold" },
    settled: { label: "已结算", color: "green" },
    refunded: { label: "已退款", color: "red" },
};
const TASK_STATUS_DICT: Record<string, { label: string; color?: string }> = {
    succeeded: { label: "成功", color: "green" },
    failed: { label: "失败", color: "red" },
    canceled: { label: "已取消", color: "default" },
    running: { label: "执行中", color: "blue" },
    creating: { label: "创建中", color: "processing" },
};

const SETTLE_FIELDS: FormField[] = [
    {
        name: "costYuan",
        label: "实际应付金额（元）",
        type: "number",
        min: 0,
        precision: 2,
        placeholder: "例如 0.60",
        extra: "大于预扣时补扣；小于预扣时退回差额。",
        rules: [{ required: true, message: "请填写实际金额" }],
    },
    {
        name: "note",
        label: "处理原因",
        type: "textarea",
        rows: 3,
        maxLength: 200,
        showCount: true,
        placeholder: "例如：核实上游已成功出片，按定价 30 分结算",
        rules: [{ required: true, min: 2, message: "请填写处理原因（至少 2 个字）" }],
    },
];
const REFUND_FIELDS: FormField[] = [
    {
        name: "note",
        label: "处理原因",
        type: "textarea",
        rows: 3,
        maxLength: 200,
        showCount: true,
        placeholder: "例如：任务未成功，确认不产生费用",
        rules: [{ required: true, min: 2, message: "请填写处理原因（至少 2 个字）" }],
    },
];

function taskTag(taskId: string | null, taskStatus: string | null) {
    if (!taskId) return <Typography.Text type="secondary">无关联任务</Typography.Text>;
    return (
        <Space direction="vertical" size={2}>
            <Typography.Text code>{taskId}</Typography.Text>
            {taskStatus ? <DictTag value={taskStatus} dict={TASK_STATUS_DICT} unknownText={taskStatus} /> : null}
        </Space>
    );
}

export default function AdminUsageReviewsPage() {
    const { message } = AntdApp.useApp();
    const [status, setStatus] = useState<UsageReviewFilterStatus>("review");
    const [userId, setUserId] = useState("");
    const [draftUserId, setDraftUserId] = useState("");
    const [reloadKey, setReloadKey] = useState(0);
    const [detail, setDetail] = useState<UsageReviewDetail | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [settling, setSettling] = useState<UsageReviewItem | null>(null);
    const [refunding, setRefunding] = useState<UsageReviewItem | null>(null);
    const [busy, setBusy] = useState(false);
    const [settleForm] = Form.useForm<{ costYuan?: number; note: string }>();
    const [refundForm] = Form.useForm<{ note: string }>();

    const changed = () => setReloadKey((n) => n + 1);

    const openDetail = async (id: number) => {
        setDetailLoading(true);
        try {
            setDetail(await getUsageReview(id));
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setDetailLoading(false);
        }
    };

    const submitSettle = async () => {
        if (!settling) return;
        const values = await settleForm.validateFields();
        setBusy(true);
        try {
            const result = await settleUsageReview(settling.id, {
                costCents: Math.round(Number(values.costYuan ?? 0) * 100),
                note: values.note.trim(),
            });
            message.success(
                `已结算：应收 ${money(result.costCents)}，退回 ${money(result.refundedCents)}${
                    result.chargedExtraCents > 0 ? `，补扣 ${money(result.chargedExtraCents)}` : ""
                }`,
            );
            setSettling(null);
            settleForm.resetFields();
            changed();
            if (detail?.record.id === settling.id) setDetail(null);
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const submitRefund = async () => {
        if (!refunding) return;
        const values = await refundForm.validateFields();
        setBusy(true);
        try {
            const result = await refundUsageReview(refunding.id, { note: values.note.trim() });
            message.success(`已退款 ${money(result.refundedCents)}`);
            setRefunding(null);
            refundForm.resetFields();
            changed();
            if (detail?.record.id === refunding.id) setDetail(null);
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const columns: CrudColumn<UsageReviewItem>[] = [
        { key: "id", title: "ID", width: 76, render: (row) => row.id },
        {
            key: "user",
            title: "用户",
            width: 160,
            render: (row) => (
                <Space direction="vertical" size={0}>
                    <Typography.Text>{row.username ?? `#${row.userId}`}</Typography.Text>
                    <Typography.Text type="secondary">#{row.userId}</Typography.Text>
                </Space>
            ),
        },
        { key: "task", title: "关联任务", width: 220, render: (row) => taskTag(row.taskId, row.taskStatus) },
        { key: "model", title: "模型", width: 140, render: (row) => row.model },
        { key: "reserved", title: "预扣", width: 100, align: "right", render: (row) => money(row.reservedCents) },
        {
            key: "reason",
            title: "触发原因",
            render: (row) => (
                <Typography.Text type="secondary" ellipsis={{ tooltip: row.reviewReason ?? row.error ?? "" }}>
                    {row.reviewReason ?? row.error ?? "—"}
                </Typography.Text>
            ),
        },
        { key: "createdAt", title: "创建时间", width: 168, render: (row) => time(row.createdAt) },
        {
            key: "status",
            title: "状态",
            width: 96,
            render: (row) => <DictTag value={row.status} dict={STATUS_DICT} unknownText={row.status} />,
        },
        {
            key: "actions",
            title: "操作",
            width: 200,
            render: (row) => (
                <Space size={4}>
                    <Button size="small" type="link" onClick={() => void openDetail(row.id)}>
                        详情
                    </Button>
                    {row.status === "review" ? (
                        <>
                            <Button
                                size="small"
                                type="link"
                                onClick={() => {
                                    // 刻意不预填金额：人工结算必须自己核实
                                    settleForm.setFieldsValue({ costYuan: undefined, note: "" });
                                    setSettling(row);
                                }}
                            >
                                结算
                            </Button>
                            <Button
                                size="small"
                                type="link"
                                danger
                                onClick={() => {
                                    refundForm.setFieldsValue({ note: "" });
                                    setRefunding(row);
                                }}
                            >
                                退款
                            </Button>
                        </>
                    ) : null}
                </Space>
            ),
        },
    ];

    const fetchReviews = useCallback(
        async (q: CrudQuery) => {
            const result = await listUsageReviews({
                status,
                userId: userId ? Number(userId) : undefined,
                taskId: q.keyword.trim() || undefined,
                page: q.page,
                limit: q.limit,
            });
            return { items: result.items, total: result.total };
        },
        [status, userId, reloadKey],
    );

    return (
        <div>
            <PageHead
                title="用量审核"
                desc="回收器无法自动判定的预扣会进入这里：核对后选择「按实际金额结算」或「全额退款」，两种操作都会写审计。"
            />

            <CrudPage<UsageReviewItem>
                columns={columns}
                fetch={fetchReviews}
                rowKey={(row) => String(row.id)}
                searchPlaceholder="搜索任务 ID"
                toolbar={
                    <Space size={4}>
                        <Typography.Text type="secondary">状态</Typography.Text>
                        <select
                            value={status}
                            onChange={(e) => setStatus(e.target.value as UsageReviewFilterStatus)}
                            style={{ padding: "4px 8px", borderRadius: 6 }}
                        >
                            <option value="review">待处理</option>
                            <option value="settled">已结算</option>
                            <option value="refunded">已退款</option>
                            <option value="all">全部</option>
                        </select>
                        <Input
                            placeholder="用户 ID"
                            value={draftUserId}
                            onChange={(e) => setDraftUserId(e.target.value.replace(/[^0-9]/g, ""))}
                            onPressEnter={() => setUserId(draftUserId)}
                            style={{ width: 120 }}
                            allowClear
                        />
                        <Button onClick={() => setUserId(draftUserId)}>查询用户</Button>
                    </Space>
                }
            />

            <Drawer
                open={detail !== null}
                onClose={() => setDetail(null)}
                width={640}
                title={detail ? `预扣 #${detail.record.id}` : "预扣详情"}
            >
                {detailLoading ? (
                    <div style={{ padding: 48, textAlign: "center" }}>
                        <Spin />
                    </div>
                ) : detail ? (
                    <Space direction="vertical" size={20} style={{ width: "100%" }}>
                        <Descriptions column={2} size="small" bordered>
                            <Descriptions.Item label="用户">
                                {detail.record.username ?? `#${detail.record.userId}`}（#{detail.record.userId}）
                            </Descriptions.Item>
                            <Descriptions.Item label="状态">
                                <DictTag value={detail.record.status} dict={STATUS_DICT} unknownText={detail.record.status} />
                            </Descriptions.Item>
                            <Descriptions.Item label="模型">{detail.record.model}</Descriptions.Item>
                            <Descriptions.Item label="接口">{detail.record.endpoint}</Descriptions.Item>
                            <Descriptions.Item label="预扣金额">{money(detail.record.reservedCents)}</Descriptions.Item>
                            <Descriptions.Item label="实际费用">{money(detail.record.costCents)}</Descriptions.Item>
                            <Descriptions.Item label="触发原因" span={2}>
                                {detail.record.reviewReason ?? detail.record.error ?? "—"}
                            </Descriptions.Item>
                            <Descriptions.Item label="人工原因" span={2}>
                                {detail.record.reviewNote ?? "—"}
                            </Descriptions.Item>
                            <Descriptions.Item label="创建时间">{time(detail.record.createdAt)}</Descriptions.Item>
                            <Descriptions.Item label="处理时间">
                                {detail.record.reviewedAt ? time(detail.record.reviewedAt) : "—"}
                            </Descriptions.Item>
                            <Descriptions.Item label="关联任务" span={2}>
                                {taskTag(detail.record.taskId, detail.record.taskStatus)}
                                {detail.task?.errorCode ? (
                                    <Typography.Text type="secondary">（{detail.task.errorCode}）</Typography.Text>
                                ) : null}
                            </Descriptions.Item>
                        </Descriptions>

                        <div>
                            <Typography.Title level={5}>审计记录</Typography.Title>
                            {(detail.audits ?? []).length === 0 ? (
                                <Typography.Text type="secondary">暂无审计记录</Typography.Text>
                            ) : (
                                <Space direction="vertical" size={8} style={{ width: "100%" }}>
                                    {detail.audits.map((item) => (
                                        <div key={item.id}>
                                            <Typography.Text code>{item.action}</Typography.Text>
                                            <Typography.Text type="secondary">
                                                {" "}
                                                {item.username ?? "system"} · {time(item.createdAt)}
                                            </Typography.Text>
                                            <Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 12 }}>
                                                {item.detail ?? ""}
                                            </Typography.Paragraph>
                                        </div>
                                    ))}
                                </Space>
                            )}
                        </div>
                    </Space>
                ) : null}
            </Drawer>

            <Modal
                open={settling !== null}
                title={settling ? `人工结算 #${settling.id}` : "人工结算"}
                onCancel={() => setSettling(null)}
                onOk={() => void submitSettle()}
                confirmLoading={busy}
                okText="确认结算"
                destroyOnClose
            >
                {settling ? (
                    <Space direction="vertical" size={12} style={{ width: "100%" }}>
                        <Typography.Text>
                            预扣金额 {money(settling.reservedCents)}。请按实际应付金额填写，默认值仅作参考，不自动等于预扣。
                        </Typography.Text>
                        <FormRenderer form={settleForm} fields={SETTLE_FIELDS} />
                    </Space>
                ) : null}
            </Modal>

            <Modal
                open={refunding !== null}
                title={refunding ? `人工退款 #${refunding.id}` : "人工退款"}
                onCancel={() => setRefunding(null)}
                onOk={() => void submitRefund()}
                confirmLoading={busy}
                okText="确认退款"
                okButtonProps={{ danger: true }}
                destroyOnClose
            >
                {refunding ? (
                    <Space direction="vertical" size={12} style={{ width: "100%" }}>
                        <Typography.Text>将全额退回预扣 {money(refunding.reservedCents)}，并把记录标记为已退款。</Typography.Text>
                        <FormRenderer form={refundForm} fields={REFUND_FIELDS} />
                    </Space>
                ) : null}
            </Modal>
        </div>
    );
}
