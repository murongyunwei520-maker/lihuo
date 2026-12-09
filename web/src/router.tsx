import { createBrowserRouter, Navigate, Outlet } from "react-router-dom";

import { AnalyticsTracker } from "@/components/layout/analytics-tracker";
import AccountPage from "@/pages/account";
import AdminLayout from "@/layouts/admin-layout";
import UserLayout from "@/layouts/user-layout";
import AdminLogsPage from "@/pages/admin/logs";
import AdminModelsPage from "@/pages/admin/models";
import AdminChannelsPage from "@/pages/admin/channels";
import AdminPointsPage from "@/pages/admin/points";
import AdminProviderGovernancePage from "@/pages/admin/provider-governance";
import AdminUsageReviewsPage from "@/pages/admin/usage-reviews";
import AdminQuotasPage from "@/pages/admin/quotas";
import AdminOverviewPage from "@/pages/admin/overview";
import AdminSettingsPage from "@/pages/admin/settings";
import AdminUsersPage from "@/pages/admin/users";
import DiscoveryPage from "@/pages/discovery";
import DiscoveryDetailPage from "@/pages/discovery/detail";
import AgentsPage from "@/pages/agents";
import AgentRunDetailPage from "@/pages/agents/run-detail";
import AdminMembershipPage from "@/pages/admin/membership";
import AdminDiscoveryPage from "@/pages/admin/discovery";
import PaymentChannelPage from "@/pages/admin/commerce/payment";
import CommercialOrdersPage from "@/pages/admin/commerce/orders";
import CommerceFinancePage from "@/pages/admin/commerce/finance";
import AssetsPage from "@/pages/assets";
import CanvasPage from "@/pages/canvas";
import CanvasProjectPage from "@/pages/canvas/project";
import ConfigPage from "@/pages/config";
import PointsPage from "@/pages/points";
import MembershipPage from "@/pages/membership";
import ForgotPasswordPage from "@/pages/forgot-password";
import DoubaoAccountPage from "@/pages/doubao";
import DramaPage from "@/pages/drama";
import HomePage from "@/pages/home";
import ImagePage from "@/pages/image";
import AdminRecoveryPage from "@/pages/login/admin-recovery";
import LoginPage from "@/pages/login";
import ResetPasswordPage from "@/pages/reset-password";
import VerifyEmailPage from "@/pages/verify-email";
import NotFound from "@/pages/not-found";
import PromptsPage from "@/pages/prompts";
import ServerCheckPage from "@/pages/server-check";
import VideoPage from "@/pages/video";

export const router = createBrowserRouter([
    {
        element: (
            <UserLayout>
                <AnalyticsTracker />
                <Outlet />
            </UserLayout>
        ),
        children: [
            { path: "/", element: <HomePage /> },
            { path: "/image", element: <ImagePage /> },
            { path: "/video", element: <VideoPage /> },
            { path: "/director", element: <Navigate to="/canvas" replace /> },
            { path: "/doubao", element: <DoubaoAccountPage /> },
            { path: "/assets", element: <AssetsPage /> },
            { path: "/discovery", element: <DiscoveryPage /> },
            { path: "/discovery/:id", element: <DiscoveryDetailPage /> },
            { path: "/agents", element: <AgentsPage /> },
            { path: "/agents/runs/:id", element: <AgentRunDetailPage /> },
            { path: "/prompts", element: <PromptsPage /> },
            { path: "/canvas", element: <CanvasPage /> },
            { path: "/canvas/:id", element: <CanvasProjectPage /> },
            { path: "/drama", element: <DramaPage /> },
            { path: "/config", element: <ConfigPage /> },
            { path: "/account", element: <AccountPage /> },
            { path: "/points", element: <PointsPage /> },
            { path: "/membership", element: <MembershipPage /> },
            { path: "/server-check", element: <ServerCheckPage /> },
            { path: "/keys", element: <Navigate to="/config" replace /> },
        ],
    },
    // 管理后台：独立 Router 分支与 Layout，不套 UserLayout（admin-console.md 第 1 节）
    {
        path: "/admin",
        element: <AdminLayout />,
        children: [
            { index: true, element: <AdminOverviewPage /> },
            { path: "channels", element: <AdminChannelsPage /> },
            { path: "provider-governance", element: <AdminProviderGovernancePage /> },
            { path: "usage-reviews", element: <AdminUsageReviewsPage /> },
            { path: "models", element: <AdminModelsPage /> },
            { path: "users", element: <AdminUsersPage /> },
            { path: "points", element: <AdminPointsPage /> },
            { path: "membership", element: <AdminMembershipPage /> },
            { path: "payment-channels", element: <PaymentChannelPage /> },
            { path: "point-orders", element: <CommercialOrdersPage key="points" kind="points" /> },
            { path: "membership-orders", element: <CommercialOrdersPage key="membership" kind="membership" /> },
            { path: "refunds", element: <CommercialOrdersPage key="refunds" kind="refunds" /> },
            { path: "finance", element: <CommerceFinancePage /> },
            { path: "discovery", element: <AdminDiscoveryPage /> },
            { path: "quotas", element: <AdminQuotasPage /> },
            { path: "logs", element: <AdminLogsPage /> },
            { path: "settings", element: <AdminSettingsPage /> },
        ],
    },
    { path: "/admin-recovery", element: <AdminRecoveryPage key="applicant" /> },
    { path: "/owner-recovery", element: <AdminRecoveryPage key="owner" owner /> },
    { path: "/login", element: <LoginPage /> },
    { path: "/forgot-password", element: <ForgotPasswordPage /> },
    { path: "/reset-password", element: <ResetPasswordPage /> },
    { path: "/verify-email", element: <VerifyEmailPage /> },
    { path: "*", element: <NotFound /> },
], {
    // GitHub Pages 部署在 /<repo>/ 子路径，浏览器路由必须使用同一 basename；
    // 本地与同域部署的 BASE_URL 为 /，去掉末尾斜杠后回退到根路径。
    basename: import.meta.env.BASE_URL.replace(/\/$/, "") || "/",
});
