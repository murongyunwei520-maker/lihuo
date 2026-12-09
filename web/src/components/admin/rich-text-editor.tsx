import { useState } from "react";
import { Input, Segmented } from "antd";
import { Streamdown } from "streamdown";

export interface RichTextEditorProps {
    value?: string;
    onChange?: (value: string) => void;
    placeholder?: string;
    rows?: number;
    disabled?: boolean;
}

/**
 * 轻量富文本：项目已有 streamdown（Markdown 渲染），不新增依赖。
 * 存储仍是 Markdown 原文，编辑 / 预览两个视图共用同一份 value。
 */
export function RichTextEditor({ value, onChange, placeholder, rows = 8, disabled }: RichTextEditorProps) {
    const [mode, setMode] = useState<"edit" | "preview">("edit");
    return (
        <div>
            <Segmented
                size="small"
                value={mode}
                onChange={(next) => setMode(next as "edit" | "preview")}
                options={[
                    { label: "编辑", value: "edit" },
                    { label: "预览", value: "preview" },
                ]}
                style={{ marginBottom: 8 }}
            />
            {mode === "edit" ? (
                <Input.TextArea
                    value={value ?? ""}
                    onChange={(event) => onChange?.(event.target.value)}
                    placeholder={placeholder ?? "支持 Markdown 语法"}
                    rows={rows}
                    disabled={disabled}
                />
            ) : (
                <div className="min-h-24 rounded-lg border border-stone-200 px-3 py-2 text-sm dark:border-stone-800">
                    {value ? <Streamdown>{value}</Streamdown> : <span className="opacity-60">暂无内容</span>}
                </div>
            )}
        </div>
    );
}
