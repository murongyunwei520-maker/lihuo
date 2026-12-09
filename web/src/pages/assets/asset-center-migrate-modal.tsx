import { CloudUpload, Undo2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Alert, App, Button, Modal, Table, Tag, Typography } from "antd";

import { ASSET_TYPE_LABELS, describeAssetCenterError, migrationActionLabel } from "@/hooks/use-asset-center";
import { collectLocalMigrationItems, type LocalMigrationSource } from "@/stores/use-asset-store";
import { assetCenterApi, type AssetMigrationItem, type AssetType } from "@/services/api/lihuo-server";

type Props = {
    open: boolean;
    onClose: () => void;
    /** 迁移成功或回退成功后通知页面刷新云端列表 */
    onMigrated: () => void;
};

type MigrationRow = AssetMigrationItem & { title: string; assetType: AssetType };

const ACTION_COLORS: Record<AssetMigrationItem["action"], string> = { created: "success", skipped: "default", conflict: "warning", failed: "error" };

/**
 * 本地 → 云端迁移弹窗：打开时先 dryRun 展示计划，用户确认后才真正写入；
 * 全程只读本地 store，失败时不改动任何本地素材。
 */
export function AssetCenterMigrateModal({ open, onClose, onMigrated }: Props) {
    const { message, modal } = App.useApp();
    const [source, setSource] = useState<LocalMigrationSource[]>([]);
    const [rows, setRows] = useState<MigrationRow[] | null>(null);
    const [batchId, setBatchId] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);

    useEffect(() => {
        if (!open) return;
        setRows(null);
        setBatchId(null);
        setFailure(null);
        const items = collectLocalMigrationItems();
        setSource(items);
        if (!items.length) return;
        let alive = true;
        setBusy(true);
        assetCenterApi
            .migrate(items, true)
            .then((res) => {
                if (alive) setRows(mergeRows(items, res.items));
            })
            .catch((e) => {
                if (alive) setFailure(describeAssetCenterError(e).message);
            })
            .finally(() => {
                if (alive) setBusy(false);
            });
        return () => {
            alive = false;
        };
    }, [open]);

    const run = async () => {
        setBusy(true);
        setFailure(null);
        try {
            const res = await assetCenterApi.migrate(source, false);
            setRows(mergeRows(source, res.items));
            setBatchId(res.batchId);
            message.success(`迁移完成：新建 ${res.items.filter((item) => item.action === "created").length} 条`);
            onMigrated();
        } catch (e) {
            setFailure(describeAssetCenterError(e).message);
        } finally {
            setBusy(false);
        }
    };

    const revert = () =>
        modal.confirm({
            title: "回退本次迁移",
            content: "将删除本次迁移新建的云端资产及其版本、引用记录；若迁移后编辑过这些云端资产，编辑内容也会一并删除。本地素材不受影响。确定回退？",
            okText: "回退",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                if (!batchId) return;
                setBusy(true);
                try {
                    const res = await assetCenterApi.revertMigration(batchId);
                    message.success(`已回退本次迁移，删除 ${res.reverted} 条云端资产`);
                    onMigrated();
                    onClose();
                } catch (e) {
                    message.error(describeAssetCenterError(e).message);
                } finally {
                    setBusy(false);
                }
            },
        });

    const created = rows?.filter((row) => row.action === "created").length ?? 0;
    const skipped = rows?.filter((row) => row.action === "skipped").length ?? 0;
    const conflicts = rows?.filter((row) => row.action === "conflict").length ?? 0;
    const failed = rows?.filter((row) => row.action === "failed").length ?? 0;

    return (
        <Modal
            title="迁移本地素材到云端"
            open={open}
            width={860}
            onCancel={onClose}
            destroyOnHidden
            footer={[
                <Button key="close" onClick={onClose}>
                    关闭
                </Button>,
                batchId ? (
                    <Button key="revert" danger icon={<Undo2 className="size-4" />} disabled={busy} onClick={revert}>
                        回退本次迁移
                    </Button>
                ) : (
                    <Button key="run" type="primary" icon={<CloudUpload className="size-4" />} loading={busy} disabled={!rows || !created} onClick={() => void run()}>
                        确认迁移
                    </Button>
                ),
            ]}
        >
            {failure ? <Alert type="error" showIcon message={failure} className="mb-4" /> : null}
            {source.length > 200 ? <Alert type="warning" showIcon className="mb-4" message={`后端单次最多迁移 200 条，当前有 ${source.length} 条本地素材，本次迁移会被拒绝。`} /> : null}
            {source.length ? (
                <Typography.Paragraph>
                    共 {source.length} 条本地素材：
                    {batchId ? "本次结果" : "迁移计划"}为新建 {created} 条、跳过 {skipped} 条、冲突 {conflicts} 条、失败 {failed} 条。迁移不会删除或修改本地素材。
                </Typography.Paragraph>
            ) : busy ? null : (
                <Typography.Paragraph>没有可迁移的本地素材。</Typography.Paragraph>
            )}
            <Table<MigrationRow>
                rowKey="localId"
                size="small"
                loading={busy && !rows}
                pagination={rows && rows.length > 8 ? { pageSize: 8, size: "small" } : false}
                dataSource={rows || []}
                columns={[
                    { title: "本地素材", dataIndex: "title", ellipsis: true },
                    { title: "类型", dataIndex: "assetType", width: 90, render: (value: AssetType) => ASSET_TYPE_LABELS[value] },
                    {
                        title: batchId ? "结果" : "计划",
                        dataIndex: "action",
                        width: 90,
                        render: (action: AssetMigrationItem["action"]) => <Tag color={ACTION_COLORS[action]}>{migrationActionLabel(action)}</Tag>,
                    },
                    { title: "说明", dataIndex: "detail", ellipsis: true, render: (value?: string) => value || "—" },
                ]}
            />
            {conflicts ? (
                <Alert
                    type="warning"
                    showIcon
                    className="mt-4"
                    message="存在冲突的素材未覆盖云端"
                    description="冲突表示该素材之前已迁移过、之后本地内容又有变化。系统不会自动覆盖任何一端；如需保留新内容，可在云端手动编辑对应资产。"
                />
            ) : null}
        </Modal>
    );
}

function mergeRows(items: LocalMigrationSource[], results: AssetMigrationItem[]): MigrationRow[] {
    const sourceById = new Map(items.map((item) => [item.localId, item]));
    return results.map((result) => {
        const item = sourceById.get(result.localId);
        return { ...result, title: String(item?.content.title || "未命名素材"), assetType: item?.assetType || "other" };
    });
}
