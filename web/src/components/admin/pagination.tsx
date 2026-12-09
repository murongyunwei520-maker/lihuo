import { Pagination as AntdPagination } from "antd";

export interface PaginationProps {
    page: number;
    pageSize: number;
    total: number;
    onChange: (page: number, pageSize: number) => void;
    showSizeChanger?: boolean;
    disabled?: boolean;
    hideOnSinglePage?: boolean;
}

/** 非 Table 场景的分页薄封装：中文总量文案，行为与 antd Pagination 一致。 */
export function Pagination({ page, pageSize, total, onChange, showSizeChanger = false, disabled, hideOnSinglePage }: PaginationProps) {
    return (
        <AntdPagination
            current={page}
            pageSize={pageSize}
            total={total}
            onChange={onChange}
            showSizeChanger={showSizeChanger}
            disabled={disabled}
            hideOnSinglePage={hideOnSinglePage}
            showTotal={(count, range) => (range ? `共 ${count} 条 · 第 ${range[0]}-${range[1]} 条` : `共 ${count} 条`)}
        />
    );
}
