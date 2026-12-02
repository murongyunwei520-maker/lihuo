import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

import { env } from "../../env.ts";
import { ApiError } from "../../http/context.ts";

/**
 * BYOK 用户密钥的认证加密（AES-256-GCM）。
 *
 * 与平台渠道密钥（core/channel/secret-box.ts）刻意分开：
 * - 不同主密钥来源：LIHUO_BYOK_KEY_SECRET（生产强制独立）
 * - 不同 KDF 盐：即使用户与平台共用一个 Secret，派生出的密钥也不同
 * - 不同 AAD 命名空间：byok:<id>:v<version> 与 channel:<id>:v<version> 不互通，
 *   用户密文无法被当成渠道密文解密，渠道密文也无法冒充用户密钥
 */

const VERSION = "v1";
const KDF_SALT = "lihuo-byok-key-v1";
const keyCache = new Map<string, Buffer>();

function masterSecret(): string {
  // 生产必须显式配置；开发环境允许回退，方便本地联调
  const secret = env.byok.keySecret || (env.nodeEnv === "production" ? "" : env.channels.keySecret || env.storage.secret);
  if (!secret) {
    throw new ApiError(500, "byok_key_unconfigured", "用户密钥主密钥未配置");
  }
  return secret;
}

function masterKey(): Buffer {
  const secret = masterSecret();
  const cached = keyCache.get(secret);
  if (cached) return cached;
  const key = scryptSync(secret, KDF_SALT, 32);
  keyCache.set(secret, key);
  return key;
}

export function byokAad(keyId: string, version: number): string {
  return `byok:${keyId}:v${version}`;
}

export function encryptByokSecret(plain: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey(), iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function decryptByokSecret(payload: string, aad: string): string {
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new ApiError(500, "byok_key_unreadable", "用户密钥无法解密，请重新保存该密钥");
  }
  try {
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const ciphertext = Buffer.from(parts[3], "base64url");
    const decipher = createDecipheriv("aes-256-gcm", masterKey(), iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    // 不暴露底层错误：可能携带密钥材料
    throw new ApiError(500, "byok_key_unreadable", "用户密钥无法解密，请重新保存该密钥");
  }
}

/** 页面与接口只展示末 4 位 */
export function byokHint(plain: string): string {
  const trimmed = plain.trim();
  if (trimmed.length <= 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}
