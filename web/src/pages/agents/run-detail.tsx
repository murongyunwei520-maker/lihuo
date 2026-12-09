import { useState } from "react";
import { Alert, App, Button, Card, Descriptions, Empty, Input, Space, Spin, Timeline, Typography } from "antd";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";

import { agentSkillApi, type RunApproval, type RunStep } from "@/services/api/lihuo-server";

import { APPROVAL_STATUS_LABEL, isRunActive, isRunResumable } from "./types";
import { cardStyle, errMsg, jsonPreview, money, time } from "./shared";
import { useAgents } from "./queries";
import { addRunToHistory } from "./run-history";
import { RunStatusTag, StepStatusTag } from "./components/status-tags";

/** 运行详情：/agents/runs/:id */
export default function RunDetailPage() {
    const { id = "" } = useParams();
    const { message, modal } = App.useApp();
    const agents = useAgents();
    const [notes, setNotes] = useState<Record<number, string>>({});
    const [failReason, setFailReason] = useState("");
    const [busy, setBusy] = useState(false);

    const run = useQuery({ queryKey: ["agent-skill", "run", id], queryFn: () => agentSkillApi.runDetail(id) });
    const data = run.data;

    const act = async (success: string, fn: () => Promise<unknown>) => {
        setBusy(true);
        try {
            await fn();
            message.success(success);
            await run.refetch();
        } catch (e) {
            message.error(errMsg(e));
        } finally {
            setBusy(false);
        }
    };

    const decide = (approval: RunApproval, decision: "approve" | "reject") => {
        void act(decision === "approve" ? "已通过审批" : "已拒绝审批", () => agentSkillApi.approve(id, approval.id, decision, notes[approval.id]?.trim() || undefined));
    };

    return (
        <main className="studio-config-page h-full overflow-y-auto">
            <div className="mx-auto flex max-w-5xl flex-col gap-4 px-6 py-8">
                <header className="flex items-center justify-between">
                    <div>
                        <Link to="/agents" className="inline-flex items-center gap-1 text-sm text-stone-500 hover:text-stone-800 dark:hover:text-stone-200">
                            <ArrowLeft size={14} /> 返回智能体与技能
                        </Link>
                        <h1 className="mt-2 text-xl font-semibold text-stone-950 dark:text-stone-100">运行详情</h1>
                        <p className="mt-1 font-mono text-xs text-stone-500">{id}</p>
                    </div>
                    <Button icon={<RefreshCw size={14} />} onClick={() => void run.refetch()}>
                        刷新
                    </Button>
                </header>

                {run.isLoading ? (
                    <div className="flex justify-center py-16">
                        <Spin />
                    </div>
                ) : run.error ? (
                    <Alert
                        type="error"
                        showIcon
                        message={errMsg(run.error)}
                        action={
                            <Button size="small" onClick={() => void run.refetch()}>
                                重试
                            </Button>
                        }
                    />
                ) : data ? (
                    <>
                        <Card size="small" style={cardStyle} title="概览">
                            <Descriptions
                                size="small"
                                column={{ xs: 1, md: 2 }}
                                items={[
                                    { key: "status", label: "状态", children: <RunStatusTag status={data.status} /> },
                                    { key: "agent", label: "智能体", children: agents.data?.find((agent) => agent.id === data.agentId)?.name ?? data.agentId },
                                    { key: "budget", label: "预算", children: `${money(data.budgetCents)}（${data.budgetCents} 分）` },
                                    { key: "spent", label: "已花", children: `${money(data.spentCents)}（${data.spentCents} 分）` },
                                    { key: "created", label: "创建时间", children: time(data.createdAt) },
                                    { key: "finished", label: "结束时间", children: time(data.finishedAt) },
                                    { key: "error", label: "错误", children: data.error || "—", span: 2 },
                                ]}
                            />
                        </Card>

                        <Card size="small" style={cardStyle} title={`步骤时间线（${data.steps.length}）`}>
                            {data.steps.length ? (
                                <Timeline
                                    items={data.steps.map((step: RunStep) => ({
                                        key: step.id,
                                        color: step.status === "succeeded" ? "green" : step.status === "waiting_approval" ? "gold" : "red",
                                        title: (
                                            <Space size={8} wrap>
                                                <span className="font-medium">#{step.seq}</span>
                                                <span>{step.kind}</span>
                                                <StepStatusTag status={step.status} />
                                                <span>{money(step.costCents)}</span>
                                                <span className="text-xs text-stone-500">{time(step.createdAt)}</span>
                                            </Space>
                                        ),
                                        content: (
                                            <Typography.Paragraph className="mb-0 font-mono text-xs" ellipsis={{ rows: 2, expandable: true, symbol: "展开" }}>
                                                {jsonPreview(step.input)}
                                            </Typography.Paragraph>
                                        ),
                                    }))}
                                />
                            ) : (
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无步骤" />
                            )}
                        </Card>

                        <Card size="small" style={cardStyle} title={`审批（${data.approvals.length}）`}>
                            {data.approvals.length ? (
                                <div>
                                    {data.approvals.map((approval) => {
                                        const step = data.steps.find((item) => item.id === approval.stepId);
                                        return (
                                            <div key={approval.id} className="space-y-2 py-3 first:pt-0 last:pb-0">
                                                <Space size={8} wrap>
                                                    <span className="font-medium">#{step?.seq ?? "—"}</span>
                                                    <span>{step?.kind ?? "步骤"}</span>
                                                    <span className="text-xs text-stone-500">{APPROVAL_STATUS_LABEL[approval.status]}</span>
                                                    {approval.note ? <span className="text-xs">备注：{approval.note}</span> : null}
                                                    {approval.decidedAt ? <span className="text-xs text-stone-500">{time(approval.decidedAt)}</span> : null}
                                                </Space>
                                                {approval.status === "pending" ? (
                                                    <div className="mt-2 flex flex-wrap items-center gap-2">
                                                        <span className="text-xs text-stone-500">输入：{jsonPreview(step?.input)}</span>
                                                        <Input
                                                            size="small"
                                                            value={notes[approval.id] ?? ""}
                                                            onChange={(event) => setNotes((current) => ({ ...current, [approval.id]: event.target.value }))}
                                                            placeholder="备注（可选）"
                                                            style={{ width: 200 }}
                                                        />
                                                        <Button size="small" type="primary" loading={busy} onClick={() => decide(approval, "approve")}>
                                                            通过
                                                        </Button>
                                                        <Button
                                                            size="small"
                                                            danger
                                                            loading={busy}
                                                            onClick={() =>
                                                                modal.confirm({
                                                                    title: "拒绝该审批？",
                                                                    content: "拒绝后步骤和运行都会失败，需要恢复运行后才能继续。",
                                                                    okText: "拒绝",
                                                                    okButtonProps: { danger: true },
                                                                    onOk: async () => decide(approval, "reject"),
                                                                })
                                                            }
                                                        >
                                                            拒绝
                                                        </Button>
                                                    </div>
                                                ) : null}
                                            </div>
                                        );
                                    })}
                                </div>
                            ) : (
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无审批" />
                            )}
                        </Card>

                        <Card size="small" style={cardStyle} title="运行操作">
                            {isRunActive(data.status) ? (
                                <Space wrap>
                                    <Input
                                        value={failReason}
                                        onChange={(event) => setFailReason(event.target.value)}
                                        placeholder="失败原因（可选）"
                                        style={{ width: 260 }}
                                    />
                                    <Button type="primary" loading={busy} onClick={() => void act("已标记为成功", () => agentSkillApi.finish(id, "succeeded"))}>
                                        标记成功
                                    </Button>
                                    <Button danger loading={busy} onClick={() => void act("已标记为失败", () => agentSkillApi.finish(id, "failed", failReason.trim() || undefined))}>
                                        标记失败
                                    </Button>
                                </Space>
                            ) : null}
                            {isRunResumable(data.status) ? (
                                <div className="mt-2">
                                    <Button
                                        loading={busy}
                                        onClick={() =>
                                            void act("运行已恢复", async () => {
                                                await agentSkillApi.resume(id);
                                                await addRunToHistory({ id, agentId: data.agentId, createdAt: data.createdAt });
                                            })
                                        }
                                    >
                                        恢复运行
                                    </Button>
                                    <span className="ml-2 text-xs text-stone-500">恢复后回到排队状态，已花预算与步骤记录保留。</span>
                                </div>
                            ) : null}
                            {!isRunActive(data.status) && !isRunResumable(data.status) ? <span className="text-sm text-stone-500">运行已结束。</span> : null}
                        </Card>
                    </>
                ) : null}
            </div>
        </main>
    );
}
