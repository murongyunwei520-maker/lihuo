import type { ReactNode } from "react";
import { Form, Input, InputNumber, Select, Switch, type FormInstance } from "antd";
import type { Rule } from "antd/es/form";

/**
 * 按 schema 渲染单列 / 栅格表单。
 * Form 实例由页面持有：提交、校验、回填仍走页面原有逻辑，组件只负责字段渲染。
 */
export type FormFieldValue = string | number | boolean | null | undefined;

export interface FormSelectOption {
    value: string | number;
    label: ReactNode;
    disabled?: boolean;
}

interface FieldBase {
    name: string;
    label: ReactNode;
    defaultValue?: FormFieldValue;
    rules?: Rule[];
    extra?: ReactNode;
    placeholder?: string;
    disabled?: boolean;
    /** 24 栅格占比；缺省时按 columns 平分 */
    span?: number;
}

export type FormField =
    | (FieldBase & { type: "text"; maxLength?: number; password?: boolean })
    | (FieldBase & { type: "textarea"; rows?: number; maxLength?: number; showCount?: boolean })
    | (FieldBase & { type: "number"; min?: number; max?: number; step?: number; precision?: number; addonBefore?: ReactNode })
    | (FieldBase & { type: "select"; options: FormSelectOption[]; allowClear?: boolean; showSearch?: boolean })
    | (FieldBase & { type: "switch" })
    | (FieldBase & { type: "json"; rows?: number; objectOnly?: boolean });

export interface FormRendererProps<V extends object = Record<string, FormFieldValue>> {
    form: FormInstance<V>;
    fields: FormField[];
    initialValues?: Partial<V>;
    onFinish?: (values: V) => void;
    /** 字段变化回调：返回变更项与当前全部值 */
    onChange?: (changed: Partial<V>, values: Partial<V>) => void;
    columns?: 1 | 2 | 3;
    requiredMark?: boolean;
}

function renderControl(field: FormField): ReactNode {
    switch (field.type) {
        case "text":
            return field.password ? (
                <Input.Password autoComplete="new-password" maxLength={field.maxLength} placeholder={field.placeholder} disabled={field.disabled} />
            ) : (
                <Input autoComplete="off" maxLength={field.maxLength} placeholder={field.placeholder} disabled={field.disabled} />
            );
        case "textarea":
            return (
                <Input.TextArea
                    rows={field.rows ?? 3}
                    maxLength={field.maxLength}
                    showCount={field.showCount}
                    placeholder={field.placeholder}
                    disabled={field.disabled}
                />
            );
        case "number":
            return (
                <InputNumber
                    min={field.min}
                    max={field.max}
                    step={field.step}
                    precision={field.precision}
                    addonBefore={field.addonBefore}
                    placeholder={field.placeholder}
                    disabled={field.disabled}
                    style={{ width: "100%" }}
                />
            );
        case "select":
            return (
                <Select
                    options={field.options}
                    allowClear={field.allowClear}
                    showSearch={field.showSearch}
                    optionFilterProp={field.showSearch ? "label" : undefined}
                    disabled={field.disabled}
                    style={{ width: "100%" }}
                />
            );
        case "switch":
            return <Switch disabled={field.disabled} />;
        case "json":
            return (
                <Input.TextArea
                    rows={field.rows ?? 2}
                    spellCheck={false}
                    placeholder={field.placeholder ?? "{}"}
                    disabled={field.disabled}
                />
            );
    }
}

export function FormRenderer<V extends object = Record<string, FormFieldValue>>({
    form,
    fields,
    initialValues,
    onFinish,
    onChange,
    columns = 1,
    requiredMark,
}: FormRendererProps<V>) {
    const defaults: Record<string, FormFieldValue> = {};
    for (const field of fields) {
        if (field.defaultValue !== undefined) defaults[field.name] = field.defaultValue;
    }

    return (
        <Form<V>
            form={form}
            layout="vertical"
            requiredMark={requiredMark}
            initialValues={{ ...defaults, ...initialValues } as Partial<V>}
            onFinish={onFinish}
            onValuesChange={(changed, values) => onChange?.(changed, values)}
        >
            <div style={{ display: "grid", gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, columnGap: 16 }}>
                {fields.map((field) => {
                    const rules = field.type === "json" ? [...(field.rules ?? []), jsonRule(field)] : field.rules;
                    return (
                        <Form.Item
                            key={field.name}
                            name={field.name}
                            label={field.label}
                            rules={rules}
                            extra={field.extra}
                            valuePropName={field.type === "switch" ? "checked" : "value"}
                            style={{ gridColumn: `span ${field.span ?? 24 / columns}` }}
                        >
                            {renderControl(field)}
                        </Form.Item>
                    );
                })}
            </div>
        </Form>
    );
}

function jsonRule(field: Extract<FormField, { type: "json" }>): Rule {
    return {
        validator: (_rule, value) => {
            if (value === undefined || value === null || String(value).trim() === "") return Promise.resolve();
            try {
                const parsed: unknown = JSON.parse(String(value));
                if (field.objectOnly && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
                    return Promise.reject(new Error("必须是 JSON 对象"));
                }
                return Promise.resolve();
            } catch {
                return Promise.reject(new Error("不是合法 JSON"));
            }
        },
    };
}
