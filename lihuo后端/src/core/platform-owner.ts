import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

/** 目录由运维只读挂载，业务账户只在此按 ID 关联自然人。 */
interface OwnerDirectory {
  version: 1;
  administrators: { userId: number; personId: string }[];
  owners: { issuer: string; subject: string; personId: string; credentialId: string; publicKey: string }[];
}

const present = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v === v.trim();
const binary = (v: unknown): v is string => present(v) && Buffer.from(v, "base64url").toString("base64url") === v;
const unique = (ids: (string | number)[]) => new Set(ids).size === ids.length;

export async function recoveryApprover(path: string, targetUserId: number, requestingUserId: number, credentialId: string) {
  if (!isAbsolute(path)) throw new Error("平台 Owner 目录未配置");
  // 每次读取当前目录，撤销或轮换立即影响下一次核验。
  const directory: OwnerDirectory = JSON.parse(await readFile(path, "utf8"));
  const { owners, administrators } = directory;
  if (directory.version !== 1 || !Array.isArray(administrators) || !Array.isArray(owners)
      || !administrators.every(a => Number.isSafeInteger(a.userId) && a.userId > 0 && present(a.personId))
      || !owners.every(o => present(o.issuer) && present(o.subject) && present(o.personId) && binary(o.credentialId) && binary(o.publicKey))
      || !unique(administrators.map(a => a.userId))
      || !unique(owners.map(o => o.credentialId)) || !unique(owners.map(o => o.publicKey))
      || !unique(owners.map(o => JSON.stringify([o.issuer, o.subject])))) {
    throw new Error("平台 Owner 目录格式或身份关联无效");
  }
  const applicant = administrators.find(a => a.userId === requestingUserId);
  const target = administrators.find(a => a.userId === targetUserId);
  const owner = owners.find(o => o.credentialId === credentialId);
  if (!owner || !target || !applicant || owner.personId === applicant.personId || owner.personId === target.personId) {
    throw new Error("需要独立的平台 Owner");
  }
  return owner;
}
