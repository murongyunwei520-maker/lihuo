import { useState } from "react";
import { Alert, App, Button, Card, Checkbox, Form, Input, InputNumber, Modal, Popconfirm, Space, Table, Tag, Typography } from "antd";
import { Plus } from "lucide-react";

import { SKILL_PERMISSIONS, agentSkillApi, type Skill, type SkillPermission, type SkillStatus, type SkillVersion } from "@/services/api/lihuo-server";

import { LOCAL_PERMISSION_TIP, permissionLabel } from "../types";
import { cardStyle, errMsg, time } from "../shared";
import { useSkillBoard } from "../queries";
import { StatusTag } from "./status-tags";

interface SkillFormValues {
    name: string;
    description?: string;
    permissions: SkillPermission[];
    budgetCents: number;
}

export function SkillPanel() {
    const { message } = App.useApp();
    const board = useSkillBoard();
    const [form] = Form.useForm<SkillFormValues>();
    const [creating, setCreating] = useState(false);
    const [saving, setSaving] = useState(false);
    const [versionTarget, setVersionTarget] = useState<Skill | null>(null);
    const [versions, setVersions] = useState<SkillVersion[] | null>(null);
    const [manifest, setManifest] = useState("{}");
    const [publish, setPublish] = useState(true);
    const [adding, setAdding] = useState(false);

    const openCreate = () => {
        form.setFieldsValue({ name: "", description: "", permissions: [], budgetCents: 0 });
        setCreating(true);
    };

    const create = async () => {
        const values = await form.validateFields();
        setSaving(true);
        try {
            await agentSkillApi.createSkill({ ...values, permissions: values.permissions ?? [] });
            message.success("技能已创建");
            setCreating(false);
            await board.refetch();
        } catch (e) {
            message.error(errMsg(e));
        } finally {
            setSaving(false);
        }
    };

    const disable = async (skill: Skill) => {
        try {
            await agentSkillApi.disableSkill(skill.id);
            message.success(`已停用「${skill.name}」`);
            await board.refetch();
        } catch (e) {
            message.error(errMsg(e));
        }
    };

    const openVersions = async (skill: Skill) => {
        setVersions(null);
        setManifest("{}");
        setPublish(true);
        setVersionTarget(skill);
        try {
            setVersions((await agentSkillApi.versions(skill.id)).items);
        } catch (e) {
            message.error(errMsg(e));
            setVersionTarget(null);
        }
    };

    /** 新增版本并发布：manifest 是 Skill 的执行说明，必须是 JSON 对象 */
    const addVersion = async () => {
        if (!versionTarget) return;
        let parsed: unknown;
        try {
            parsed = JSON.parse(manifest);
        } catch {
            message.error("manifest 不是合法 JSON");
            return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            message.error("manifest 必须是 JSON 对象");
            return;
        }
        setAdding(true);
        try {
            await agentSkillApi.addVersion(versionTarget.id, parsed as Record<string, unknown>, publish);
            message.success(publish ? "新版本已发布" : "新版本已创建（未发布）");
            setManifest("{}");
            setVersions((await agentSkillApi.versions(versionTarget.id)).items);
            await board.refetch();
        } catch (e) {
            message.error(errMsg(e));
        } finally {
            setAdding(false);
        }
    };

    const owned = new Set(board.data?.filter((item) => item.owned).map((item) => item.skill.id));
    const versionCount = new Map(board.data?.map((item) => [item.skill.id, item.versionCount] as const));

    return (
        <>
            <Card
                size="small"
                style={cardStyle}
                title="技能"
                extra={
                    <Button type="primary" icon={<Plus size={14} />} onClick={openCreate}>
                        新建技能
                    </Button>
                }
            >
                {board.error ? (
                    <Alert
                        type="error"
                        showIcon
                        style={{ marginBottom: 12 }}
                        message={errMsg(board.error)}
                        action={
                            <Button size="small" onClick={() => void board.refetch()}>
                                重试
                            </Button>
                        }
                    />
                ) : null}
                <Table<Skill>
                    rowKey="id"
                    size="small"
                    loading={board.isLoading}
                    pagination={false}
                    dataSource={board.data?.map((item) => item.skill)}
                    columns={[
                        {
                            title: "名称",
                            dataIndex: "name",
                            render: (value: string, row) => (
                                <div>
                                    <div className="font-medium">{value}</div>
                                    <div className="text-xs text-stone-500">{row.description || "—"}</div>
                                </div>
                            ),
                        },
                        { title: "状态", dataIndex: "status", width: 90, render: (value: SkillStatus) => <StatusTag status={value} /> },
                        {
                            title: "权限",
                            dataIndex: "permissions",
                            render: (value: SkillPermission[]) =>
                                value.length ? value.map((permission) => <Tag key={permission}>{permissionLabel(permission)}</Tag>) : "—",
                        },
                        {
                            title: "版本数",
                            key: "versions",
                            width: 80,
                            align: "right",
                            render: (_, row) => versionCount.get(row.id) ?? "—",
                        },
                        {
                            title: "操作",
                            key: "actions",
                            width: 170,
                            render: (_, row) =>
                                owned.has(row.id) ? (
                                    <Space size={4}>
                                        <Button size="small" type="link" onClick={() => void openVersions(row)}>
                                            查看版本
                                        </Button>
                                        {row.status !== "disabled" ? (
                                            <Popconfirm title="停用该技能？" description="停用后不再对其他用户可见，可重新发布版本恢复。" onConfirm={() => void disable(row)}>
                                                <Button size="small" type="link" danger>
                                                    停用
                                                </Button>
                                            </Popconfirm>
                                        ) : null}
                                    </Space>
                                ) : (
                                    <span className="text-xs text-stone-500">他人发布</span>
                                ),
                        },
                    ]}
                />
            </Card>

            <Modal
                title="新建技能"
                open={creating}
                onOk={() => void create()}
                okText="创建"
                cancelText="取消"
                confirmLoading={saving}
                onCancel={() => setCreating(false)}
                destroyOnHidden
            >
                <Form form={form} layout="vertical" style={{ marginTop: 16 }}>
                    <Form.Item name="name" label="名称" rules={[{ required: true, message: "请输入技能名称" }, { max: 80 }]}>
                        <Input />
                    </Form.Item>
                    <Form.Item name="description" label="描述" rules={[{ max: 2000 }]}>
                        <Input.TextArea rows={2} />
                    </Form.Item>
                    <Form.Item name="permissions" label="权限">
                        <Checkbox.Group
                            className="grid grid-cols-2 gap-y-1"
                            options={SKILL_PERMISSIONS.map((permission) => ({
                                value: permission,
                                label: `${permissionLabel(permission)}（${permission}）`,
                            }))}
                        />
                    </Form.Item>
                    <Form.Item name="budgetCents" label="预算（分）" extra="单次运行的预算上限，单位为整数分；0 表示不设上限。">
                        <InputNumber min={0} precision={0} style={{ width: 160 }} />
                    </Form.Item>
                    <Alert type="warning" showIcon message={LOCAL_PERMISSION_TIP} />
                </Form>
            </Modal>

            <Modal title={`${versionTarget?.name ?? ""} · 版本`} open={versionTarget !== null} footer={null} width={760} onCancel={() => setVersionTarget(null)}>
                <Table<SkillVersion>
                    rowKey="id"
                    size="small"
                    pagination={false}
                    loading={versions === null}
                    dataSource={versions ?? []}
                    columns={[
                        { title: "版本号", dataIndex: "version", width: 80, render: (value: number) => `v${value}` },
                        {
                            title: "checksum",
                            dataIndex: "checksum",
                            render: (value: string) => (
                                <Typography.Text code copyable className="block break-all text-xs">
                                    {value}
                                </Typography.Text>
                            ),
                        },
                        { title: "发布时间", dataIndex: "publishedAt", width: 190, render: (value: number | null) => (value ? time(value) : "未发布") },
                    ]}
                />
                <div className="mt-5">
                    <div className="mb-2 text-sm font-medium">新增版本并发布</div>
                    <Input.TextArea
                        rows={7}
                        value={manifest}
                        onChange={(event) => setManifest(event.target.value)}
                        placeholder='技能的执行说明，JSON 对象，例如：{"name":"...","steps":[]}'
                        className="font-mono text-xs"
                    />
                    <div className="mt-2 flex items-center justify-between">
                        <Checkbox checked={publish} onChange={(event) => setPublish(event.target.checked)}>
                            创建后立即发布
                        </Checkbox>
                        <Button type="primary" loading={adding} onClick={() => void addVersion()}>
                            新增版本
                        </Button>
                    </div>
                </div>
            </Modal>
        </>
    );
}
