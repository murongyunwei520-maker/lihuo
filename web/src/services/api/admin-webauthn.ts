function requireWebAuthn() {
    if (!window.isSecureContext || !globalThis.PublicKeyCredential?.parseRequestOptionsFromJSON ||
        !globalThis.PublicKeyCredential?.parseCreationOptionsFromJSON) {
        throw new Error("此浏览器无法使用管理员安全密钥，请在受支持的安全页面打开。");
    }
}

export async function registerAdminFactor(options: PublicKeyCredentialCreationOptionsJSON) {
    requireWebAuthn();
    const credential = await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) });
    if (!(credential instanceof PublicKeyCredential)) throw new Error("安全密钥登记未完成。");
    return credential.toJSON();
}

export async function getAdminAssertion(options: PublicKeyCredentialRequestOptionsJSON) {
    requireWebAuthn();
    const credential = await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) });
    if (!(credential instanceof PublicKeyCredential)) throw new Error("安全密钥验证未完成。");
    return credential.toJSON();
}

export function encodeAdminProof(challenge: string, assertion: PublicKeyCredentialJSON) {
    const bytes = new TextEncoder().encode(JSON.stringify({ challenge, assertion }));
    return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join("")).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

