import { History, Link2, Undo2 } from "lucide-react";
import { useState } from "react";
import { Alert, App, Button, Drawer, Empty, Image, Space, Table, Tag, Typography, theme } from "antd";

import { ASSET_TYPE_LABELS, assetCenterText, describeAssetCenterError, formatAssetCenterTime, useAssetCenterCover, useAssetCenterDetail, type AssetCenterFailure, type AssetCenterRef, type AssetCenterVersion } from "@/hooks/use-asset-center";
import { assetCenterApi, type AssetCenterItem } from "@/services/api/lihuo-server";

const REF_TYPE_LABELS: Record<string, string> = { project: "画布项目", drama_project: "短剧项目", episode: "剧集", shot: "分镜", workflow: "工作流", task: "任务" };

type Props = {
    asset: AssetCenterItem | null;
    onClose: () => void;
    /** 回退成功后把最新资产回写给页面 */
    onRestored: (item: AssetCenterItem) => void;
};

/** 云端资产详情抽屉：基本信息 + 版本列表（可回退）+ 引用列表。 */
export function AssetCenterDrawer({ asset, onClose, onRestored }: Props) {
    const { message, modal } = App.useApp();
    const { token } = theme.useToken();
    const cover = useAssetCenterCover(asset?.coverMediaKey ?? null);
    const { versions, refs, loading, failure, reload } = useAssetCenterDetail(asset?.assetId ?? null);
    const [restoring, setRestoring] = useState(false);
    const text = asset ? assetCenterText(asset) : "";

    const restore = (version: number) =>
        modal.confirm({
            title: `回退到 v${version}`,
            content: "将用该历史版本的内容覆盖当前内容，当前内容会先保存为一个新的历史版本，之后仍可再回退。确定继续？",
            okText: "回退",
            cancelText: "取消",
            onOk: async () => {
                if (!asset) return;
                setRestoring(true);
                try {
                    const next = await assetCenterApi.restore(asset.assetId, version);
                    message.success(`已回退到 v${version}`);
                    onRestored(next);
                    reload();
                } catch (e) {
                    message.error(describeAssetCenterError(e).message);
                } finally {
                    setRestoring(false);
                }
            },
        });

    return (
        <Drawer title="云端资产详情" open={Boolean(asset)} size="large" onClose={onClose}>
            {asset ? (
                <div className="space-y-6">
                    <div>
                        <Typography.Title level={4} className="!mb-2">
                            {asset.title}
                        </Typography.Title>
                        <Space size={[4, 4]} wrap>
                            <Tag>{ASSET_TYPE_LABELS[asset.assetType]}</Tag>
                            <Tag>v{asset.version}</Tag>
                            {asset.legacyLocalId ? <Tag color="processing">来自本地迁移</Tag> : null}
                            {(asset.tags || []).map((tag) => (
                                <Tag key={tag}>{tag}</Tag>
                            ))}
                        </Space>
                        <Typography.Text type="secondary" className="mt-2 block text-xs">
                            创建于 {formatAssetCenterTime(asset.createdAt)} · 更新于 {formatAssetCenterTime(asset.updatedAt)}
                            {asset.projectId ? ` · 所属项目 ${asset.projectId}` : ""}
                        </Typography.Text>
                    </div>

                    {cover ? <Image src={cover} alt={asset.title} className="rounded-lg" /> : null}
                    {text ? <Typography.Paragraph className="whitespace-pre-wrap">{text}</Typography.Paragraph> : null}
                    {asset.note ? (
                        <div>
                            <Typography.Text type="secondary">备注</Typography.Text>
                            <Typography.Paragraph className="mt-1 whitespace-pre-wrap">{asset.note}</Typography.Paragraph>
                        </div>
                    ) : null}

                    <section>
                        <Typography.Title level={5} className="!mb-3 flex items-center gap-2">
                            <History className="size-4" /> 历史版本
                        </Typography.Title>
                        <VersionList asset={asset} versions={versions} loading={loading} failure={failure} restoring={restoring} onReload={reload} onRestore={restore} borderColor={token.colorBorderSecondary} />                    </section>

                    <section>
                        <Typography.Title level={5} className="!mb-3 flex items-center gap-2">
                            <Link2 className="size-4" /> 引用
                        </Typography.Title>
                        <RefList refs={refs} loading={loading} failure={failure} onReload={reload} />
                    </section>
                </div>
            ) : null}
        </Drawer>
    );
}

function VersionList({ asset, versions, loading, failure, restoring, onReload, onRestore, borderColor }: { asset: AssetCenterItem; versions: AssetCenterVersion[]; loading: boolean; failure: AssetCenterFailure | null; restoring: boolean; onReload: () => void; onRestore: (version: number) => void; borderColor: string }) {
    if (failure) return <SectionFailure failure={failure} onRetry={onReload} />;
    if (!loading && !versions.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有历史版本，修改内容后会自动生成" />;
    return (
        <div className="flex flex-col gap-2">
            {versions.map((item) => (
                <div key={item.version} className="flex items-center justify-between gap-3 rounded-lg px-3 py-2" style={{ border: `1px solid ${borderColor}` }}>
                    <div className="min-w-0">
                        <Typography.Text strong className="text-sm">
                            v{item.version}
                        </Typography.Text>
                        <span className="ml-2 line-clamp-1 text-sm">{item.snapshot?.title || asset.title}</span>
                        <Typography.Text type="secondary" className="block text-xs">
                            快照于 {formatAssetCenterTime(item.createdAt)}
                        </Typography.Text>
                    </div>
                    <Button size="small" icon={<Undo2 className="size-3.5" />} loading={restoring} onClick={() => onRestore(item.version)}>
                        回退到此版本
                    </Button>
                </div>
            ))}
        </div>
    );
}

function RefList({ refs, loading, failure, onReload }: { refs: AssetCenterRef[]; loading: boolean; failure: AssetCenterFailure | null; onReload: () => void }) {
    if (failure) return <SectionFailure failure={failure} onRetry={onReload} />;
    if (!loading && !refs.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无引用" />;
    return (
        <Table<AssetCenterRef>
            rowKey="id"
            size="small"
            pagination={false}
            dataSource={refs}
            columns={[
                { title: "引用类型", dataIndex: "refType", render: (value: string) => REF_TYPE_LABELS[value] || value },
                { title: "引用 ID", dataIndex: "refId" },
                { title: "任务 ID", dataIndex: "taskId", render: (value: string | null) => value || "—" },
                { title: "时间", dataIndex: "createdAt", render: (value: number) => formatAssetCenterTime(value) },
            ]}
        />
    );
}

function SectionFailure({ failure, onRetry }: { failure: AssetCenterFailure; onRetry: () => void }) {
    return <Alert type={failure.kind === "error" ? "error" : "warning"} showIcon message={failure.message} action={<Button size="small" onClick={onRetry}>重试</Button>} />;
}
