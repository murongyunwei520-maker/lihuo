import { definePlugin, useEffect, useRef } from "@infinite-canvas/plugin-sdk";
import type { CanvasNodeContentProps } from "@infinite-canvas/plugin-sdk";
import DOMPurify from "dompurify";
import { marked } from "marked";
import css from "./styles.css";

function MarkdownPreview({ ctx }: CanvasNodeContentProps) {
    const ref = useRef<HTMLDivElement>(null);
    const source = ctx.node.metadata?.content;
    useEffect(() => {
        const markdown = typeof source === "string" && source ? source : "*选中节点,点上方工具条的 ✎ 编辑 Markdown*";
        const fragment = DOMPurify.sanitize(marked.parse(markdown, { async: false }), {
            RETURN_DOM_FRAGMENT: true,
            ALLOWED_TAGS: ["p", "br", "hr", "strong", "em", "del", "blockquote", "pre", "code", "ul", "ol", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td", "a", "img", "input"],
            ALLOWED_ATTR: ["href", "src", "alt", "title", "start", "align", "type", "checked", "disabled"],
            ALLOW_DATA_ATTR: false,
            ALLOW_ARIA_ATTR: false,
        });
        for (const img of fragment.querySelectorAll("img")) img.referrerPolicy = "no-referrer";
        for (const input of fragment.querySelectorAll("input")) {
            if (input.type === "checkbox") input.disabled = true;
            else input.remove();
        }
        ref.current?.replaceChildren(fragment);
    }, [source]);

    return <div ref={ref} className="cnv-md" data-canvas-no-zoom onWheel={(e) => e.stopPropagation()} style={{ height: "100%", width: "100%", color: ctx.theme.node.text }} />;
}

function MarkdownEditor({ ctx }: CanvasNodeContentProps) {
    const content = ctx.node.metadata?.content;
    const value = typeof content === "string" ? content : "";
    return (
        <textarea
            autoFocus
            value={value}
            placeholder="# 输入 Markdown"
            onChange={(e) => ctx.updateMetadata({ content: e.target.value })}
            onMouseDown={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
            style={{ height: "100%", width: "100%", resize: "none", background: ctx.theme.node.fill, borderRadius: 16, boxSizing: "border-box", padding: 16, fontFamily: "monospace", fontSize: 14, outline: "none", border: "none", color: ctx.theme.node.text }}
        />
    );
}

function MarkdownContent({ ctx }: CanvasNodeContentProps) {
    return ctx.node.metadata?.editing ? <MarkdownEditor ctx={ctx} /> : <MarkdownPreview ctx={ctx} />;
}

export default definePlugin({
    id: "markdown",
    name: "Markdown 节点",
    version: "1.1.1",
    description: "在画布中编辑与渲染 Markdown",
    css,
    nodes: [
        {
            type: "markdown:doc",
            title: "Markdown",
            icon: "📝",
            description: "编辑与渲染 Markdown",
            defaultSize: { width: 360, height: 300 },
            defaultMetadata: { content: "" },
            minimapColor: "#6366f1",
            hidePanel: true, // 纯展示/编辑节点:不弹出下方生图面板
            // 宿主统一提供「交互 ⇄ 移动」开关;编辑态强制可交互并隐藏该开关
            interactionToggle: true,
            forceInteractive: (node) => Boolean(node.metadata?.editing),
            resource: (node) => ({ kind: "text", text: node.metadata?.content }),
            Content: MarkdownContent,
            // 仅保留「编辑/预览」开关(状态存 metadata.editing);交互/移动 由宿主自动注入
            toolbar: (ctx) => {
                const editing = Boolean(ctx.node.metadata?.editing);
                return [
                    {
                        id: "md-toggle-edit",
                        title: editing ? "预览渲染结果" : "编辑 Markdown 源码",
                        label: editing ? "预览" : "编辑",
                        icon: editing ? "👁" : "✎",
                        active: editing,
                        onClick: () => ctx.updateMetadata({ editing: !editing }),
                    },
                ];
            },
        },
    ],
});
