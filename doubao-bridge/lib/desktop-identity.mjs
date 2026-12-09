import { createHmac, timingSafeEqual } from "node:crypto";

export const identityPath = "/__lihuo_bridge_identity";
export const bridgeProxyPath = "/__lihuo_bridge";

export function identityProof(key, challenge, version) {
    return createHmac("sha256", key).update(JSON.stringify(["lihuo-bridge-v1", challenge, version])).digest("hex");
}

export function sameSecret(expected, actual) {
    return typeof actual === "string" && Buffer.byteLength(actual) === Buffer.byteLength(expected)
        && timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}
