import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

import { env } from "../../env.ts";
import { ApiError } from "../../http/context.ts";

/**
 * 渠道密钥的认证加密（AES-256-GCM）。
 *
 * - 主密钥来自生产 Secret（LIHUO_CHANNEL_KEY_SECRET）；开发环境允许回退到 STORAGE_SECRET 以便本地联调
 * - AAD 绑定 channelId 与 key version：密文被复制到别的渠道/旧版本会直接解密失败
 * - 全流程不打印明文，密文格式固定 v1.<iv>.<tag>.<ciphertext>
 */

const VERSION = "v1";
const KDF_SALT = "lihuo-channel-key-v1";
const keyCache = new Map<string, Buffer>();

function masterSecret(): string {
  const secret = env.channels.keySecret || (env.nodeEnv === "production" ? "" : env.storage.secret);
  if (!secret) {
    throw new ApiError(500, "channel_key_unconfigured", "渠道密钥主密钥未配置，无法读写渠道密钥");
  }
  return secret;
}

function masterKey(): Buffer {
  const secret = masterSecret();
  const cached = keyCache.get(secret);
  if (cached) return cached;
  // scrypt 只在首次使用时算一次；换主密钥会自然产生新的缓存项
  const key = scryptSync(secret, KDF_SALT, 32);
  keyCache.set(secret, key);
  return key;
}

export function channelAad(channelId: string, keyVersion: number): string {
  return `channel:${channelId}:v${keyVersion}`;
}

export function encryptChannelSecret(plain: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey(), iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

export function decryptChannelSecret(payload: string, aad: string): string {
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new ApiError(500, "channel_key_unreadable", "渠道密钥格式不合法，请重新设置该渠道的 API Key");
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
    // 不把底层错误抛出去：可能包含密钥材料或被用于侧信道
    throw new ApiError(500, "channel_key_unreadable", "渠道密钥无法解密，请重新设置该渠道的 API Key");
  }
}

/** 只保留末 4 位，页面永远拿不到明文 */
export function secretHint(plain: string): string {
  const trimmed = plain.trim();
  if (trimmed.length <= 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

/** 日志脱敏：任何疑似密钥的串都只留末 4 位 */
export function maskSecret(value: string): string {
  if (!value.trim()) return "";
  return secretHint(value);
}
