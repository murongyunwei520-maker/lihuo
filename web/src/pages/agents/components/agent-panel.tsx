import { useState } from "react";
import { Alert, App, Button, Card, Form, Input, InputNumber, Modal, Select, Space, Table, Tag } from "antd";
import { Play, Plus } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { agentSkillApi, type AgentProfile, type AgentStatus } from "@/services/api/lihuo-server";

import { AGENT_STATUS_LABEL } from "../types";
import { cardStyle, errMsg } from "../shared";
import { addRunToHistory } from "../run-history";
import { useAgents, useSkillBoard } from "../queries";
import { StatusTag } from "./status-tags";

interface AgentFormValues {
    name: string;
    description?: string;
    skillIds: string[];
    status?: AgentStatus;
}

const STATUS_OPTIONS = (Object.keys(AGENT_STATUS_LABEL) as AgentStatus[]).map((status) => ({ value: status, label: AGENT_STATUS_LABEL[status] }));

export function AgentPanel() {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const agents = useAgents();
    const board = useSkillBoard();
    const [form] = Form.useForm<AgentFormValues>();
    const [editing, setEditing] = useState<Partial<AgentProfile> | null>(null);
    const [saving, setSaving] = useState(false);
    const [runTarget, setRunTarget] = useState<AgentProfile | null>(null);
    const [budget, setBudget] = useState(0);
    const [starting, setStarting] = useState(false);

    const ownedSkills = board.data?.filter((item) => item.owned).map((item) => item.skill) ?? [];
    const skillName = (id: string) => board.data?.find((item) => item.skill.id === id)?.skill.name ?? id;

    const openCreate = () => {
        form.setFieldsValue({ name: "", description: "", skillIds: [] });
        setEditing({});
    };
    const openEdit = (agent: AgentProfile) => {
        form.setFieldsValue({ name: agent.name, description: agent.description, skillIds: agent.skillIds, status: agent.status });
        setEditing(agent);
    };

    const save = async () => {
        const values = await form.validateFields();
        setSaving(true);
        try {
            if (editing?.id) {
                await agentSkillApi.updateAgent(editing.id, values);
                message.success("智能体已更新");
            } else {
                const { status: _status, ...body } = values;
                await agentSkillApi.createAgent(body);
                message.success("智能体已创建");
            }
            setEditing(null);
            await agents.refetch();
        } catch (e) {
            message.error(errMsg(e));
        } finally {
            setSaving(false);
        }
    };

    const startRun = async () => {
        if (!runTarget) return;
        setStarting(true);
        try {
            const run = await agentSkillApi.createRun(runTarget.id, budget);
            await addRunToHistory({ id: run.id, agentId: runTarget.id, createdAt: Math.floor(Date.now() / 1000) });
            message.success("运行已创建");
            setRunTarget(null);
            navigate(`/agents/runs/${run.id}`);
        } catch (e) {
            message.error(errMsg(e));
        } finally {
            setStarting(false);
        }
    };

    return (
        <>
            <Card
                size="small"
                style={cardStyle}
                title="智能体"
                extra={
                    <Button type="primary" icon={<Plus size={14} />} onClick={openCreate}>
                        新建智能体
                    </Button>
                }
            >
                {agents.error ? (
                    <Alert
                        type="error"
                        showIcon
                        style={{ marginBottom: 12 }}
                        message={errMsg(agents.error)}
                        action={
                            <Button size="small" onClick={() => void agents.refetch()}>
                                重试
                            </Button>
                        }
                    />
                ) : null}
                <Table<AgentProfile>
                    rowKey="id"
                    size="small"
                    loading={agents.isLoading}
                    pagination={false}
                    dataSource={agents.data}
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
                        { title: "状态", dataIndex: "status", width: 90, render: (value: AgentStatus) => <StatusTag status={value} /> },
                        {
                            title: "已绑定技能",
                            dataIndex: "skillIds",
                            render: (value: string[]) => (value.length ? value.map((id) => <Tag key={id}>{skillName(id)}</Tag>) : "—"),
                        },
                        {
                            title: "操作",
                            key: "actions",
                            width: 190,
                            render: (_, row) => (
                                <Space size={4}>
                                    <Button size="small" type="link" onClick={() => openEdit(row)}>
                                        编辑
                                    </Button>
                                    <Button
                                        size="small"
                                        type="link"
                                        icon={<Play size={13} />}
                                        onClick={() => {
                                            setBudget(0);
                                            setRunTarget(row);
                                        }}
                                    >
                                        发起运行
                                    </Button>
                                </Space>
                            ),
                        },
                    ]}
                />
            </Card>

            <Modal
                title={editing?.id ? "编辑智能体" : "新建智能体"}
                open={editing !== null}
                onOk={() => void save()}
                okText={editing?.id ? "保存" : "创建"}
                cancelText="取消"
                confirmLoading={saving}
                onCancel={() => setEditing(null)}
                destroyOnHidden
            >
                <Form form={form} layout="vertical" style={{ marginTop: 16 }}>
                    <Form.Item name="name" label="名称" rules={[{ required: true, message: "请输入智能体名称" }, { max: 80 }]}>
                        <Input />
                    </Form.Item>
                    <Form.Item name="description" label="描述" rules={[{ max: 2000 }]}>
                        <Input.TextArea rows={2} />
                    </Form.Item>
                    <Form.Item name="skillIds" label="绑定的技能" extra="只能选择自己拥有的技能，最多 10 个。">
                        <Select mode="multiple" maxTagCount={4} options={ownedSkills.map((skill) => ({ value: skill.id, label: skill.name }))} placeholder="选择技能" />
                    </Form.Item>
                    {editing?.id ? (
                        <Form.Item name="status" label="状态">
                            <Select options={STATUS_OPTIONS} />
                        </Form.Item>
                    ) : null}
                </Form>
            </Modal>

            <Modal
                title={`发起运行 · ${runTarget?.name ?? ""}`}
                open={runTarget !== null}
                onOk={() => void startRun()}
                okText="发起"
                cancelText="取消"
                confirmLoading={starting}
                onCancel={() => setRunTarget(null)}
                destroyOnHidden
            >
                <Form layout="vertical" style={{ marginTop: 16 }}>
                    <Form.Item label="预算（分）" extra="整数分，0 ~ 1000000。">
                        <InputNumber min={0} max={1_000_000} precision={0} value={budget} onChange={(value) => setBudget(value ?? 0)} style={{ width: 180 }} />
                    </Form.Item>
                </Form>
            </Modal>
        </>
    );
}
