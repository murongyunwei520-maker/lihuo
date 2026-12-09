import { useState } from "react";
import { App, Button, Form, Input, InputNumber, Modal, Select, Space, Switch, Table, Tag } from "antd";
import { Plus } from "lucide-react";

import { Link } from "react-router-dom";
import { adminMembershipApi, type MembershipPlan } from "@/services/api/lihuo-server";

import { LoadState, PageHead, money, useLoad, writeError } from "./shared";

type Plan = MembershipPlan;
const EMPTY_PLAN = { id: "", name: "", priceCents: 990, days: 30, creditCents: 0, points: 0, tier: "member", enabled: true, entitlementsText: "" };

/** 后台套餐 / 订单 / 退款：数据全部来自 /api/admin/membership/*，无模拟数据 */
export default function AdminMembershipPage() {
    const { message, modal } = App.useApp();
    const [editing, setEditing] = useState<Partial<Plan> | null>(null);
    const [saving, setSaving] = useState(false);
    const plans = useLoad(() => adminMembershipApi.plans());
    const [form] = Form.useForm();

    const save = async () => {
        const values = await form.validateFields();
        setSaving(true);
        try {
            const entitlements: Record<string, number> = {};
            for (const line of String(values.entitlementsText ?? "").split("\n")) {
                const [key, value] = line.split(/[=:]/).map((s) => s.trim());
                if (!line.trim()) continue;
                if (!key || !value || !Number.isInteger(Number(value))) throw new Error(`权益格式无效：${line}`);
                entitlements[key] = Number(value);
            }
            await adminMembershipApi.upsertPlan({ ...EMPTY_PLAN, ...editing, ...values, priceCents: Number(values.priceCents), days: Number(values.days), creditCents: Number(values.creditCents ?? 0), entitlements });
            message.success("套餐已保存");
            setEditing(null);
            plans.reload();
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setSaving(false);
        }
    };

    return (
        <>
            <PageHead
                title="会员管理"
                desc="配置会员价格、有效期、积分和权益。"
                extra={
                    <Space wrap><Link to="/admin/membership-orders">会员购买订单</Link>
                        <Button onClick={() => modal.confirm({ title: "执行到期回收？", content: "标记已过期会员并停止对应权益。", okText: "回收过期会员",
                            onOk: async () => { try { const result = await adminMembershipApi.reclaim(); message.success(`已回收 ${result.memberships} 个会员`); } catch (error) { message.error(writeError(error)); } } })}>到期回收</Button>
                        <Button type="primary" icon={<Plus size={14} />} onClick={() => { form.setFieldsValue(EMPTY_PLAN); setEditing({}); }}>
                        新建套餐
                    </Button></Space>
                }
            />
                            <LoadState loading={plans.loading} error={plans.error} onRetry={plans.reload}>
                                <Table<Plan>
                                    rowKey="id"
                                    size="small"
                                    pagination={false}
                                    dataSource={plans.data?.items ?? []}
                                    columns={[
                                        { title: "ID", dataIndex: "id", width: 160 },
                                        { title: "名称", dataIndex: "name" },
                                        { title: "价格", dataIndex: "priceCents", width: 100, align: "right", render: (v: number) => money(v) },
                                        { title: "天数", dataIndex: "days", width: 80 },
                                        { title: "赠送额度", dataIndex: "creditCents", width: 110, align: "right", render: (v: number) => money(v) },
                                        { title: "赠送积分", dataIndex: "points", width: 100, align: "right" },
                                        { title: "档位", dataIndex: "tier", width: 90, render: (v: string) => <Tag>{v}</Tag> },
                                        { title: "权益", key: "ent", render: (_, r) => Object.entries(r.entitlements ?? {}).map(([k, v]) => `${k}=${v}`).join("，") || "—" },
                                        { title: "状态", dataIndex: "enabled", width: 80, render: (v: boolean) => (v ? <Tag color="green">启用</Tag> : <Tag>停用</Tag>) },
                                        {
                                            title: "操作",
                                            key: "actions",
                                            width: 140,
                                            render: (_, r) => (
                                                <Space size={4}>
                                                    <Button size="small" type="link" onClick={() => { form.setFieldsValue({ ...r, entitlementsText: Object.entries(r.entitlements ?? {}).map(([k, v]) => `${k}=${v}`).join("\n") }); setEditing(r); }}>
                                                        编辑
                                                    </Button>
                                                    <Button size="small" type="link" danger onClick={() => modal.confirm({ title: "停用该套餐？", content: "停用后用户不能再购买，已购会员不受影响。", onOk: async () => { try { await adminMembershipApi.upsertPlan({ ...r, enabled: false }); message.success("已停用"); plans.reload(); } catch (e) { message.error(writeError(e)); } } })}>
                                                        停用
                                                    </Button>
                                                </Space>
                                            ),
                                        },
                                    ]}
                                />
                            </LoadState>
            <Modal title={editing?.id ? "编辑套餐" : "新建套餐"} open={editing !== null} onCancel={() => setEditing(null)} onOk={save} confirmLoading={saving} destroyOnClose>
                <Form form={form} layout="vertical" style={{ marginTop: 16 }}>
                    <Form.Item name="id" label="套餐 ID" rules={[{ required: true, pattern: /^[a-z0-9-]{2,64}$/, message: "小写字母、数字、连字符" }]}><Input disabled={!!editing?.id} /></Form.Item>
                    <Form.Item name="name" label="名称" rules={[{ required: true }]}><Input /></Form.Item>
                    <Space style={{ display: "flex" }} align="start">
                        <Form.Item name="priceCents" label="价格（分）" rules={[{ required: true }]}><InputNumber min={0} style={{ width: 160 }} /></Form.Item>
                        <Form.Item name="days" label="有效天数" rules={[{ required: true }]}><InputNumber min={1} max={3650} style={{ width: 140 }} /></Form.Item>
                        <Form.Item name="creditCents" label="赠送额度（分）"><InputNumber min={0} style={{ width: 160 }} /></Form.Item>
                    </Space>
                    <Form.Item name="points" label="赠送积分"><InputNumber min={0} precision={0} /></Form.Item>
                    <Form.Item name="enabled" label="上架" valuePropName="checked"><Switch /></Form.Item>
                    <Form.Item name="tier" label="档位"><Select options={[{ value: "member", label: "member" }, { value: "pro", label: "pro" }]} style={{ width: 200 }} /></Form.Item>
                    <Form.Item name="entitlementsText" label="权益（每行 key=数量，-1 表示不限）"><Input.TextArea rows={3} placeholder="image_gen=30&#10;video_gen=10" /></Form.Item>
                </Form>
            </Modal>
        </>
    );
}
