import { useEffect, useState } from "react";
import { Bot, Clapperboard, Coins, Compass, FileText, Home, ImagePlus, Images, Maximize2, PanelLeftClose, PanelLeftOpen, Settings2, UserRound, UsersRound, Video, Workflow, type LucideIcon } from "lucide-react";
import { Tooltip } from "antd";
import { Link, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { cn } from "@/lib/utils";
import { APP_BRAND, storageKey } from "@/constant/app";
import { useAgentStore } from "@/stores/use-agent-store";

const SIDEBAR_EXPANDED_KEY = storageKey("sidebar_expanded");

export type SidebarItem = {
    key: string;
    icon: LucideIcon;
    to?: string;
    onClick?: () => void;
    active?: boolean;
};

/** 侧边栏与移动端抽屉共用的导航项，保证入口唯一 */
export function useSidebarItems(): SidebarItem[] {
    const { pathname } = useLocation();
    const panelOpen = useAgentStore((state) => state.panelOpen);
    const togglePanel = useAgentStore((state) => state.togglePanel);

    return [
        { key: "home", icon: Home, to: "/", active: pathname === "/" },
        { key: "canvas", icon: Maximize2, to: "/canvas", active: pathname.startsWith("/canvas") },
        { key: "agent", icon: Bot, onClick: togglePanel, active: panelOpen },
        { key: "discovery", icon: Compass, to: "/discovery", active: pathname.startsWith("/discovery") },
        { key: "cloud-agents", icon: Workflow, to: "/agents", active: pathname.startsWith("/agents") },
        { key: "image", icon: ImagePlus, to: "/image", active: pathname === "/image" },
        { key: "video", icon: Video, to: "/video", active: pathname === "/video" },
        { key: "drama", icon: Clapperboard, to: "/drama", active: pathname === "/drama" },
        { key: "doubao", icon: UsersRound, to: "/doubao", active: pathname === "/doubao" },
        { key: "prompts", icon: FileText, to: "/prompts", active: pathname === "/prompts" },
        { key: "assets", icon: Images, to: "/assets", active: pathname === "/assets" },
        { key: "points", icon: Coins, to: "/points", active: pathname === "/points" },
                { key: "account", icon: UserRound, to: "/account", active: pathname === "/account" },
        { key: "config", icon: Settings2, to: "/config", active: pathname === "/config" },
    ];
}

export function AppSidebar() {
    const { t } = useTranslation();
    const items = useSidebarItems();
    const { pathname } = useLocation();
    const [storedCollapsed, setStoredCollapsed] = useState(() => window.localStorage.getItem(SIDEBAR_EXPANDED_KEY) !== "1");
    // 短剧工坊自己有一套十步导航，横向空间更值钱：进入时自动收成图标栏。
    // 这里不写进全局偏好，避免把用户在其它页面的展开习惯改掉。
    const autoCollapse = pathname === "/drama";
    const [routeOverride, setRouteOverride] = useState<boolean | null>(null);
    const collapsed = autoCollapse ? (routeOverride ?? true) : storedCollapsed;

    useEffect(() => {
        window.localStorage.setItem(SIDEBAR_EXPANDED_KEY, storedCollapsed ? "0" : "1");
    }, [storedCollapsed]);

    // 离开自动收起的路由后忘掉本次的临时展开，下次进入仍然自动收起。
    useEffect(() => {
        if (!autoCollapse) setRouteOverride(null);
    }, [autoCollapse]);

    const toggleCollapsed = () => {
        if (autoCollapse) setRouteOverride(!collapsed);
        else setStoredCollapsed(!collapsed);
    };

    return (
        <aside
            className={cn(
                "studio-app-sidebar relative z-20 hidden h-full shrink-0 flex-col py-3 transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] md:flex",
                collapsed ? "w-[68px]" : "w-[212px]",
            )}
        >
            <Link to="/" className="mb-3 flex w-[68px] shrink-0 justify-center" aria-label={APP_BRAND.name}>
                <img className="size-[30px]" src={APP_BRAND.logoUrl} alt="" />
            </Link>

            <nav className="thin-scrollbar min-h-0 flex-1 space-y-1 overflow-y-auto px-3.5">
                {items.map((item) => {
                    const Icon = item.icon;
                    const label = t(`navigation.${item.key}`);
                    const className = cn(
                        "studio-nav-item group relative flex h-9 w-full items-center gap-2.5 rounded-lg text-sm transition-all duration-200",
                        collapsed ? "justify-center px-0" : "px-3",
                        item.active && "is-active",
                    );
                    const inner = (
                        <>
                            <Icon className="size-4 shrink-0" />
                            {!collapsed ? <span className="truncate">{label}</span> : null}
                        </>
                    );
                    const tooltipTitle = collapsed ? label : "";
                    const node = item.to ? (
                        <Link key={item.key} to={item.to} className={className} aria-label={collapsed ? label : undefined} aria-current={item.active ? "page" : undefined}>
                            {inner}
                        </Link>
                    ) : (
                        <button key={item.key} type="button" className={className} onClick={item.onClick} aria-label={collapsed ? label : undefined} aria-pressed={item.active}>
                            {inner}
                        </button>
                    );
                    return tooltipTitle ? (
                        <Tooltip key={item.key} title={tooltipTitle} placement="right" mouseEnterDelay={0.15}>
                            {node}
                        </Tooltip>
                    ) : (
                        node
                    );
                })}
            </nav>

            <button
                type="button"
                onClick={toggleCollapsed}
                className={cn(
                    "mx-2.5 mt-3 flex h-9 items-center gap-2 rounded-lg text-[12px] text-stone-400 transition hover:bg-black/[0.04] hover:text-stone-700 dark:text-stone-500 dark:hover:bg-white/[0.06] dark:hover:text-stone-200",
                    collapsed ? "justify-center" : "px-3",
                )}
                aria-label={collapsed ? t("topNav.expandSidebar") : t("topNav.collapseSidebar")}
                title={autoCollapse && collapsed ? "展开导航（短剧工坊默认收起）" : collapsed ? t("topNav.expandSidebar") : t("topNav.collapseSidebar")}
            >
                {collapsed ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
                {!collapsed ? <span>{t("topNav.collapseSidebar")}</span> : null}
            </button>
        </aside>
    );
}
