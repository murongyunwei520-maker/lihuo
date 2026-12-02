import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { App, Button, Empty, Input, Space, Table, type TableProps } from "antd";
import { RefreshCw, Search } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { CrudColumn, CrudFetcher, CrudQuery } from "./types";

/**
 * 通用列表页骨架（搜索 + 工具栏 + 表格 + 分页 + 刷新 + 错误提示）。
 *
 * 来源说明：结构参照 AID Studio 的 `CrudPage`（MIT），但它依赖 RuoYi 的 `useDict` / `hasPermi` /
 * `parseTime`，无法直接复制，因此按离火主题与 i18n 重写为泛型组件；不引入任何 RuoYi 运行时。
 *
 * 只负责"取数 → 渲染 → 翻页"，不内置增删改弹窗：不同页面的表单差异太大，硬塞会变成猜需求。
 */
export function CrudPage<T extends Record<string, unknown>>({
    title,
    columns,
    fetch,
    rowKey,
    searchPlaceholder,
    toolbar,
    pageSize = 20,
}: {
    title?: ReactNode;
    columns: CrudColumn<T>[];
    fetch: CrudFetcher<T>;
    rowKey: (row: T) => string;
    searchPlaceholder?: string;
    toolbar?: ReactNode;
    pageSize?: number;
}) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [items, setItems] = useState<T[]>([]);
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(1);
    const [keyword, setKeyword] = useState("");
    const [loading, setLoading] = useState(false);
    // 只认最后一次请求的结果，避免快速翻页时旧响应覆盖新页
    const seq = useRef(0);

    const load = useCallback(
        async (nextPage: number, nextKeyword: string) => {
            const current = ++seq.current;
            setLoading(true);
            try {
                const result = await fetch({ page: nextPage, limit: pageSize, keyword: nextKeyword });
                if (current !== seq.current) return;
                setItems(result.items);
                setTotal(result.total);
            } catch (error) {
                if (current !== seq.current) return;
                message.error((error as Error).message);
                setItems([]);
                setTotal(0);
            } finally {
                if (current === seq.current) setLoading(false);
            }
        },
        [fetch, message, pageSize],
    );

    useEffect(() => {
        void load(page, keyword);
    }, [load, page, keyword]);

    const tableColumns = useMemo<TableProps<T>["columns"]>(
        () =>
            columns.map((column) => ({
                key: column.key,
                dataIndex: column.key,
                title: column.title,
                width: column.width,
                align: column.align,
                render: column.render ? (_: unknown, row: T) => column.render!(row) : undefined,
            })),
        [columns],
    );

    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-base font-medium text-stone-900 dark:text-stone-100">{title}</div>
                <Space>
                    <Input
                        allowClear
                        prefix={<Search className="size-4 opacity-50" />}
                        placeholder={searchPlaceholder ?? t("crud.search")}
                        value={keyword}
                        onChange={(event) => {
                            setKeyword(event.target.value);
                            setPage(1);
                        }}
                        className="w-56"
                    />
                    <Button icon={<RefreshCw className="size-4" />} onClick={() => void load(page, keyword)} loading={loading}>
                        {t("crud.refresh")}
                    </Button>
                    {toolbar}
                </Space>
            </div>
            <Table<T>
                size="small"
                rowKey={rowKey}
                loading={loading}
                columns={tableColumns}
                dataSource={items}
                locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("crud.empty")} /> }}
                pagination={{
                    current: page,
                    pageSize,
                    total,
                    showSizeChanger: false,
                    onChange: setPage,
                    showTotal: (count) => t("crud.total", { count }),
                }}
            />
        </div>
    );
}
