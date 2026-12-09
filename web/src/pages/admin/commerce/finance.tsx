import { useCallback, useState } from "react";
import { Button, Card, Select } from "antd";

import { StatCard } from "@/components/admin";
import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { commerceApi, type FinanceEntry } from "@/services/api/lihuo-server";

import { LoadState, PageHead, money, time, useLoad } from "../shared";

const LABELS: Record<string, string> = { receipt: "收款", refund: "退款", recharge: "充值", grant: "发放", settle: "结算", reserve: "预扣", adjust: "调整", redeem: "兑换", revoke: "回收", reward: "奖励", task: "任务" };

export default function CommerceFinancePage() {
    const [type, setType] = useState("cash");
    const load = useLoad(commerceApi.finance);
    const fetch = useCallback((q: CrudQuery) => commerceApi.entries(type, q.page, q.limit, q.keyword), [type]);
    const columns: CrudColumn<FinanceEntry>[] = [
        { key: "createdAt", title: "时间", width: 172, render: (row) => time(row.createdAt) },
        { key: "kind", title: "类型", width: 100, render: (row) => LABELS[row.kind] ?? row.kind },
        { key: "label", title: type === "cash" ? "套餐" : "用户", render: (row) => row.label ?? "—" },
        { key: "reference", title: "关联单号", render: (row) => row.reference ?? "—" },
        { key: "amount", title: type === "cash" ? "现金金额" : type === "credit" ? "生成额度" : "积分", width: 116, align: "right", render: (row) => type === "points" ? row.amount.toLocaleString("zh-CN") : money(row.amount) },
    ];
    return <>
        <PageHead title="财务流水与收入统计" desc="收入统计纳入已核实的正式支付宝和人工确认收款。待确认退款单独列示，积分和生成额度分账查看。"
            extra={<Button onClick={load.reload} loading={load.loading}>刷新统计</Button>} />
        <LoadState loading={load.loading} error={load.error} onRetry={load.reload}>
            <div className="mb-4 grid gap-4 xl:grid-cols-2">
                {["points", "membership"].map((kind) => {
                    const row = load.data?.items.find((item) => item.kind === kind);
                    return <Card size="small" key={kind} title={kind === "points" ? "积分充值" : "会员购买"}>
                        <div className="grid grid-cols-2 gap-3">
                            <StatCard label="累计收款" value={money(row?.grossCents ?? 0)} />
                            <StatCard label="已退款" value={money(row?.refundedCents ?? 0)} />
                            <StatCard label="退款待确认" value={money(row?.pendingCents ?? 0)} />
                            <StatCard label="累计净收入" value={money(row?.netCents ?? 0)} />
                        </div>
                    </Card>;
                })}
            </div>
        </LoadState>
        <CrudPage key={type} title="流水明细" columns={columns} fetch={fetch} rowKey={(row) => row.id} searchPlaceholder="搜索关联单号 / 名称"
            toolbar={<Select aria-label="选择账本" value={type} onChange={setType} options={[{ value: "cash", label: "现金流水" }, { value: "credit", label: "生成额度账本" }, { value: "points", label: "积分账本" }]} />} />
    </>;
}
