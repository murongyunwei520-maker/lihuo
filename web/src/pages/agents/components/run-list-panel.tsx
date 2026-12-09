import { useEffect, useState } from "react";
import { Alert, App, Button, Card, Input, Space, Table } from "antd";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";

import { ServerApiError, agentSkillApi, type AgentRunDetail } from "@/services/api/lihuo-server";

import { agentName, type RunHistoryItem } from "../types";
import { cardStyle, errMsg, money, time } from "../shared";
import { addRunToHistory, loadRunHistory, removeRunFromHistory } from "../run-history";
import { useAgents } from "../queries";
import { RunStatusTag } from "./status-tags";

export function RunListPanel() {
    const { message } = App.useApp();
    const navigate = useNavigate();
    const agents = useAgents();
    const [history, setHistory] = useState<RunHistoryItem[]>([]);
    const [inputId, setInputId] = useState("");
    const [checking, setChecking] = useState(false);

    useEffect(() => {
        void loadRunHistory()
            .then(setHistory)
            .catch((e) => message.error(errMsg(e)));
    }, [message]);

    // 后端没有运行列表接口，用本地保存的 ID 逐个拉详情
    const details = useQuery({
        queryKey: ["agent-skill", "run-list", history.map((item) => item.id)],
        queryFn: () => Promise.allSettled(history.map((item) => agentSkillApi.runDetail(item.id))),
    });

    const addById = async () => {
        const id = inputId.trim();
        if (!id) return;
        setChecking(true);
        try {
            const run = await agentSkillApi.runDetail(id);
            await addRunToHistory({ id, agentId: run.agentId, createdAt: run.createdAt });
            setHistory(await loadRunHistory());
            setInputId("");
            message.success("已添加运行");
        } catch (e) {
            message.error(errMsg(e));
        } finally {
            setChecking(false);
        }
    };

    return (
        <Card size="small" style={cardStyle} title="运行记录" extra={<span className="text-xs text-stone-500">后端暂无运行列表接口，这里显示本机记录与手动添加的运行 ID</span>}>
            <Space style={{ display: "flex", marginBottom: 12 }}>
                <Input
                    value={inputId}
                    onChange={(event) => setInputId(event.target.value)}
                    onPressEnter={() => void addById()}
                    placeholder="输入运行 ID 查看"
                    style={{ width: 340 }}
                />
                <Button onClick={() => void addById()} loading={checking}>
                    添加
                </Button>
                <Button onClick={() => void details.refetch()}>刷新</Button>
            </Space>
            {details.error ? (
                <Alert
                    type="error"
                    showIcon
                    style={{ marginBottom: 12 }}
                    message={errMsg(details.error)}
                    action={
                        <Button size="small" onClick={() => void details.refetch()}>
                            重试
                        </Button>
                    }
                />
            ) : null}
            <Table
                rowKey="id"
                size="small"
                loading={details.isLoading}
                pagination={false}
                dataSource={history}
                columns={[
                    {
                        title: "运行 ID",
                        dataIndex: "id",
                        render: (value: string) => (
                            <TypographyId id={value} />
                        ),
                    },
                    {
                        title: "智能体",
                        key: "agent",
                        render: (_, row) => {
                            const resolved = details.data?.find((result, index) => result.status === "fulfilled" && history[index]?.id === row.id);
                            const agentId = resolved?.status === "fulfilled" ? resolved.value.agentId : row.agentId;
                            return agentName(agents.data, agentId);
                        },
                    },
                    {
                        title: "状态",
                        key: "status",
                        width: 110,
                        render: (_, row) => {
                            const result = details.data?.find((entry, index) => history[index]?.id === row.id);
                            if (!result) return "—";
                            if (result.status === "rejected") {
                                return result.reason instanceof ServerApiError && result.reason.code === "run_not_found" ? "不存在或无权查看" : errMsg(result.reason);
                            }
                            return <RunStatusTag status={result.value.status} />;
                        },
                    },
                    {
                        title: "预算 / 已花",
                        key: "money",
                        width: 180,
                        render: (_, row) => {
                            const result = details.data?.find((entry, index) => history[index]?.id === row.id);
                            if (!result || result.status !== "fulfilled") return "—";
                            const run: AgentRunDetail = result.value;
                            return `${money(run.budgetCents)} / ${money(run.spentCents)}`;
                        },
                    },
                    { title: "创建时间", dataIndex: "createdAt", width: 190, render: (value: number) => time(value) },
                    {
                        title: "操作",
                        key: "actions",
                        width: 130,
                        render: (_, row) => (
                            <Space size={4}>
                                <Button size="small" type="link" onClick={() => navigate(`/agents/runs/${row.id}`)}>
                                    查看
                                </Button>
                                <Button
                                    size="small"
                                    type="link"
                                    danger
                                    onClick={() => {
                                        void removeRunFromHistory(row.id).then(() => setHistory((items) => items.filter((item) => item.id !== row.id)));
                                    }}
                                >
                                    移除
                                </Button>
                            </Space>
                        ),
                    },
                ]}
            />
        </Card>
    );
}

function TypographyId({ id }: { id: string }) {
    return (
        <span className="font-mono text-xs" title={id}>
            {id.slice(0, 8)}…{id.slice(-4)}
        </span>
    );
}
