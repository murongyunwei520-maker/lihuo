import { useCallback } from "react";
import { Table, Tabs, Tag, type TableProps } from "antd";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";

import { adminApi, type AuditLog, type UsageRecord } from "@/services/api/lihuo-server";

import { LoadState, PageHead, money, time, useLoad } from "./shared";

function UsageTable() {
    const load = useLoad(() => adminApi.usage(200));
    const columns: TableProps<UsageRecord>["columns"] = [
        { title: "时间", dataIndex: "createdAt", key: "createdAt", width: 170, render: (v: number) => time(v) },
        { title: "模型", dataIndex: "model", key: "model" },
        {
            title: "状态",
            dataIndex: "status",
            key: "status",
            width: 110,
            render: (v: string) => (
                <Tag color={v === "settled" ? "green" : v === "refunded" ? "orange" : "default"}>{v}</Tag>
            ),
        },
        {
            title: "Token（入/出）",
            key: "tokens",
            width: 140,
            align: "right",
            render: (_, r) => `${r.promptTokens ?? "—"} / ${r.completionTokens ?? "—"}`,
        },
        {
            title: "实收",
            dataIndex: "costCents",
            key: "costCents",
            width: 100,
            align: "right",
            render: (v: number) => money(v),
        },
        {
            title: "上游额度",
            dataIndex: "gatewayQuota",
            key: "gatewayQuota",
            width: 100,
            align: "right",
            render: (v: number | null) => (v === null ? "—" : v),
        },
        {
            title: "流式",
            dataIndex: "isStream",
            key: "isStream",
            width: 70,
            render: (v: boolean) => (v ? "是" : "否"),
        },
        {
            title: "网关 Request ID",
            dataIndex: "gatewayRequestId",
            key: "gatewayRequestId",
            ellipsis: true,
            render: (v: string | null) => v ?? "—",
        },
    ];
    return (
        <LoadState loading={load.loading} error={load.error} onRetry={load.reload}>
            <Table<UsageRecord>
                rowKey="id"
                size="small"
                dataSource={load.data?.items ?? []}
                columns={columns}
                pagination={{ pageSize: 20, showSizeChanger: false }}
                locale={{ emptyText: "暂无调用记录" }}
            />
        </LoadState>
    );
}

function AuditTable() {
    const auditColumns: CrudColumn<AuditLog>[] = [
        { key: "createdAt", title: "时间", width: 170, render: (row) => time(row.createdAt) },
        { key: "username", title: "操作者", width: 110, render: (row) => row.username ?? "—" },
        { key: "action", title: "动作", width: 140, render: (row) => <Tag>{row.action}</Tag> },
        { key: "target", title: "目标", width: 180, render: (row) => row.target ?? "—" },
        { key: "detail", title: "变更详情", render: (row) => (row.detail == null ? "—" : typeof row.detail === "string" ? row.detail : JSON.stringify(row.detail)) },
        { key: "ip", title: "IP", width: 130, render: (row) => row.ip ?? "—" },
    ];
    const fetchAudit = useCallback(async (query: CrudQuery) => {
        const result = await adminApi.auditPage(query.page, query.limit, { keyword: query.keyword });
        return { items: result.items, total: result.total };
    }, []);
    return <CrudPage<AuditLog> title="操作日志" columns={auditColumns} fetch={fetchAudit} rowKey={(row) => String(row.id)} searchPlaceholder="搜索操作者 / 目标 / 详情" />;
}

export default function LogsPage() {
    return (
        <>
            <PageHead
                title="操作日志"
                desc="调用流水来自平台账单表；网关 Request ID 可与 New-API 日志逐条对账。审计记录管理员敏感操作。"
            />
            <Tabs
                items={[
                    { key: "usage", label: "调用流水", children: <UsageTable /> },
                    { key: "audit", label: "操作日志", children: <AuditTable /> },
                ]}
            />
        </>
    );
}
