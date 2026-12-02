import type { ReactNode } from "react";

/**
 * 指标卡：后台概览与会员中心共用。结构参照 AID `StatCard`（MIT），
 * 去掉其 RuoYi 主题变量，改用离火 tailwind 明暗色，保持与现有卡片一致的圆角与描边。
 */
export function StatCard({ label, value, hint, icon }: { label: ReactNode; value: ReactNode; hint?: ReactNode; icon?: ReactNode }) {
    return (
        <div className="rounded-xl border border-stone-200 bg-white px-4 py-3 dark:border-stone-800 dark:bg-stone-900">
            <div className="flex items-center justify-between text-xs text-stone-500 dark:text-stone-400">
                <span>{label}</span>
                {icon}
            </div>
            <div className="mt-1 text-xl font-semibold text-stone-900 dark:text-stone-100">{value}</div>
            {hint ? <div className="mt-0.5 text-[11px] text-stone-400 dark:text-stone-500">{hint}</div> : null}
        </div>
    );
}
