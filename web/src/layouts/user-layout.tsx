import type { ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";

import { AgentPanel } from "@/components/agent/agent-panel";
import { StudioBackdrop } from "@/components/studio/studio-backdrop";
import { APP_BRAND } from "@/constant/app";
import { cn } from "@/lib/utils";
import { AppConfigModal } from "@/components/layout/app-config-modal";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { AppTopBar } from "@/components/layout/app-top-bar";
import { MobileNavDrawer } from "@/components/layout/mobile-nav-drawer";
import { useState } from "react";
import { Menu } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAuthStore } from "@/stores/use-auth-store";

export default function UserLayout({ children }: { children: ReactNode }) {
    const { pathname } = useLocation();
    const { t } = useTranslation();
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
    const authUser = useAuthStore((state) => state.user);
    // 画布项目页保留完整画布；其余用户页共用同一套侧栏、顶栏和仙境背景。
    const canvasProject = /^\/canvas\/[^/]+/.test(pathname);
    const hideChrome = canvasProject;
    const home = pathname === "/";
    const immersive = !canvasProject;

    return (
        <div className={cn("flex h-dvh overflow-hidden text-foreground", immersive ? "studio-shell" : "lihuo-aurora-bg bg-background", home && "studio-shell--home")}>
            {immersive ? <StudioBackdrop animated={!home} home={home} /> : null}
            {!hideChrome ? <AppSidebar /> : null}
            <div className="relative z-[1] flex min-w-0 flex-1 flex-col overflow-hidden">
                {authUser?.email && !authUser.emailVerified ? (
                    <div className="flex shrink-0 items-center justify-center gap-2 border-b border-amber-200/60 bg-amber-50/80 px-4 py-1.5 text-xs text-amber-800 dark:border-amber-400/20 dark:bg-amber-500/10 dark:text-amber-200">
                        <span>邮箱未验证，暂时无法通过邮件找回密码</span>
                        <Link to="/account" className="font-medium underline">
                            去验证
                        </Link>
                    </div>
                ) : null}
                {!hideChrome ? (
                    <div className="relative z-10 flex h-14 shrink-0 items-center">
                        <div className="studio-mobile-topbar relative z-20 flex shrink-0 items-center gap-1 pl-2 md:hidden">
                            <button
                                type="button"
                                className="studio-icon-button inline-flex size-8 shrink-0 items-center justify-center rounded-lg"
                                onClick={() => setMobileNavOpen(true)}
                                aria-label={t("topNav.openMenu")}
                                title={t("topNav.menu")}
                            >
                                <Menu className="size-5" />
                            </button>
                            <Link to="/" aria-label={APP_BRAND.name}><img className="size-7" src={APP_BRAND.logoUrl} alt="" /></Link>
                        </div>
                        <AppTopBar />
                    </div>
                ) : null}
                <div className={cn("min-h-0 flex-1 overflow-hidden", home ? "-mt-14" : !hideChrome && "studio-workspace-page")}>{children}</div>
            </div>
            <AgentPanel />
            <MobileNavDrawer open={mobileNavOpen} onClose={() => setMobileNavOpen(false)} />
            <AppConfigModal />
        </div>
    );
}
