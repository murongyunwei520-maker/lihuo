import { useCallback, useState } from "react";
import { App, Button, Descriptions, Drawer, Form, Input, Select, Space, Tag } from "antd";
import { Link } from "react-router-dom";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { adminApi, commerceApi, type CommerceOrder } from "@/services/api/lihuo-server";

import { PageHead, money, time, writeError } from "../shared";

const STATUS: Record<string, string> = { pending: "待支付", paid: "已支付", cancelled: "已取消", failed: "已关闭", refund_pending: "退款待确认", refunded: "已退款" };
const SOURCE: Record<string, string> = { live: "支付宝正式", sandbox: "支付宝沙箱", alipay: "支付宝待核实", mock: "本地模拟", manual: "人工核验", unclassified: "渠道未确认" };
const kindLabel = (kind: string) => kind === "points" ? "积分充值" : "会员购买";
const sourceLabel = (row: CommerceOrder) => SOURCE[row.environment ?? row.provider ?? "unclassified"] ?? "—";

export default function CommercialOrdersPage({ kind }: { kind: CommerceOrder["kind"] | "refunds" }) {
    const isRefunds = kind === "refunds";
    const title = isRefunds ? "退款管理" : `${kindLabel(kind)}订单`;
    const { message, modal } = App.useApp();
    const [status, setStatus] = useState("");
    const [environment, setEnvironment] = useState("");
    const [revision, setRevision] = useState(0);
    const [detail, setDetail] = useState<CommerceOrder | null>(null);
    const [refund, setRefund] = useState(false);
    const [busy, setBusy] = useState(false);
    const [form] = Form.useForm<{ reason: string }>();
    const fetch = useCallback((q: CrudQuery) => commerceApi.orders({ page: String(q.page), limit: String(q.limit), q: q.keyword, status, environment,
        ...(kind === "refunds" ? { refunds: "true" } : { kind }) }), [status, environment, kind, revision]);

    const open = async (id: string) => {
        try { setDetail(await commerceApi.detail(id)); setRefund(false); form.resetFields(); }
        catch (error) { message.error(writeError(error)); }
    };
    const run = async (action: () => Promise<CommerceOrder>) => {
        setBusy(true);
        try { setDetail(await action()); setRevision((value) => value + 1); }
        catch (error) {
            message.error(writeError(error));
            if (detail) await open(detail.id);
            setRevision((value) => value + 1);
        } finally { setBusy(false); }
    };

    const columns: CrudColumn<CommerceOrder>[] = [
        { key: "createdAt", title: "下单时间", width: 172, render: (row) => time(row.createdAt) },
        { key: "id", title: "订单号", width: 188, render: (row) => <Button type="link" size="small" onClick={() => void open(row.id)}>{row.id}</Button> },
        { key: "name", title: "套餐", width: 136 },
        { key: "username", title: "用户", width: 115, render: (row) => row.username ?? `#${row.userId}` },
        { key: "provider", title: "渠道", width: 118, render: sourceLabel },
        { key: "priceCents", title: "金额", width: 94, align: "right", render: (row) => money(row.priceCents) },
        { key: "status", title: "状态", width: 118, render: (row) => <Tag color={row.status === "paid" ? "green" : row.status === "refund_pending" ? "orange" : "default"}>{STATUS[row.status] ?? row.status}</Tag> },
    ];

    return <>
        <PageHead title={title} desc={isRefunds ? "整单退款沿用订单原价。支付宝结果待确认时，可查询或按原退款单重试。" : "查看订单快照、支付渠道和到账状态。"} />
        <CrudPage columns={columns} fetch={fetch} rowKey={(row) => row.id} searchPlaceholder="搜索订单号 / 用户 / 套餐"
            toolbar={<Space wrap>
                <Select aria-label="订单状态" value={status} onChange={setStatus} options={[{ value: "", label: "全部状态" }, ...Object.entries(STATUS).filter(([key]) => !isRefunds || ["paid", "refund_pending", "refunded"].includes(key)).map(([value, label]) => ({ value, label }))]} />
                <Select aria-label="支付渠道" value={environment} onChange={setEnvironment} options={[{ value: "", label: "全部渠道" }, ...Object.entries(SOURCE).map(([value, label]) => ({ value, label }))]} />
            </Space>} />
        <Drawer title="订单详情" open={Boolean(detail)} onClose={() => setDetail(null)} width="min(560px, 100vw)" closable={!busy} maskClosable={!busy} keyboard={!busy}>
            {detail && <>
                <Descriptions size="small" column={1} bordered items={[
                    { key: "id", label: "订单号", children: detail.id }, { key: "kind", label: "订单类型", children: kindLabel(detail.kind) },
                    { key: "name", label: "套餐", children: detail.name }, { key: "buyer", label: "用户", children: detail.username ?? `#${detail.userId}` },
                    { key: "status", label: "状态", children: STATUS[detail.status] ?? detail.status },
                    { key: "channel", label: "支付渠道", children: sourceLabel(detail) }, { key: "price", label: "成交金额", children: money(detail.priceCents) },
                    { key: "pts", label: "积分", children: detail.points }, { key: "credit", label: "生成额度", children: money(detail.creditCents) },
                    ...(detail.kind === "membership" ? [{ key: "days", label: "有效天数", children: detail.days },
                        { key: "rights", label: "会员权益", children: Object.entries(detail.entitlements).map(([key, value]) => `${key} × ${value === -1 ? "不限" : value}`).join("、") || "—" }] : []),
                    { key: "paid", label: "支付时间", children: time(detail.paidAt) }, { key: "refund", label: "退款完成时间", children: time(detail.refundedAt) },
                ]} />
                <Space wrap className="my-4">
                    <Button disabled={busy} onClick={() => void run(async () => {
                        const result = await commerceApi.check(detail.id);
                        message.info(result.source === "local" ? "已刷新平台订单" : result.found ? `渠道状态：${STATUS[result.status] ?? result.status}` : "支付宝未查询到交易");
                        return result.order;
                    })}>查询支付状态</Button>
                    {detail.status === "pending" && detail.kind === "points" && !detail.provider && <Button disabled={busy} onClick={() => modal.confirm({
                        title: "确认已收到线下款项？", content: "确认后按原订单发放积分和生成额度。", okText: "确认到账",
                        onOk: () => run(async () => { await adminApi.confirmPointOrder(detail.id, "管理员核验线下收款"); return commerceApi.detail(detail.id); }),
                    })}>人工确认到账</Button>}
                    {isRefunds && detail.status === "paid" && <Button danger disabled={busy} onClick={() => setRefund(true)}>发起整单退款</Button>}
                    {isRefunds && detail.status === "refund_pending" && <>
                        <Button disabled={busy} onClick={() => void run(() => commerceApi.refund(detail.id, "", true))}>查询退款结果</Button>
                        <Button disabled={busy} onClick={() => modal.confirm({ title: "重试原退款单？", content: "继续使用原退款单号和金额。", okText: "重试退款",
                            onOk: () => run(() => commerceApi.refund(detail.id, "")) })}>重试原退款单</Button>
                    </>}
                    {!isRefunds && ["paid", "refund_pending"].includes(detail.status) && <Link to="/admin/refunds" onClick={() => setDetail(null)}>打开退款管理</Link>}
                </Space>
                {refund && detail.status === "paid" && <Form form={form} layout="vertical" onFinish={({ reason }) => void run(() => commerceApi.refund(detail.id, reason))}>
                    <Form.Item label="退款原因" name="reason" rules={[{ required: true, whitespace: true }]}>
                        <Input.TextArea rows={3} maxLength={200} disabled={busy} />
                    </Form.Item>
                    <p className="mb-3">按订单金额 {money(detail.priceCents)} 整单退款。提交时回收该订单对应的积分、可回收额度和当前会员权益。</p>
                    <Button danger type="primary" htmlType="submit" loading={busy}>确认整单退款</Button>
                </Form>}
            </>}
        </Drawer>
    </>;
}
