import { APP_BRAND } from "@/constant/app";
import type { ReactNode } from "react";
import { ConfigProvider, theme as antdTheme, Typography } from "antd";

import { getAntThemeConfig } from "@/lib/app-theme";

/**
 * 登录类页面的统一外壳：品牌头 + 居中卡片 + AGPL 署名。
 * 登录 / 注册 / 忘记密码 / 重置密码共用，避免四份重复样式。
 */
type AuthShellProps = { title: string; description?: string; onBack?: () => void; backLabel?: string; children: ReactNode };

export function AuthShell(props: AuthShellProps) {
    return (
        <ConfigProvider theme={getAntThemeConfig(false)}>
            <AuthCard {...props} />
        </ConfigProvider>
    );
}

function AuthCard({ title, description, onBack, backLabel = "返回", children }: AuthShellProps) {
    const { token } = antdTheme.useToken();

    return (
        <div
            style={{
                minHeight: "100vh",
                display: "grid",
                placeItems: "center",
                padding: 24,
                background: token.colorBgLayout,
                color: token.colorText,
            }}
        >
            <div
                style={{
                    width: 400,
                    maxWidth: "100%",
                    padding: 32,
                    background: token.colorBgContainer,
                    border: `1px solid ${token.colorBorderSecondary}`,
                    borderRadius: token.borderRadiusLG,
                }}
            >
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 28 }}>
                    <img src={APP_BRAND.logoUrl} alt="" width={32} height={32} />
                    <span style={{ fontSize: 16, fontWeight: 600 }}>{APP_BRAND.name}</span>
                    {onBack && <button type="button" onClick={onBack} className="ml-auto cursor-pointer text-sm" style={{ color: token.colorLink }}>← {backLabel}</button>}
                </div>

                <Typography.Title level={4} style={{ margin: description ? "0 0 4px" : "0 0 24px", fontWeight: 500 }}>
                    {title}
                </Typography.Title>
                {description && <Typography.Paragraph type="secondary" style={{ fontSize: 13, margin: "0 0 24px" }}>
                    {description}
                </Typography.Paragraph>}

                {children}

                {/* AGPLv3 §7(b)(c)：保守保留署名与来源链接，落地位置待合规报告确认 */}
                {!onBack && <div style={{ marginTop: 24, fontSize: 11, lineHeight: 1.7, color: token.colorTextTertiary }}>
                    Frontend design and development by New API contributors.{" "}
                    <a href="https://github.com/QuantumNous/new-api" target="_blank" rel="noreferrer" style={{ color: token.colorPrimary }}>
                        github.com/QuantumNous/new-api
                    </a>
                </div>}
            </div>
        </div>
    );
}
