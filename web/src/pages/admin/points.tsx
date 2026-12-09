import { useCallback, useState } from "react";
import { App as AntdApp, Button, Card, Form, Modal, Popconfirm, Space, Typography } from "antd";
import { Link } from "react-router-dom";
import { Plus } from "lucide-react";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { DictTag, FormRenderer, StatCard, type FormField } from "@/components/admin";
import { adminApi, type PointPackage } from "@/services/api/lihuo-server";

import { PageHead, money, writeError } from "./shared";

/**
 * 积分管理
 * ------------------------------------------------------------
 * 套餐接口全量返回，由列表分页展示。订单在商业化管理中查询。
 */
const ENABLED_DICT = {
    true: { label: "上架中", color: "green" },
    false: { label: "已下架", color: "default" },
};

interface PackageValues {
    name: string;
    subtitle?: string;
    price: number;
    points: number;
    bonusPoints: number;
    credit: number;
    badge?: string;
    highlights?: string;
    recommended: boolean;
    enabled: boolean;
    sortOrder: number;
}

const PACKAGE_FIELDS: FormField[] = [
    { name: "name", label: "套餐名", type: "text", span: 12, maxLength: 32, placeholder: "例如：创作包", rules: [{ required: true, message: "请输入套餐名" }] },
    { name: "subtitle", label: "副标题", type: "text", span: 12, maxLength: 60, placeholder: "例如：日常创作够用" },
    { name: "price", label: "价格（元）", type: "number", span: 12, min: 0.01, precision: 2, rules: [{ required: true, message: "请输入价格" }] },
    { name: "sortOrder", label: "排序（越小越靠前）", type: "number", span: 12, min: 0, precision: 0 },
    { name: "points", label: "基础积分", type: "number", span: 12, min: 0, precision: 0, rules: [{ required: true, message: "请输入基础积分" }] },
    { name: "bonusPoints", label: "赠送积分", type: "number", span: 12, min: 0, precision: 0 },
    { name: "credit", label: "赠送生成额度（元）", type: "number", span: 12, min: 0, precision: 2 },
    { name: "badge", label: "角标", type: "text", span: 12, maxLength: 12, placeholder: "例如：推荐 / 最划算，留空则不显示" },
    { name: "recommended", label: "标记推荐", type: "switch", span: 12 },
    { name: "enabled", label: "上架", type: "switch", span: 12 },
    {
        name: "highlights",
        label: "权益说明（每行一条）",
        type: "textarea",
        span: 24,
        rows: 3,
        maxLength: 200,
        placeholder: "积分永久有效\n优先体验新模型",
    },
];

export default function AdminPointsPage() {
    const { message } = AntdApp.useApp();
    const [packagesKey, setPackagesKey] = useState(0);
    const [stats, setStats] = useState({ enabledPackages: 0, totalPackages: 0 });
    const [editing, setEditing] = useState<PointPackage | null>(null);
    const [createOpen, setCreateOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [form] = Form.useForm<PackageValues>();

    const modalOpen = createOpen || editing !== null;

    const openCreate = () => {
        setEditing(null);
        form.resetFields();
        form.setFieldsValue({
            name: "",
            subtitle: "",
            price: 99,
            points: 1000,
            bonusPoints: 100,
            credit: 0,
            badge: "",
            highlights: "",
            recommended: false,
            enabled: true,
            sortOrder: stats.totalPackages + 1,
        });
        setCreateOpen(true);
    };

    const openEdit = (pack: PointPackage) => {
        setCreateOpen(false);
        form.setFieldsValue({
            name: pack.name,
            subtitle: pack.subtitle,
            price: pack.priceCents / 100,
            points: pack.points,
            bonusPoints: pack.bonusPoints,
            credit: pack.creditCents / 100,
            badge: pack.badge ?? "",
            highlights: pack.highlights.join("\n"),
            recommended: pack.recommended,
            enabled: pack.enabled,
            sortOrder: pack.sortOrder,
        });
        setEditing(pack);
    };

    const toPayload = (v: PackageValues) => ({
        name: v.name.trim(),
        subtitle: v.subtitle?.trim() ?? "",
        priceCents: Math.round(Number(v.price) * 100),
        points: Number(v.points),
        bonusPoints: Number(v.bonusPoints ?? 0),
        creditCents: Math.round(Number(v.credit ?? 0) * 100),
        badge: v.badge?.trim() ?? "",
        highlights: (v.highlights ?? "")
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean),
        recommended: Boolean(v.recommended),
        enabled: Boolean(v.enabled),
        sortOrder: Number(v.sortOrder ?? 0),
    });

    const onCreate = async (v: PackageValues) => {
        setBusy(true);
        try {
            await adminApi.createPointPackage(toPayload(v));
            message.success("套餐已创建");
            setCreateOpen(false);
            setPackagesKey((n) => n + 1);
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const onUpdate = async (v: PackageValues) => {
        if (!editing) return;
        setBusy(true);
        try {
            await adminApi.updatePointPackage(editing.id, toPayload(v));
            message.success("套餐已更新");
            setEditing(null);
            setPackagesKey((n) => n + 1);
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const toggleEnabled = async (pack: PointPackage) => {
        setBusy(true);
        try {
            await adminApi.updatePointPackage(pack.id, { enabled: !pack.enabled });
            message.success(pack.enabled ? "已下架" : "已上架");
            setPackagesKey((n) => n + 1);
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const removePackage = async (pack: PointPackage) => {
        setBusy(true);
        try {
            const result = await adminApi.deletePointPackage(pack.id);
            message.success(result.disabled ? result.reason || "已下架" : "套餐已删除");
            setPackagesKey((n) => n + 1);
        } catch (e) {
            message.error(writeError(e));
        } finally {
            setBusy(false);
        }
    };

    const packageColumns: CrudColumn<PointPackage>[] = [
        {
            key: "name",
            title: "套餐",
            render: (pack) => (
                <div>
                    <div style={{ fontWeight: 500 }}>
                        {pack.name}
                        {pack.recommended ? (
                            <DictTag value={true} dict={{ true: { label: "推荐", color: "purple" } }} unknownText="" />
                        ) : null}
                    </div>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {pack.subtitle || "—"}
                    </Typography.Text>
                </div>
            ),
        },
        { key: "price", title: "价格", width: 100, align: "right", render: (pack) => money(pack.priceCents) },
        {
            key: "points",
            title: "积分构成",
            width: 200,
            render: (pack) => (
                <span>
                    {pack.points.toLocaleString()}
                    {pack.bonusPoints > 0 ? <Typography.Text type="secondary">（赠 {pack.bonusPoints.toLocaleString()}）</Typography.Text> : null}
                    <Typography.Text strong> = {pack.totalPoints.toLocaleString()}</Typography.Text>
                </span>
            ),
        },
        { key: "badge", title: "角标", width: 90, render: (pack) => pack.badge || "—" },
        { key: "sortOrder", title: "排序", width: 70, align: "right", render: (pack) => pack.sortOrder },
        { key: "enabled", title: "状态", width: 90, render: (pack) => <DictTag value={pack.enabled} dict={ENABLED_DICT} /> },
        {
            key: "actions",
            title: "操作",
            width: 200,
            render: (pack) => (
                <Space size={4}>
                    <Button type="link" size="small" onClick={() => openEdit(pack)}>
                        编辑
                    </Button>
                    <Button type="link" size="small" onClick={() => void toggleEnabled(pack)}>
                        {pack.enabled ? "下架" : "上架"}
                    </Button>
                    <Popconfirm title="删除该套餐？" description="有订单的套餐只会下架，不会删除历史记录。" onConfirm={() => void removePackage(pack)}>
                        <Button type="link" size="small" danger>
                            删除
                        </Button>
                    </Popconfirm>
                </Space>
            ),
        },
    ];

    const fetchPackages = useCallback(
        async (q: CrudQuery) => {
            const data = await adminApi.pointPackages();
            setStats((prev) => ({
                ...prev,
                enabledPackages: data.items.filter((pack) => pack.enabled).length,
                totalPackages: data.items.length,
            }));
            const keyword = q.keyword.trim().toLowerCase();
            const filtered = keyword
                ? data.items.filter((pack) => [pack.name, pack.badge ?? "", pack.subtitle].some((v) => v.toLowerCase().includes(keyword)))
                : data.items;
            return { items: filtered.slice((q.page - 1) * q.limit, q.page * q.limit), total: filtered.length };
        },
        [packagesKey],
    );

    return (
        <>
            <PageHead
                title="积分管理"
                desc="维护充值套餐。积分和生成额度分别配置。"
                extra={
                    <Space wrap>
                        <Link to="/admin/point-orders">积分充值订单</Link>
                        <Button type="primary" icon={<Plus size={14} />} onClick={openCreate}>新建套餐</Button>
                    </Space>
                }
            />

            <div className="mb-4 grid gap-3 sm:grid-cols-3">
                <StatCard label="在售套餐" value={stats.enabledPackages} />
            </div>

            <Card size="small" title="充值套餐" style={{ marginBottom: 16 }}>
                <CrudPage<PointPackage>
                    columns={packageColumns}
                    fetch={fetchPackages}
                    rowKey={(pack) => pack.id}
                    searchPlaceholder="搜索套餐名 / 角标 / 副标题"
                />
            </Card>

            <Modal
                title={editing ? `编辑套餐 · ${editing.name}` : "新建套餐"}
                open={modalOpen}
                onCancel={() => {
                    setCreateOpen(false);
                    setEditing(null);
                }}
                onOk={() => form.submit()}
                okText={editing ? "保存" : "创建"}
                cancelText="取消"
                confirmLoading={busy}
                width={680}
                destroyOnHidden
            >
                <FormRenderer<PackageValues>
                    form={form}
                    fields={PACKAGE_FIELDS}
                    columns={2}
                    requiredMark={false}
                    onFinish={(v) => void (editing ? onUpdate(v) : onCreate(v))}
                />
            </Modal>
        </>
    );
}
