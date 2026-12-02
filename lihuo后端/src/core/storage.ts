import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, CreateBucketCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

import { env } from "../env.ts";
import { ApiError } from "../http/context.ts";

/**
 * 存储驱动：浏览器直传，后端只签名，不转发字节。
 * - local：落盘 + 带签名的上传/下载地址（本地与容器内自测用）
 * - s3：预签名 URL（生产用 MinIO / OSS / R2）
 */

export interface SignedTarget {
  url: string;
  method: "PUT" | "GET";
  headers?: Record<string, string>;
  expiresAt: number;
}

export interface StoredObject {
  bytes: number;
  contentType: string | null;
}

export interface StorageDriver {
  signPut(key: string, mime: string, bytes: number): Promise<SignedTarget>;
  signGet(key: string): Promise<SignedTarget>;
  stat(key: string): Promise<StoredObject | null>;
  /** 只读头部若干字节，用于真实类型识别 */
  readHead(key: string, bytes: number): Promise<Buffer>;
  put(key: string, body: Buffer, mime: string): Promise<void>;
  read(key: string): Promise<{ body: Buffer; contentType: string } | null>;
  remove(key: string): Promise<void>;
}

/* ------------------------------ local ------------------------------ */

function fileNameOf(key: string): string {
  // 用哈希做文件名：避免 key 里的冒号/斜杠变成路径穿越
  return createHash("sha256").update(key).digest("hex");
}

/** 上传签名同时绑定 mime 与字节数：改任何一个都会让签名失效 */
function sign(secret: string, op: string, key: string, exp: number, extra = ""): string {
  return createHmac("sha256", secret).update(`${op}:${key}:${exp}:${extra}`).digest("base64url").slice(0, 32);
}

function verify(secret: string, op: string, key: string, exp: number, sig: string, extra = ""): boolean {
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  const expected = Buffer.from(sign(secret, op, key, exp, extra));
  const actual = Buffer.from(sig);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export const localSign = { sign, verify };

class LocalDriver implements StorageDriver {
  private dir: string;
  private secret: string;
  private ttl: number;
  private origin: string;

  constructor(dir: string, secret: string, ttl: number, origin: string) {
    this.dir = dir;
    this.secret = secret;
    this.ttl = ttl;
    this.origin = origin;
    mkdirSync(dir, { recursive: true });
  }

  private url(key: string, op: "put" | "get", extra = ""): string {
    const exp = Math.floor(Date.now() / 1000) + this.ttl;
    const sig = sign(this.secret, op, key, exp, extra);
    return `${this.origin}/api/media/raw?key=${encodeURIComponent(key)}&op=${op}&exp=${exp}&sig=${sig}`;
  }

  async signPut(key: string, mime: string, bytes: number): Promise<SignedTarget> {
    const extra = `${mime}:${bytes}`;
    const url = `${this.url(key, "put", extra)}&mime=${encodeURIComponent(mime)}&bytes=${bytes}`;
    return { url, method: "PUT", headers: { "Content-Type": mime }, expiresAt: Math.floor(Date.now() / 1000) + this.ttl };
  }

  async signGet(key: string): Promise<SignedTarget> {
    return { url: this.url(key, "get"), method: "GET", expiresAt: Math.floor(Date.now() / 1000) + this.ttl };
  }

  async stat(key: string): Promise<StoredObject | null> {
    try {
      const info = await stat(join(this.dir, fileNameOf(key)));
      return { bytes: info.size, contentType: null };
    } catch {
      return null;
    }
  }

  async put(key: string, body: Buffer): Promise<void> {
    await writeFile(join(this.dir, fileNameOf(key)), body, { flag: "wx" });
  }

  async readHead(key: string, bytes: number): Promise<Buffer> {
    try {
      const handle = await open(join(this.dir, fileNameOf(key)), "r");
      try {
        const buffer = Buffer.alloc(bytes);
        const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch {
      return Buffer.alloc(0);
    }
  }

  async read(key: string): Promise<{ body: Buffer; contentType: string } | null> {
    try {
      return { body: await readFile(join(this.dir, fileNameOf(key))), contentType: "application/octet-stream" };
    } catch {
      return null;
    }
  }

  async remove(key: string): Promise<void> {
    try {
      await unlink(join(this.dir, fileNameOf(key)));
    } catch {
      /* 已不存在 */
    }
  }
}

/* ------------------------------ s3 ------------------------------ */

class S3Driver implements StorageDriver {
  private internal: S3Client;
  private publicClient: S3Client;
  private bucket: string;
  private ttl: number;

  constructor() {
    const cfg = env.storage.s3;
    this.bucket = cfg.bucket;
    this.ttl = env.storage.signedTtlSeconds;
    const base = {
      region: cfg.region,
      forcePathStyle: cfg.forcePathStyle,
      credentials: { accessKeyId: cfg.accessKey, secretAccessKey: cfg.secretKey },
      // 新版 SDK 默认给 PutObject 计算 CRC32 校验和；预签名时会把空请求体的校验和
      // 固化进 URL，客户端真正上传时必然对不上（实测 LocalStack 返回 400）。
      // 仅在协议要求时才算校验和，预签名才能被浏览器/任意 HTTP 客户端使用。
      requestChecksumCalculation: "WHEN_REQUIRED" as const,
      responseChecksumValidation: "WHEN_REQUIRED" as const,
    };
    this.internal = new S3Client({ ...base, endpoint: cfg.endpoint || undefined });
    this.publicClient = new S3Client({ ...base, endpoint: cfg.publicEndpoint || undefined });
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.internal.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      await this.internal.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }

  async signPut(key: string, mime: string, bytes: number): Promise<SignedTarget> {
    // ContentType 与 ContentLength 都进入签名：客户端改类型或超量都会失败
    const url = await getSignedUrl(
      this.publicClient,
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: mime, ContentLength: bytes, IfNoneMatch: "*" }),
      { expiresIn: this.ttl },
    );
    return { url, method: "PUT", headers: { "Content-Type": mime, "If-None-Match": "*" }, expiresAt: Math.floor(Date.now() / 1000) + this.ttl };
  }

  async signGet(key: string): Promise<SignedTarget> {
    const url = await getSignedUrl(this.publicClient, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: this.ttl });
    return { url, method: "GET", expiresAt: Math.floor(Date.now() / 1000) + this.ttl };
  }

  async stat(key: string): Promise<StoredObject | null> {
    try {
      const head = await this.internal.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { bytes: Number(head.ContentLength ?? 0), contentType: head.ContentType ?? null };
    } catch {
      return null;
    }
  }

  async readHead(key: string, bytes: number): Promise<Buffer> {
    try {
      const res = await this.internal.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=0-${bytes - 1}` }));
      const data = await res.Body!.transformToByteArray();
      return Buffer.from(data);
    } catch {
      return Buffer.alloc(0);
    }
  }

  async put(key: string, body: Buffer, mime: string): Promise<void> {
    await this.internal.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: mime }));
  }

  async read(key: string): Promise<{ body: Buffer; contentType: string } | null> {
    try {
      const res = await this.internal.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      const bytes = await res.Body!.transformToByteArray();
      return { body: Buffer.from(bytes), contentType: res.ContentType ?? "application/octet-stream" };
    } catch {
      return null;
    }
  }

  async remove(key: string): Promise<void> {
    await this.internal.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

/* ------------------------------ 工厂 ------------------------------ */

let driver: StorageDriver | null = null;

export function storage(): StorageDriver {
  if (driver) return driver;
  if (env.storage.driver === "s3") {
    if (!env.storage.s3.accessKey) throw new ApiError(500, "storage_misconfigured", "S3 凭据未配置");
    driver = new S3Driver();
  } else {
    driver = new LocalDriver(env.storage.dir, env.storage.secret, env.storage.signedTtlSeconds, env.publicOrigin);
  }
  return driver;
}

export async function initStorage(): Promise<void> {
  const d = storage();
  if (d instanceof S3Driver) await d.ensureBucket();
}
