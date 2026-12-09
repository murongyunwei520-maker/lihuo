import { readFileSync } from "node:fs";

export type DeviceBinding = { issuer: string; secret: string; deviceId: string; userId: number; bindingId: string };

export function loadBinding(): DeviceBinding | undefined {
    const path = process.env.CANVAS_AGENT_DEVICE_BINDING;
    if (!path) return;
    const record = JSON.parse(readFileSync(path, "utf8")) as DeviceBinding;
    const issuer = new URL(record.issuer);
    if (issuer.origin !== record.issuer || (issuer.protocol !== "https:" &&
        !(issuer.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(issuer.hostname)))) throw Error("设备控制面地址无效");
    if (!record.secret || !record.deviceId || !record.bindingId || !Number.isSafeInteger(record.userId)) throw Error("缺少设备绑定");
    return record;
}

export async function checkBinding(binding: DeviceBinding, grant?: Record<string, unknown>): Promise<boolean> {
    try {
        const response = await fetch(binding.issuer + "/api/agent-devices/" + (grant ? "redeem" : "check"), {
            method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
            headers: { authorization: "Bearer " + binding.secret, "content-type": "application/json" },
            body: JSON.stringify(grant || {}),
        });
        if (!response.ok) return false;
        const { data } = await response.json() as { data?: DeviceBinding };
        return data?.bindingId === binding.bindingId && data.deviceId === binding.deviceId && data.userId === binding.userId;
    } catch {
        return false;
    }
}

