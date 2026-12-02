import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/**
 * 密码：scrypt + 16 字节随机盐，比对用 timingSafeEqual。
 * 格式：scrypt$<saltHex>$<hashHex>
 */

const KEY_LEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, KEY_LEN).toString("hex");
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const actual = scryptSync(password, salt, KEY_LEN);
  const expected = Buffer.from(hash, "hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/** 至少 10 位，且大写/小写/数字/符号至少三类 */
export function validatePassword(password: string): string | null {
  if (password.length < 10) return "密码至少 10 位";
  if (password.length > 128) return "密码过长";
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter((re) => re.test(password)).length;
  if (classes < 3) return "密码需包含大写、小写、数字、符号中的至少三类";
  return null;
}

export function validateUsername(username: string): string | null {
  if (username.length < 3 || username.length > 32) return "用户名长度需在 3–32 之间";
  if (!/^[a-zA-Z0-9_-]+$/.test(username)) return "用户名只能包含字母、数字、下划线和短横线";
  return null;
}
