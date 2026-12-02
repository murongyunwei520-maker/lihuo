import { useCallback, useEffect, useState } from "react";
import { Button, Empty, Spin, Tag, message } from "antd";
import { Check, Crown } from "lucide-react";
import { useTranslation } from "react-i18next";

import { StatCard } from "@/components/admin/stat-card";
import {
    cancelMembership,
    createMembershipOrder,
    membershipPlans,
    mockPayMembershipOrder,
    myMembership,
    restoreMembership,
    type ActiveMembership,
    type MembershipPlan,
} from "@/services/api/lihuo-server";

const yuan = (cents: number) => `¥${(cents / 100).toFixed(2)}`;
const date = (ts: number) => new Date(ts).toLocaleDateString("zh-CN");

/**
 * 会员中心。数据全部来自 `/api/membership/*`，没有任何本地假数据：
 * 购买走「下单 → Mock 支付 → 刷新会员」三拍，和真实提供方的「下单 → 跳收银台 → 回调」结构一致。
 */
export default function MembershipPage() {
    const { t } = useTranslation();
    const [plans, setPlans] = useState<MembershipPlan[]>([]);
    const [membership, setMembership] = useState<ActiveMembership | null>(null);
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState<string | null>(null);

    const reload = useCallback(async () => {
        const [planResult, mine] = await Promise.all([membershipPlans(), myMembership().catch(() => ({ membership: null }))]);
        setPlans(planResult.items);
        setMembership(mine.membership);
    }, []);

    useEffect(() => {
        void reload()
            .catch((error) => message.error((error as Error).message))
            .finally(() => setLoading(false));
    }, [reload]);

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

    const buy = (plan: MembershipPlan) =>
        run(plan.id, async () => {
            const order = await createMembershipOrder(plan.id);
            await mockPayMembershipOrder(order.id);
            message.success(t("membership.activated", { name: plan.name }));
        });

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
                        <div className="flex gap-2">
                            <Button size="small" loading={busy === "restore"} onClick={() => run("restore", restoreMembership)}>
                                {t("membership.restore")}
                            </Button>
                            <Button size="small" danger loading={busy === "cancel"} onClick={() => run("cancel", () => cancelMembership(false))}>
                                {t("membership.cancel")}
                            </Button>
                        </div>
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
                                {Object.entries(plan.entitlements).map(([key, total]) => (
                                    <li key={key} className="flex items-center gap-1.5">
                                        <Check className="size-4 text-emerald-500" />
                                        {t(`membership.entitlement.${key}`, key)} {total === -1 ? t("membership.unlimited") : `× ${total}`}
                                    </li>
                                ))}
                            </ul>
                            <Button type="primary" block loading={busy === plan.id} onClick={() => buy(plan)}>
                                {membership ? t("membership.renew") : t("membership.subscribe")}
                            </Button>
                        </article>
                    ))}
                </section>
            )}
        </div>
    );
}
