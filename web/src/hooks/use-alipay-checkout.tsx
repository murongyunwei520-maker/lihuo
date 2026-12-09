import { App } from "antd";

import { paymentApi } from "@/services/api/lihuo-server";

export function useAlipayCheckout() {
    const { modal } = App.useApp();
    return async (kind: "membership" | "points", id: string) => {
        const { checkoutUrl } = await paymentApi.checkout(kind, id);
        modal.info({
            title: "支付宝收银台",
            content: "在支付宝完成支付后，可以在订单列表查询结果。",
            okText: "前往支付宝",
            okButtonProps: { href: checkoutUrl, target: "_blank", rel: "noopener noreferrer" },
            closable: true,
        });
    };
}
