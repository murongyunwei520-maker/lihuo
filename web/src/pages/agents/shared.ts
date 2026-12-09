/** 页面私有的格式化与通用片段 */
import { ServerApiError } from "@/services/api/lihuo-server";

/** 仙境背景很花，内容卡片需要更实的底（取主题变量，不写死颜色） */
export const cardStyle = { background: "var(--studio-glass-strong)" };

/** 内部以「分」记账，展示换算成元 */
export function money(cents: number): string {
    return `¥${(cents / 100).toFixed(2)}`;
}

/** 后端时间戳为秒 */
export function time(seconds: number | null): string {
    return seconds ? new Date(seconds * 1000).toLocaleString("zh-CN", { hour12: false }) : "—";
}

/** 写操作统一错误提示 */
export function errMsg(e: unknown): string {
    if (e instanceof ServerApiError) return e.message;
    return e instanceof Error ? e.message : String(e);
}

/** 把未知输入压成一行 JSON 供展示；空对象显示为 — */
export function jsonPreview(value: unknown): string {
    if (value === null || value === undefined) return "—";
    const text = JSON.stringify(value);
    return !text || text === "{}" ? "—" : text;
}
