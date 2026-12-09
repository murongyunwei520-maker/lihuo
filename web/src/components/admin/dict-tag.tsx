import type { ReactNode } from "react";
import { Tag } from "antd";

/** 字典项：label 为展示文案，color 用 antd Tag 预设色或 CSS 色值 */
export interface DictEntry {
    label: ReactNode;
    color?: string;
}

/** 字典值 → 展示信息的映射，键为 String(value) */
export type DictMap = Record<string, DictEntry>;

export interface DictTagProps {
    value: string | number | boolean | null | undefined;
    dict: DictMap;
    /** 字典外的值如何展示；默认显示破折号 */
    unknownText?: ReactNode;
}

/** 把字典值渲染成中性 Tag；未知值不猜测语义，直接显示原值占位。 */
export function DictTag({ value, dict, unknownText = "—" }: DictTagProps) {
    const entry = value === null || value === undefined ? undefined : dict[String(value)];
    if (!entry) return <Tag>{unknownText}</Tag>;
    return <Tag color={entry.color}>{entry.label}</Tag>;
}
