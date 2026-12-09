import { APP_BRAND } from "@/constant/app";
import { useTranslation } from "react-i18next";
import { useEffect, useState } from "react";
import { Navigate, Outlet, useLocation, useNavigate } from "react-router-dom";
import {
    Avatar,
    Button,
    ConfigProvider,
    Dropdown,
    Layout,
    Menu,
    Result,
    Spin,
    theme as antdTheme,
} from "antd";
import { Boxes, Coins, FileText, Gauge, LayoutDashboard, LogOut, Network, Settings, ShieldCheck, Users, Wallet, Crown, Sparkles, CreditCard, Receipt, RotateCcw } from "lucide-react";

import { getAntThemeConfig } from "@/lib/app-theme";
import { logout, me, ServerApiError, type SessionUser } from "@/services/api/lihuo-server";

/**
 * 离火管理中心 · 独立布局
 * ------------------------------------------------------------
 * 依据 design-system/components/admin-console.md：
 *   - /admin/* 独立 Router 分支与 Layout，不套 UserLayout
 *   - 明色优先；侧栏 240、顶栏 56、内容区 padding 24
 *   - 只共享 app-theme.ts 的色彩与字体令牌，不共享布局组件
 *
 * 安全：会话校验只是为了体验（未登录跳转、非管理员显示 403）。
 * 真正的权限在后端 requireAdmin —— 前端隐藏不能作为安全边界。
 */

const NAV = [
    { key: "/admin", icon: <LayoutDashboard size={16} />, labelKey: "adminUi.overview" },
    { key: "/admin/channels", icon: <Network size={16} />, labelKey: "adminUi.channels" },
    { key: "/admin/provider-governance", icon: <ShieldCheck size={16} />, labelKey: "adminUi.providers" },
    { key: "/admin/usage-reviews", icon: <Wallet size={16} />, labelKey: "adminUi.usage" },
    { key: "/admin/models", icon: <Boxes size={16} />, labelKey: "adminUi.models" },
    { key: "/admin/users", icon: <Users size={16} />, label: "用户中心" },
    { key: "/admin/points", icon: <Coins size={16} />, labelKey: "adminUi.points" },
    { key: "/admin/quotas", icon: <Gauge size={16} />, labelKey: "adminUi.quotas" },
    { key: "/admin/membership", icon: <Crown size={16} />, label: "会员管理" },
    { key: "/admin/discovery", icon: <Sparkles size={16} />, label: "案例审核" },
    { key: "/admin/logs", icon: <FileText size={16} />, labelKey: "adminUi.audit" },
    { key: "/admin/settings", icon: <Settings size={16} />, labelKey: "adminUi.settings" },
] as const;
const COMMERCIAL = [
    { key: "/admin/payment-channels", icon: <CreditCard size={16} />, label: "支付渠道管理" },
    { key: "/admin/point-orders", icon: <Coins size={16} />, label: "积分充值订单" },
    { key: "/admin/membership-orders", icon: <Crown size={16} />, label: "会员购买订单" },
    { key: "/admin/refunds", icon: <RotateCcw size={16} />, label: "退款管理" },
    { key: "/admin/finance", icon: <Receipt size={16} />, label: "财务流水与收入统计" },
];

type GuardState =
    | { status: "loading" }
    | { status: "guest" }
    | { status: "error"; message: string }
    | { status: "denied"; user: SessionUser }
    | { status: "ok"; user: SessionUser };

function AdminGuard() {
    const { t } = useTranslation();
    const [state, setState] = useState<GuardState>({ status: "loading" });
    const location = useLocation();
    const [retry, setRetry] = useState(0);

    useEffect(() => {
        let alive = true;
        me()
            .then((u) => {
                if (!alive) return;
                setState(u.role === "admin" ? { status: "ok", user: u } : { status: "denied", user: u });
            })
            .catch((error: unknown) => {
                if (!alive) return;
                if (error instanceof ServerApiError && error.status === 401) setState({ status: "guest" });
                else setState({ status: "error", message: error instanceof ServerApiError && error.status === 429 ? "请求过多，请稍后重试" : "请检查业务服务后重试" });
            });
        return () => {
            alive = false;
        };
    }, [retry]);

    if (state.status === "loading") {
        return (
            <div style={{ minHeight: "100vh", display: "grid", placeItems: "center" }}>
                <Spin tip="正在校验会话" />
            </div>
        );
    }
    if (state.status === "guest") {
        return <Navigate to={`/login?next=${encodeURIComponent(location.pathname)}`} replace />;
    }
    if (state.status === "error") return <Result status="error" title="暂时无法校验会话" subTitle={state.message}
        extra={<Button onClick={() => { setState({ status: "loading" }); setRetry((value) => value + 1); }}>重试</Button>} />;
    if (state.status === "denied") {
        return (
            <Result
                status="403"
                title="没有管理员权限"
                subTitle={`账号 ${state.user.username} 是普通用户，无法进入${t("adminUi.title")}。`}
                extra={
                    <Button href="/">返回画布</Button>
                }
            />
        );
    }
    return <AdminFrame user={state.user} />;
}

function AdminFrame({ user }: { user: SessionUser }) {
    const { t } = useTranslation();
    const navLabel = (item: (typeof NAV)[number]) => "labelKey" in item ? t(item.labelKey!) : item.label;
    const { token } = antdTheme.useToken();
    const navigate = useNavigate();
    const location = useLocation();
    const [collapsed, setCollapsed] = useState(false);

    const selected = location.pathname.replace(/\/$/, "");
    const commercial = COMMERCIAL.find((n) => n.key === selected);
    const currentLabel = commercial?.label ?? navLabel(NAV.find((n) => n.key === selected) ?? NAV[0]);
    const menu = NAV.map((n) => ({ key: n.key, icon: n.icon, label: navLabel(n) }));

    const onLogout = async () => {
        try {
            await logout();
        } catch {
            /* 会话可能已过期，仍回到登录页 */
        }
        navigate("/login", { replace: true });
    };

    return (
        <Layout style={{ minHeight: "100vh" }}>
            <Layout.Sider
                width={240}
                breakpoint="xl"
                collapsedWidth={56}
                collapsed={collapsed}
                onBreakpoint={setCollapsed}
                theme="light"
                style={{
                    background: token.colorBgContainer,
                    borderRight: `1px solid ${token.colorBorderSecondary}`,
                    display: "flex",
                    flexDirection: "column",
                }}
            >
                <div
                    style={{
                        height: 56,
                        flex: "0 0 auto",
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        padding: "0 16px",
                        borderBottom: `1px solid ${token.colorBorderSecondary}`,
                    }}
                >
                    <img src={APP_BRAND.logoUrl} alt="" width={26} height={26} />
                    {!collapsed && <div>
                        <div style={{ fontSize: 14, fontWeight: 600, lineHeight: 1.2 }}>{APP_BRAND.name}</div>
                        <div style={{ fontSize: 10, color: token.colorTextTertiary, letterSpacing: ".1em" }}>
                            管理中心
                        </div>
                    </div>}
                </div>

                <Menu
                    mode="inline"
                    selectedKeys={[selected]}
                    defaultOpenKeys={commercial ? ["commerce"] : []}
                    items={[...menu.slice(0, -2), { key: "commerce", icon: <Wallet size={16} />, label: "商业化管理", children: COMMERCIAL }, ...menu.slice(-2)]}
                    onClick={({ key }) => navigate(key)}
                    style={{ borderInlineEnd: "none", marginTop: 8, flex: "1 1 auto" }}
                />

                {!collapsed && <div
                    style={{
                        flex: "0 0 auto",
                        padding: 16,
                        fontSize: 11,
                        color: token.colorTextTertiary,
                        borderTop: `1px solid ${token.colorBorderSecondary}`,
                    }}
                >
                    会话已校验
                </div>}
            </Layout.Sider>

            <Layout style={{ minWidth: 0 }}>
                <Layout.Header
                    style={{
                        height: 56,
                        padding: "0 24px",
                        background: token.colorBgContainer,
                        borderBottom: `1px solid ${token.colorBorderSecondary}`,
                        display: "flex",
                        alignItems: "center",
                        gap: 16,
                        lineHeight: "normal",
                    }}
                >
                    <span style={{ fontSize: 13, color: token.colorTextTertiary }}>
                        {t("adminUi.title")} / <b style={{ color: token.colorText, fontWeight: 500 }}>{currentLabel}</b>
                    </span>
                    <div style={{ flex: 1 }} />
                    <Dropdown
                        menu={{
                            items: [{ key: "logout", icon: <LogOut size={14} />, label: "退出登录" }],
                            onClick: onLogout,
                        }}
                    >
                        <Button type="text">
                            <Avatar size={24} style={{ background: token.colorPrimary, fontSize: 12 }}>
                                {user.username.slice(0, 1).toUpperCase()}
                            </Avatar>
                            <span style={{ marginLeft: 8 }}>{user.username}</span>
                        </Button>
                    </Dropdown>
                </Layout.Header>

                <Layout.Content style={{ padding: collapsed ? 16 : 24, background: token.colorBgLayout, overflow: "auto" }}>
                    <Outlet />
                </Layout.Content>
            </Layout>
        </Layout>
    );
}

export default function AdminLayout() {
    // 后台明色优先：局部覆盖，不改全局 AppProviders（否则会把画布一起切走）
    return (
        <ConfigProvider theme={getAntThemeConfig(false)}>
            <AdminGuard />
        </ConfigProvider>
    );
}
