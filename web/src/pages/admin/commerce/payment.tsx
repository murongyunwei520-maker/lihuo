import { useCallback, useState } from "react";
import { Alert, App, Button, Card, Descriptions, Form, Input, Space, Tag } from "antd";

import { CrudPage, type CrudColumn, type CrudQuery } from "@/components/admin/crud";
import { commerceApi, type CallbackEntry } from "@/services/api/lihuo-server";

import { LoadState, PageHead, money, time, writeError, useLoad } from "../shared";

const CHECK_NAMES: Record<string, string> = { appId: "APP ID", sellerId: "商户 PID", privateKey: "应用私钥格式", publicKey: "支付宝公钥格式", callback: "HTTPS 通知地址", environment: "运行环境" };
const CALLBACKS: CrudColumn<CallbackEntry>[] = [
    { key: "createdAt", title: "接收时间", width: 172, render: (row) => time(row.createdAt) },
    { key: "target", title: "订单号", width: 180 },
    { key: "environment", title: "环境", width: 90, render: (row) => row.environment === "live" ? "正式" : "沙箱" },
    { key: "result", title: "结果", render: (row) => <Tag color={row.result === "accepted" ? "green" : "red"}>{row.result === "accepted" ? "已接收" : row.result}</Tag> },
    { key: "status", title: "交易状态", width: 100, render: (row) => row.status ?? "—" },
    { key: "amountCents", title: "金额", width: 95, align: "right", render: (row) => money(row.amountCents) },
];

export default function PaymentChannelPage() {
    const { message, modal } = App.useApp();
    const load = useLoad(commerceApi.configuration);
    const [busy, setBusy] = useState("");
    const [result, setResult] = useState<Awaited<ReturnType<typeof commerceApi.test>> | null>(null);
    const [sandboxUrl, setSandboxUrl] = useState("");
    const [testForm] = Form.useForm<{ orderId: string }>();
    const fetch = useCallback((q: CrudQuery) => commerceApi.callbacks(q.page, q.limit, q.keyword), []);
    const run = async (key: string, action: () => Promise<void>) => {
        setBusy(key);
        try { await action(); }
        catch (error) { message.error(writeError(error)); }
        finally { setBusy(""); }
    };
    const channel = load.data;
    return <>
        <PageHead title="支付渠道管理" desc="管理支付宝收银台开放状态、配置检查和通知记录。凭证由服务端环境变量管理。" />
        <LoadState loading={load.loading} error={load.error} onRetry={load.reload}>
            {channel && <Card title="支付宝" size="small" className="mb-4">
                <Descriptions column={{ xs: 1, sm: 2 }} size="small" items={[
                    { key: "env", label: "配置环境", children: <Tag color={channel.environment === "sandbox" ? "orange" : "blue"}>{channel.environment === "sandbox" ? "支付宝沙箱" : "支付宝正式"}</Tag> },
                    { key: "sales", label: "收银台", children: <Tag color={channel.enabled ? "green" : "default"}>{channel.enabled ? "启用" : "停用"}</Tag> },
                    { key: "app", label: "APP ID", children: channel.appId || "—" }, { key: "seller", label: "商户 PID", children: channel.sellerId || "—" },
                    { key: "driver", label: "运行驱动", children: channel.driver === "mock" ? "本地模拟" : channel.driver === "manual" ? "人工核验" : "支付宝" },
                    { key: "callback", label: "异步通知", children: channel.callback ?? "—" },
                ]} />
                <Space wrap className="my-4">{Object.entries(channel.checks).map(([key, passed]) => <Tag key={key} color={passed ? "green" : "orange"}>{CHECK_NAMES[key]} · {passed ? "通过" : "待配置"}</Tag>)}</Space>
                <Space wrap>
                    <Button loading={busy === "config"} disabled={Boolean(busy)} onClick={() => void run("config", async () => {
                        const next = await commerceApi.configCheck(); load.setData(next); message.info(next.ready ? "本地配置检查通过" : "请补齐服务端配置");
                    })}>检查配置</Button>
                    <Button disabled={channel.driver !== "alipay" || (!channel.enabled && !channel.ready) || Boolean(busy)} danger={channel.enabled} onClick={() => modal.confirm({
                        title: channel.enabled ? "暂停支付宝收银台？" : "启用支付宝收银台？",
                        content: channel.enabled ? "停用后停止新下单和签发收银台地址。已有订单可继续接收通知、查单和退款。" : "启用后用户可在当前支付宝环境下创建订单。",
                        okText: channel.enabled ? "暂停收银台" : "启用收银台",
                        onOk: () => run("toggle", async () => { load.setData(await commerceApi.toggle(!channel.enabled)); message.success("收银台状态已更新"); }),
                    })}>{channel.enabled ? "停用" : "启用"}</Button>
                </Space>
            </Card>}
        </LoadState>
        <Card title="支付测试" size="small" className="mb-4">
            <p className="mb-3">向当前支付宝网关执行签名查单，使用一笔已有支付宝订单。测试只查询交易状态。</p>
            <Form form={testForm} layout="vertical" onValuesChange={() => { setSandboxUrl(""); setResult(null); }} onFinish={({ orderId }) => void run("test", async () => { setResult(null); setResult(await commerceApi.test(orderId.trim())); })}>
                <Form.Item name="orderId" label="订单号" rules={[{ required: true, whitespace: true }]}><Input className="max-w-sm" /></Form.Item>
                <Space wrap>
                    <Button htmlType="submit" loading={busy === "test"} disabled={channel?.driver !== "alipay" || !channel.ready || Boolean(busy)}>测试网关查单</Button>
                    {channel?.environment === "sandbox" && <Button disabled={!channel.enabled || !channel.ready || Boolean(busy)} loading={busy === "sandbox"}
                        onClick={() => void testForm.validateFields().then(({ orderId }) => run("sandbox", async () => {
                            setSandboxUrl(""); setSandboxUrl((await commerceApi.sandboxCheckout(orderId.trim())).checkoutUrl);
                        }), () => undefined)}>生成沙箱收银台</Button>}
                    {sandboxUrl && <Button href={sandboxUrl} target="_blank" rel="noopener noreferrer">前往支付宝沙箱</Button>}
                </Space>
            </Form>
            {result && <Alert className="mt-3" type={result.found ? "success" : "info"} showIcon title={`${result.environment === "sandbox" ? "支付宝沙箱" : "支付宝正式"} · ${result.found ? `状态 ${result.status}，金额 ${money(result.amountCents)}` : "未查到交易"}`} />}
        </Card>
        <CrudPage title="异步通知日志" columns={CALLBACKS} fetch={fetch} rowKey={(row) => row.id} searchPlaceholder="搜索订单号" />
    </>;
}
