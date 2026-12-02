import type { ReactNode } from "react";

/** 管理后台列表的列定义；`render` 拿到整行，避免每页各写一套取值逻辑。 */
export interface CrudColumn<T> {
    key: string;
    title: string;
    width?: number;
    align?: "left" | "center" | "right";
    render?: (row: T) => ReactNode;
}

export interface CrudQuery {
    page: number;
    limit: number;
    keyword: string;
    [key: string]: unknown;
}

export interface CrudResult<T> {
    items: T[];
    total: number;
}

/** 列表数据源：签名由页面注入，组件本身不关心走哪个接口。 */
export type CrudFetcher<T> = (query: CrudQuery) => Promise<CrudResult<T>>;
