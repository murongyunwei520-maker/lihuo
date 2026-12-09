import { useCallback, useEffect, useState } from "react";
import { App, Button, Empty, Spin, Table, Tag } from "antd";
import { Check, Crown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";

import { StatCard } from "@/components/admin/stat-card";
import { useAlipayCheckout } from "@/hooks/use-alipay-checkout";
import { useAuthStore } from "@/stores/use-auth-store";
import {
    cancelMembership,
    createMembershipOrder,
    membershipPlans,
    mockPayMembershipOrder,
    myMembership,
    myMembershipOrders,
    paymentApi,
    restoreMembership,
    type ActiveMembership,
    type MembershipPlan,
    type MembershipOrder,
    type PaymentDriver,
} from "@/services/api/lihuo-server";

const yuan = (cents: number) => `¥${(cents / 100).toFixed(2)}`;
const date = (ts: number) => new Date(ts * 1000).toLocaleDateString("zh-CN");
const ORDER_STATUS: Record<string, string> = { pending: "待支付", paid: "已支付", failed: "已关闭", refund_pending: "退款待确认", refunded: "已退款" };

/**
 * 会员中心。数据全部来自 `/api/membership/*`，没有任何本地假数据：
 */
export default function MembershipPage() {
    const navigate = useNavigate();
    const { t } = useTranslation();
    const { message } = App.useApp();
    const checkout = useAlipayCheckout();
    const authStatus = useAuthStore((state) => state.status);
    const [plans, setPlans] = useState<MembershipPlan[]>([]);
    const [membership, setMembership] = useState<ActiveMembership | null>(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState<string | null>(null);
    const [driver, setDriver] = useState<PaymentDriver>("unavailable");
    const [orders, setOrders] = useState<{ items: MembershipOrder[]; total: number }>({ items: [], total: 0 });
    const [page, setPage] = useState(1);

    const reload = useCallback(async () => {
        const [planResult, mine, history] = await Promise.all([
            membershipPlans(),
            authStatus === "authenticated" ? myMembership() : { membership: null },
            authStatus === "authenticated" ? myMembershipOrders(page) : { items: [], total: 0 },
        ]);
        setPlans(planResult.items);
        setDriver(planResult.paymentDriver);
        setMembership(mine.membership);
        setOrders(history);
    }, [authStatus, page]);

    useEffect(() => {
        const load = () => void reload().catch((error) => message.error((error as Error).message)).finally(() => setLoading(false));
        load();
        window.addEventListener("focus", load);
        return () => window.removeEventListener("focus", load);
    }, [reload, message]);

    const run = async (key: string, action: () => Promise<unknown>) => {
        setBusy(key);
        try {
            await action();
            await reload();
        } catch (error) {
            message.error((error as Error).message);
        } finally {
            setBusy(null);
        }
    };

    const buy = (plan: MembershipPlan) => {
        // 未登录先登录，不要等下单接口返回 401 再报错
        if (useAuthStore.getState().status !== "authenticated") {
            navigate(`/login?next=${encodeURIComponent("/membership")}`);
            return;
        }
        return run(plan.id, async () => {
            const order = await createMembershipOrder(plan.id);
            setPage(1);
            if (driver === "alipay") await checkout("membership", order.id);
            else {
                await mockPayMembershipOrder(order.id);
                message.success(t("membership.activated", { name: plan.name }));
            }
        });
    };

    if (loading) {
        return (
            <div className="grid h-64 place-items-center">
                <Spin />
            </div>
        );
    }

    return (
        <div className="mx-auto max-w-5xl space-y-8 px-6 py-10">
            <header className="space-y-2">
                <h1 className="flex items-center gap-2 text-2xl font-semibold text-stone-900 dark:text-stone-100">
                    <Crown className="size-6" /> {t("membership.title")}
                </h1>
                <p className="text-sm text-stone-500 dark:text-stone-400">{t("membership.subtitle")}</p>
            </header>

            {membership ? (
                <section className="grid gap-3 sm:grid-cols-3">
                    <StatCard label={t("membership.statStatus")} value={membership.tier === "pro" ? "PRO" : t("membership.member")} hint={t("membership.validUntil", { date: date(membership.expiresAt) })} />
                    <StatCard label={t("membership.statEntitlements")} value={membership.entitlements.length} hint={t("membership.statEntitlementsHint")} />
                    <StatCard
                        label={t("membership.statRemaining")}
                        value={membership.entitlements.reduce((sum, item) => sum + (item.total === -1 ? 0 : Math.max(0, item.total - item.used)), 0)}
                        hint={t("membership.statRemainingHint")}
                    />
                </section>
            ) : null}

            {membership ? (
                <section className="rounded-2xl border border-stone-200 bg-white p-6 dark:border-stone-800 dark:bg-stone-900">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="space-y-1">
                            <div className="flex items-center gap-2 text-base font-medium text-stone-900 dark:text-stone-100">
                                <Tag color="gold">{membership.tier === "pro" ? "PRO" : t("membership.member")}</Tag>
                                {t("membership.validUntil", { date: date(membership.expiresAt) })}
                            </div>
                            <p className="text-xs text-stone-500 dark:text-stone-400">{t("membership.entitlementsHint")}</p>
                        </div>
                        {driver === "mock" && <div className="flex gap-2">
                            <Button size="small" loading={busy === "restore"} onClick={() => run("restore", restoreMembership)}>
                                {t("membership.restore")}
                            </Button>
                            <Button size="small" danger loading={busy === "cancel"} onClick={() => run("cancel", () => cancelMembership(false))}>
                                {t("membership.cancel")}
                            </Button>
                        </div>}
                    </div>
                    <ul className="mt-4 grid gap-2 sm:grid-cols-2">
                        {membership.entitlements.map((item) => (
                            <li key={item.key} className="flex items-center justify-between rounded-lg bg-stone-50 px-3 py-2 text-sm dark:bg-stone-800/60">
                                <span className="text-stone-600 dark:text-stone-300">{t(`membership.entitlement.${item.key}`, item.key)}</span>
                                <span className="font-mono text-xs text-stone-500 dark:text-stone-400">
                                    {item.total === -1 ? t("membership.unlimited") : `${item.used} / ${item.total}`}
                                </span>
                            </li>
                        ))}
                    </ul>
                </section>
            ) : null}

            {plans.length === 0 ? (
                <Empty description={t("membership.empty")} />
            ) : (
                <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    {plans.map((plan) => (
                        <article key={plan.id} className="flex flex-col gap-4 rounded-2xl border border-stone-200 bg-white p-6 dark:border-stone-800 dark:bg-stone-900">
                            <div className="space-y-1">
                                <div className="flex items-center gap-2">
                                    <h2 className="text-lg font-medium text-stone-900 dark:text-stone-100">{plan.name}</h2>
                                    {plan.badge ? <Tag color="blue">{plan.badge}</Tag> : null}
                                </div>
                                <p className="text-xs text-stone-500 dark:text-stone-400">{plan.subtitle || t("membership.days", { days: plan.days })}</p>
                            </div>
                            <div className="text-2xl font-semibold text-stone-900 dark:text-stone-100">
                                {yuan(plan.priceCents)}
                                <span className="ml-1 text-xs font-normal text-stone-500">/ {plan.days} {t("membership.dayUnit")}</span>
                            </div>
                            <ul className="space-y-1 text-sm text-stone-600 dark:text-stone-300">
                                {plan.creditCents > 0 ? (
                                    <li className="flex items-center gap-1.5">
                                        <Check className="size-4 text-emerald-500" /> {t("membership.creditBonus", { amount: yuan(plan.creditCents) })}
                                    </li>
                                ) : null}
                                {plan.points > 0 && <li className="flex items-center gap-1.5"><Check className="size-4 text-emerald-500" />赠送 {plan.points} 积分</li>}
                                {Object.entries(plan.entitlements).map(([key, total]) => (
                                    <li key={key} className="flex items-center gap-1.5">
                                        <Check className="size-4 text-emerald-500" />
                                        {t(`membership.entitlement.${key}`, key)} {total === -1 ? t("membership.unlimited") : `× ${total}`}
                                    </li>
                                ))}
                            </ul>
                            <Button type="primary" block disabled={driver === "unavailable" || busy !== null} loading={busy === plan.id} onClick={() => buy(plan)}>
                                {driver === "unavailable" ? "支付暂未开放" : driver === "mock" ? "模拟开通" : membership ? t("membership.renew") : t("membership.subscribe")}
                            </Button>
                        </article>
                    ))}
                </section>
            )}
            {authStatus === "authenticated" && <section>
                <div className="mb-3 flex items-center justify-between">
                    <h2 className="text-base font-medium">会员订单</h2>
                    <Button size="small" onClick={() => void run("orders", async () => undefined)}>刷新</Button>
                </div>
                <Table<MembershipOrder> size="small" rowKey="id" dataSource={orders.items} pagination={{ current: page, pageSize: 20, total: orders.total, onChange: setPage, showSizeChanger: false }}
                    columns={[
                        { title: "订单号", dataIndex: "id" }, { title: "套餐", dataIndex: "name" },
                        { title: "金额", dataIndex: "priceCents", render: yuan }, { title: "日期", dataIndex: "createdAt", render: date },
                        { title: "状态", dataIndex: "status", render: (status: string) => ORDER_STATUS[status] ?? status },
                        { title: "操作", key: "actions", render: (_, order) => order.status === "pending" && order.provider === "alipay" && <>
                            <Button type="link" size="small" disabled={busy !== null} onClick={() => void run(order.id, () => checkout("membership", order.id))}>继续支付</Button>
                            <Button type="link" size="small" disabled={busy !== null} onClick={() => void run(order.id, async () => {
                                const result = await paymentApi.check("membership", order.id);
                                message.info(ORDER_STATUS[result.status] ?? result.status);
                            })}>查询支付</Button>
                        </> },
                    ]} />
            </section>}
        </div>
    );
}
