import { Alert, App, Button, Card, Descriptions, Form, Input, InputNumber, Select, Switch, Typography } from "antd";
import { useMutation, useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";

import { DictTag, StatCard } from "@/components/admin";
import { APP_BRAND } from "@/constant/app";
import { adminApi, agentSkillApi, listModels } from "@/services/api/lihuo-server";
import { movraAgent, type AgentSettings } from "@/services/api/movra-agent";

import { LoadState, PageHead, time, useLoad } from "./shared";

const STATUS_DICT = {
    ok: { label: "正常", color: "green" },
};

function ServerStatus() {
    const load = useLoad(() => adminApi.serverHealth());
    const status = load.data?.status ?? "未知";
    return (
        <LoadState loading={load.loading} error={load.error} onRetry={load.reload}>
            <div className="grid gap-3 sm:grid-cols-3">
                <StatCard label="状态" value={<DictTag value={status} dict={STATUS_DICT} unknownText={status} />} />
                <StatCard
                    label="模型来源"
                    value={load.data?.gateway === "mock" ? "本地 mock" : "New-API 网关"}
                    hint={load.data?.gateway === "mock" ? "未接真实网关" : "仅服务端调用"}
                />
                <StatCard label="媒体存储" value={load.data?.storage === "s3" ? "对象存储" : "本地磁盘"} hint={load.data?.storage === "s3" ? "S3 兼容" : undefined} />
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                检查时间 {time(load.data?.time)}
            </Typography.Text>
            <div style={{ marginTop: 8 }}>
                <Button icon={<RefreshCw size={14} />} onClick={load.reload} loading={load.loading}>
                    重新探测
                </Button>
            </div>
        </LoadState>
    );
}

function AgentSettingsForm() {
    const { message } = App.useApp();
    const settings = useQuery({ queryKey: ["admin-movra-agent"], queryFn: movraAgent.settings });
    const models = useQuery({ queryKey: ["admin-movra-agent-models"], queryFn: listModels });
    const skills = useQuery({ queryKey: ["admin-movra-agent-skills"], queryFn: agentSkillApi.skills });
    const usage = useQuery({ queryKey: ["admin-movra-agent-usage"], queryFn: movraAgent.usage });
    const save = useMutation({
        mutationFn: movraAgent.saveSettings,
        onSuccess: () => void message.success("Agent 设置已保存"),
        onError: (error) => void message.error(error.message),
    });
    const modelOptions = models.data?.items.filter((model) => model.capability === "text" && model.streaming)
        .map((model) => ({ value: model.modelId, label: model.displayName }));
    const skillOptions = skills.data?.items.filter((skill) => skill.status === "published")
        .map((skill) => ({ value: String(skill.id), label: String(skill.name) }));
    return <Card title={`${APP_BRAND.name} Agent`} size="small" className="mb-4">
        <p className="mb-4">模型能力、价格与会员限制沿用模型管理。服务地址和密钥在渠道管理配置。</p>
        <LoadState loading={settings.isPending} error={settings.error?.message ?? null} onRetry={() => void settings.refetch()}>
            {settings.data && <Form<AgentSettings> layout="vertical" initialValues={settings.data} onFinish={(input) => save.mutate(input)}>
                <div className="grid gap-x-4 md:grid-cols-3">
                    <Form.Item name="preferredModel" label="自动优先模型"><Select allowClear showSearch options={modelOptions} loading={models.isPending} /></Form.Item>
                    <Form.Item name="backupModel" label="自动备用模型"><Select allowClear showSearch options={modelOptions} loading={models.isPending} /></Form.Item>
                    <Form.Item name="collaboratorModel" label="协作规划模型"><Select allowClear showSearch options={modelOptions} loading={models.isPending} placeholder="不启用协作" /></Form.Item>
                    <Form.Item name="maxModelCalls" label="每轮模型调用上限" extra="填 0 暂停服务。" rules={[{ required: true }]}><InputNumber min={0} precision={0} /></Form.Item>
                    <Form.Item name="maxTurnCents" label="每轮最高可授权金额（分）" rules={[{ required: true }]}><InputNumber min={0} precision={0} /></Form.Item>
                    <Form.Item name="projectMemory" label="引用同项目的近期会话" valuePropName="checked"><Switch /></Form.Item>
                </div>
                <Form.Item name="skillIds" label="启用已发布技能" extra="技能版本可通过 instructions 字段提供说明，通过 keywords 数组设置自动匹配。">
                    <Select mode="multiple" options={skillOptions} loading={skills.isPending} />
                </Form.Item>
                <Form.Item name="systemPrompt" label="系统提示词"><Input.TextArea rows={3} /></Form.Item>
                <Button type="primary" htmlType="submit" loading={save.isPending}>保存</Button>
            </Form>}
        </LoadState>
        <Descriptions size="small" className="mt-4" title="Agent 模型用量"
            extra={<Button size="small" onClick={() => void usage.refetch()}>刷新</Button>}>
            <Descriptions.Item label="已结算调用">{usage.data?.calls ?? "—"}</Descriptions.Item>
            <Descriptions.Item label="费用（分）">{usage.data?.cents ?? "—"}</Descriptions.Item>
            <Descriptions.Item label="输入 / 输出 Token">{usage.data ? `${usage.data.input} / ${usage.data.output}` : "—"}</Descriptions.Item>
        </Descriptions>
    </Card>;
}

export default function SettingsPage() {
    return (
        <>
            <PageHead title="系统设置" desc="查看业务后端、网关和媒体存储状态。" />

            <AgentSettingsForm />

            <Card title="服务状态" size="small" style={{ marginBottom: 16 }}>
                <Descriptions size="small" column={1} bordered style={{ marginBottom: 16 }}>
                    <Descriptions.Item label="账单权威">平台业务后端</Descriptions.Item>
                </Descriptions>
                <ServerStatus />
            </Card>

            <Card title="开源致谢与许可" size="small">
                <Typography.Paragraph style={{ marginBottom: 8 }}>
                    Frontend design and development by New API contributors.
                </Typography.Paragraph>
                <Typography.Paragraph style={{ marginBottom: 8 }}>
                    <a href="https://github.com/QuantumNous/new-api" target="_blank" rel="noreferrer">
                        https://github.com/QuantumNous/new-api
                    </a>
                </Typography.Paragraph>
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 12 }}>
                    本项目对界面品牌、导航与信息架构做了修改与重构。依据 New-API 项目 NOTICE 中 AGPLv3 §7(b)(c)
                    的要求保留上述署名、来源链接与修改说明。
                </Typography.Paragraph>
                <Alert
                    type="info"
                    showIcon
                    message="正式对外提供服务前需单独生成许可证合规报告"
                    description="本页按最保守方式保留署名。由于平台后台不包含 New-API 前端代码，署名的法律落点需法务确认；对外发布前还需核对修改版源码提供义务。"
                />
            </Card>
        </>
    );
}
