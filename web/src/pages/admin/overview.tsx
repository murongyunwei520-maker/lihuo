import { useCallback, useState } from "react";
import { Alert, Button, Col, Row } from "antd";
import { RefreshCw } from "lucide-react";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { DictTag, StatCard } from "@/components/admin";
import { adminApi, type UsageRecord } from "@/services/api/lihuo-server";

import { LoadState, PageHead, money, time, useLoad } from "./shared";

const STATUS_DICT: Record<string, { label: string; color?: string }> = {
    settled: { label: "已结算", color: "green" },
    refunded: { label: "已退款", color: "orange" },
};

/** 数据总览：指标卡用 StatCard；近期流水接口只支持 limit，用 CrudPage + 前端分页。 */
export default function OverviewPage() {
    const load = useLoad(async () => {
        const [stats, models] = await Promise.all([adminApi.stats(), adminApi.models()]);
        return { stats, models };
    });
    const [usageKey, setUsageKey] = useState(0);
    const fetchUsage = useCallback((q: CrudQuery) => adminApi.usage(q.limit, q.page, q.keyword), []);

    const columns: CrudColumn<UsageRecord>[] = [
        { key: "createdAt", title: "时间", width: 170, render: (row) => time(row.createdAt) },
        { key: "model", title: "模型", render: (row) => row.model },
        { key: "status", title: "状态", width: 100, render: (row) => <DictTag value={row.status} dict={STATUS_DICT} unknownText={row.status} /> },
        { key: "tokens", title: "Token", width: 120, align: "right", render: (row) => `${row.promptTokens ?? "—"} / ${row.completionTokens ?? "—"}` },
        { key: "costCents", title: "费用", width: 100, align: "right", render: (row) => money(row.costCents) },
        { key: "isStream", title: "流式", width: 80, render: (row) => (row.isStream ? "是" : "否") },
    ];

    return (
        <>
            <PageHead
                title="数据总览"
                desc="平台后端是用户与账单的权威来源；New-API 只负责网关转发和上游用量。"
                extra={
                    <Button
                        icon={<RefreshCw size={14} />}
                        onClick={() => {
                            load.reload();
                            setUsageKey((n) => n + 1);
                        }}
                        loading={load.loading}
                    >
                        刷新
                    </Button>
                }
            />
            <LoadState loading={load.loading} error={load.error} onRetry={load.reload}>
                {load.data?.models.gatewayError ? (
                    <Alert
                        type="warning"
                        showIcon
                        message="模型网关当前不可用"
                        description={load.data.models.gatewayError}
                        style={{ marginBottom: 16 }}
                    />
                ) : null}
                <Row gutter={[12, 12]}>
                    <Col xs={12} md={6}>
                        <StatCard label="用户总数" value={load.data?.stats.users.total ?? 0} />
                    </Col>
                    <Col xs={12} md={6}>
                        <StatCard label="已上架模型" value={load.data?.models.items.filter((m) => m.enabled).length ?? 0} />
                    </Col>
                    <Col xs={12} md={6}>
                        <StatCard label="今日请求" value={load.data?.stats.today.calls ?? 0} hint="北京时间，按请求创建时间" />
                    </Col>
                    <Col xs={12} md={6}>
                        <StatCard label="今日消费" value={money(load.data?.stats.today.costCents)} hint="按生成额度实际结算时间" />
                    </Col>
                </Row>

                <div style={{ marginTop: 16 }}>
                    <CrudPage<UsageRecord>
                        key={usageKey}
                        title="近期调用流水"
                        columns={columns}
                        fetch={fetchUsage}
                        rowKey={(row) => String(row.id)}
                        searchPlaceholder="搜索模型 / 状态 / Request ID"
                    />
                </div>
            </LoadState>
        </>
    );
}
