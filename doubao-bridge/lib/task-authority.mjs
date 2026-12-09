import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const digest = value => createHash("sha256").update(value).digest("hex");
export const bridgeResource = (method, target, body = "") =>
    digest(JSON.stringify([method, target, Buffer.isBuffer(body) ? digest(body) : body]));

export function bridgeDevice(filename) {
    if (!filename) return null;
    const binding = JSON.parse(readFileSync(filename, "utf8"));
    const issuer = new URL(binding.issuer);
    if (issuer.origin !== binding.issuer || (issuer.protocol !== "https:" &&
        !(issuer.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(issuer.hostname)))) throw Error("设备控制面地址无效");
    if (!binding.secret || !binding.bindingId || !binding.deviceId || !Number.isSafeInteger(binding.userId)) throw Error("设备绑定无效");
    const key = createPrivateKey(readFileSync(path.join(path.dirname(filename), "device.pem")));
    if (key.asymmetricKeyType !== "ed25519") throw Error("设备密钥无效");
    async function authorize(taskId, operation, resource, grant, leaseToken, child = {}, defer = false) {
        if (typeof taskId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(taskId)) throw Error("任务标识无效");
        const action = { operation, resource, grant, leaseToken, ...child };
        async function post(endpoint, body) {
            const r = await fetch(issuer.origin + "/api/bridge-tasks/" + encodeURIComponent(taskId) + "/" + endpoint, {
                method:"POST", redirect:"error", signal:AbortSignal.timeout(5000),
                headers:{authorization:"Bearer " + binding.secret, "content-type":"application/json"}, body:JSON.stringify(body),
            });
            if (!r.ok) throw Error("服务端拒绝任务授权");
            return (await r.json()).data;
        }
        const challenge = await post("challenges", action);
        if (typeof challenge?.nonce !== "string" || !Number.isSafeInteger(challenge.leaseToken) ||
            (leaseToken !== undefined && leaseToken !== challenge.leaseToken)) throw Error("任务租约无效");
        const fields = ["movra-bridge-action-v1",taskId,challenge.leaseToken,operation,resource,grant || "",challenge.nonce];
        if (child.childId !== undefined) fields.push(child.childId);
        if (child.childLeaseToken !== undefined) fields.push(child.childLeaseToken);
        const signature = sign(null, Buffer.from(JSON.stringify(fields)), key).toString("base64url");
        async function redeem() {
        const result = await post("redeem", {...action,nonce:challenge.nonce,leaseToken:challenge.leaseToken,signature});
        if (result?.taskId !== taskId || result.localJobId !== taskId || result.userId !== binding.userId ||
            result.deviceId !== binding.deviceId || result.bindingId !== binding.bindingId || !result.projectId ||
            result.leaseToken !== challenge.leaseToken + (operation === "start" ? 1 : 0)) throw Error("任务授权归属不一致");
        return result;
        }
        return defer ? redeem : redeem();
    }
    const publicKey = createPublicKey(key);
    function receiptBytes(authority, files) {
        return Buffer.from(JSON.stringify(["movra-delivered-files-v1",issuer.origin,authority.taskId,
            authority.userId,authority.bindingId,authority.deviceId,authority.projectId,authority.leaseToken,files]));
    }
    function sealFiles(authority, files) {
        return { files, signature: sign(null, receiptBytes(authority, files), key).toString("base64url") };
    }
    function verifiedFiles(authority, receipt) {
        if (!Array.isArray(receipt?.files) || typeof receipt.signature !== "string") return [];
        return verify(null, receiptBytes(authority, receipt.files), publicKey, Buffer.from(receipt.signature, "base64url"))
            ? receipt.files : [];
    }
    function upgradeBytes(authority, checkpoint) {
        return Buffer.from(JSON.stringify(["movra-upgrade-checkpoint-v1", issuer.origin, authority.taskId,
            authority.userId, authority.bindingId, authority.deviceId, authority.projectId, authority.leaseToken, checkpoint]));
    }
    function sealUpgrade(authority, checkpoint) {
        return { checkpoint, signature: sign(null, upgradeBytes(authority, checkpoint), key).toString("base64url") };
    }
    function verifyUpgrade(authority, receipt) {
        if (!receipt?.checkpoint || typeof receipt.signature !== "string") return null;
        return verify(null, upgradeBytes(authority, receipt.checkpoint), publicKey, Buffer.from(receipt.signature, "base64url"))
            ? receipt.checkpoint : null;
    }
    return { deviceId: binding.deviceId, authorize, sealFiles, verifiedFiles, sealUpgrade, verifyUpgrade };
}
