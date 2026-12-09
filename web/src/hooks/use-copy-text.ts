import { App } from "antd";
import copy from "copy-to-clipboard";
import { useCallback, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";

/**
 * 复制的统一入口。移植自上游 `use-copy-text.ts`（infinite-canvas @ a848b46），保留离火 antd message 与 i18n，
 * 只补上"复制失败要提示、组件卸载后不再弹提示"两点：原先 `copy()` 的返回值被丢弃，浏览器拒绝写剪贴板时仍提示成功。
 */
export function useCopyText() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const alive = useRef(true);

    useLayoutEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);

    return useCallback(
        async (value: string, successText = t("common.copied")) => {
            let copied = false;
            try {
                // copy-to-clipboard v4 返回 Promise<boolean>；不 await 就永远拿不到真实结果，提示会假成功。
                copied = await copy(String(value ?? ""));
            } catch {
                copied = false;
            }
            if (!alive.current) return copied;
            if (copied) message.success(successText);
            else message.error(t("common.copyFailed"));
            return copied;
        },
        [message, t],
    );
}
