import { useState, type ReactNode } from "react";
import { Button, Input, Space } from "antd";
import { RotateCcw, Search } from "lucide-react";

export type SearchValues = Record<string, string | number | boolean | undefined>;

export interface SearchBarProps {
    /** 受控值；不传则组件内部维护草稿值 */
    value?: SearchValues;
    defaultValue?: SearchValues;
    onChange?: (values: SearchValues) => void;
    /** 点击搜索 / 回车（live 模式下每次修改都触发） */
    onSearch?: (values: SearchValues) => void;
    onReset?: (values: SearchValues) => void;
    placeholder?: string;
    /** 关键词字段名，默认 keyword */
    keywordKey?: string;
    /** 筛选器插槽，例如状态 / 时间范围 Select */
    filters?: ReactNode;
    extra?: ReactNode;
    loading?: boolean;
    /** 实时模式：输入即搜索，隐藏搜索与重置按钮 */
    live?: boolean;
    className?: string;
}

/** 关键词 + 筛选器 + 搜索/重置；支持受控与非受控两种用法。 */
export function SearchBar({
    value,
    defaultValue,
    onChange,
    onSearch,
    onReset,
    placeholder = "搜索",
    keywordKey = "keyword",
    filters,
    extra,
    loading,
    live,
    className,
}: SearchBarProps) {
    const [inner, setInner] = useState<SearchValues>(() => defaultValue ?? {});
    const values = value ?? inner;
    const keyword = values[keywordKey];

    const update = (key: string, next: SearchValues[string]) => {
        const merged = { ...values, [key]: next };
        if (value === undefined) setInner(merged);
        onChange?.(merged);
        if (live) onSearch?.(merged);
    };

    const reset = () => {
        const next = { ...(defaultValue ?? {}) };
        if (value === undefined) setInner(next);
        onChange?.(next);
        onSearch?.(next);
        onReset?.(next);
    };

    return (
        <Space wrap className={className}>
            <Input
                allowClear
                prefix={<Search className="size-4 opacity-50" />}
                placeholder={placeholder}
                value={keyword === undefined || keyword === null ? "" : String(keyword)}
                onChange={(event) => update(keywordKey, event.target.value)}
                onPressEnter={() => onSearch?.(values)}
                className="w-56"
            />
            {filters}
            {!live ? (
                <Button type="primary" icon={<Search className="size-4" />} loading={loading} onClick={() => onSearch?.(values)}>
                    搜索
                </Button>
            ) : null}
            {!live ? (
                <Button icon={<RotateCcw className="size-4" />} onClick={reset}>
                    重置
                </Button>
            ) : null}
            {extra}
        </Space>
    );
}
