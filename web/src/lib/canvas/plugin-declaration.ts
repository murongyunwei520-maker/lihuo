import { createElement, type ChangeEvent } from "react";
import type { CanvasNodeDefinition, CanvasPlugin } from "@/types/canvas-plugin";

function object(value: unknown, keys: string[]): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) {
        throw new Error("节点声明包含未知字段或格式无效");
    }
    return value as Record<string, unknown>;
}

function text(value: unknown): string {
    if (typeof value !== "string" || !value.trim()) throw new Error("节点声明缺少文本");
    return value;
}

export function parseCanvasDeclaration(source: string): CanvasPlugin {
    const spec = object(JSON.parse(source), ["sdk", "id", "name", "version", "nodes"]);
    const id = text(spec.id);
    if (spec.sdk !== 2 || !/^[a-z][a-z0-9-]*$/.test(id) || ["constructor", "prototype", "builtin", "lihuo"].includes(id)
        || !Array.isArray(spec.nodes) || !spec.nodes.length) throw new Error("无效的 SDK 2 节点声明");
    const types = new Set<string>();
    const nodes = spec.nodes.map((entry): CanvasNodeDefinition => {
        const node = object(entry, ["type", "title", "text", "editable"]);
        const type = text(node.type);
        const title = text(node.title);
        const content = text(node.text);
        if (!type.startsWith(id + ":") || !/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/.test(type) || types.has(type)
            || (node.editable !== undefined && typeof node.editable !== "boolean")) throw new Error("节点标识或可编辑设置无效");
        types.add(type);
        return {
            type, title, icon: null, defaultSize: { width: 340, height: 240 },
            Content: ({ ctx }) => createElement("p", null, typeof ctx.node.metadata?.content === "string" ? ctx.node.metadata.content : content),
            Panel: node.editable ? ({ ctx }) => createElement("textarea", {
                "aria-label": title,
                value: typeof ctx.node.metadata?.content === "string" ? ctx.node.metadata.content : content,
                onPointerDown: e => e.stopPropagation(),
                onChange: (e: ChangeEvent<HTMLTextAreaElement>) => ctx.updateMetadata({ content: e.currentTarget.value }),
            }) : undefined,
        };
    });
    return { id, name: text(spec.name), version: text(spec.version), nodes };
}
