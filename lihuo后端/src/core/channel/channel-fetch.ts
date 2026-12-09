import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable, Transform } from "node:stream";

import { env } from "../../env.ts";
import { ApiError } from "../../http/context.ts";
import { addressKind } from "../safe-fetch.ts";
import type { UpstreamRequest } from "./types.ts";

/**
 * 渠道上游 HTTP 客户端。
 *
 * 与 core/gateway.ts 的区别：这里必须是「可配置地址」的安全客户端。
 * - 先解析 DNS，逐个 IP 校验，再用解析结果直接建连（hostname=IP + TLS servername），杜绝 DNS rebinding
 * - 拒绝私网/回环/链路本地（自建内网网关需显式 LIHUO_CHANNEL_ALLOW_PRIVATE_HOSTS=true）
 * - 不跟随 3xx：避免把 Authorization 带到其它主机
 * - 连接超时与总超时分开，供重试策略判断「请求是否可能已送达」
 */

export class ChannelFetchError extends Error {
  phase: "connect" | "timeout" | "network" | "too_large";
  constructor(phase: ChannelFetchError["phase"], message: string) {
    super(message);
    this.phase = phase;
  }
}

export interface ChannelFetchResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  contentType: string;
  requestId: string | null;
  body: Buffer;
}

export interface ChannelStreamResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  contentType: string;
  requestId: string | null;
  stream: ReadableStream<Uint8Array>;
}

function normalizeBase(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ApiError(400, "invalid_base_url", "渠道 Base URL 不合法");
  }
  if (url.username || url.password) throw new ApiError(400, "unsafe_base_url", "Base URL 不能包含账号密码");
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ApiError(400, "unsafe_base_url", "Base URL 只支持 http/https");
  }
  if (url.protocol === "http:" && !env.channels.allowInsecure) {
    throw new ApiError(400, "unsafe_base_url", "渠道 Base URL 必须是 https（本地联调可设置 LIHUO_CHANNEL_ALLOW_INSECURE=true）");
  }
  return url;
}

function assertAddressAllowed(address: string, host: string): void {
  const kind = addressKind(address);
  if (kind === "invalid") throw new ApiError(400, "unsafe_base_url", `无法识别的目标地址（${host}）`);
  if (kind === "link_local") throw new ApiError(400, "unsafe_base_url", `拒绝访问链路本地/云元数据地址（${host}）`);
  if (kind === "private" && !env.channels.allowPrivateHosts) {
    throw new ApiError(
      400,
      "unsafe_base_url",
      `拒绝访问内网地址（${host}）；自建内网网关请显式设置 LIHUO_CHANNEL_ALLOW_PRIVATE_HOSTS=true`,
    );
  }
}

/** 解析并校验目标，返回用于建连的 IP */
export async function resolveChannelTarget(url: URL): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    assertAddressAllowed(host, host);
    return host;
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new ApiError(400, "dns_failed", `无法解析渠道域名（${host}）`);
  }
  if (!records.length) throw new ApiError(400, "dns_failed", `无法解析渠道域名（${host}）`);
  for (const record of records) assertAddressAllowed(record.address, host);
  return records[0].address;
}

/**
 * 写入前校验：协议、凭据、字面量 IP 立即拒绝；域名解析失败不阻塞保存
 * （允许先配置后生效，真正的 SSRF 防线在每次请求的解析+固定 IP 建连）。
 */
export async function assertSafeChannelUrl(rawUrl: string): Promise<string> {
  const url = normalizeBase(rawUrl.trim());
  try {
    await resolveChannelTarget(url);
  } catch (err) {
    if (err instanceof ApiError && err.code === "dns_failed") {
      // 保存阶段不因 DNS 暂时不可用而失败；运行时仍会重新校验
      return url.toString().replace(/\/+$/, "");
    }
    throw err;
  }
  return url.toString().replace(/\/+$/, "");
}

function pickRequestId(headers: IncomingHttpHeaders): string | null {
  const keys = ["x-oneapi-request-id", "x-request-id", "request-id", "x-goog-request-id", "x-amzn-requestid"];
  for (const key of keys) {
    const value = headers[key];
    if (typeof value === "string" && value) return value.slice(0, 200);
  }
  return null;
}

function sanitizeContentType(raw: string | string[] | undefined): string {
  const value = String(Array.isArray(raw) ? raw[0] : raw ?? "").split(";")[0].trim().toLowerCase();
  if (/^(application\/json|application\/problem\+json|text\/plain|text\/event-stream|application\/octet-stream|image\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+)$/.test(value)) {
    return value;
  }
  return "application/octet-stream";
}

interface OpenOptions {
  stream: boolean;
  maxBytes: number;
}

function open(reqDesc: UpstreamRequest, options: OpenOptions): Promise<{
  status: number;
  headers: IncomingHttpHeaders;
  body?: Buffer;
  stream?: ReadableStream<Uint8Array>;
}> {
  const url = normalizeBase(reqDesc.url);
  const timeoutMs = reqDesc.timeoutMs ?? 120_000;
  const idleTimeoutMs = reqDesc.idleTimeoutMs ?? timeoutMs;
  const connectTimeoutMs = Math.min(reqDesc.connectTimeoutMs ?? 10_000, timeoutMs);

  return new Promise((resolve, reject) => {
    let addressPromise: Promise<string>;
    try {
      addressPromise = resolveChannelTarget(url);
    } catch (err) {
      reject(err);
      return;
    }

    void addressPromise.then((address) => {
      const isHttps = url.protocol === "https:";
      const requester = isHttps ? httpsRequest : httpRequest;
      const headers: Record<string, string | number> = {};
      for (const [key, value] of Object.entries(reqDesc.headers)) {
        if (!key || key.toLowerCase() === "host" || key.toLowerCase() === "content-length") continue;
        headers[key] = value;
      }
      headers.host = url.host;
      if (reqDesc.body) headers["content-length"] = Buffer.byteLength(reqDesc.body);
      if (reqDesc.contentType) headers["content-type"] = reqDesc.contentType;

      let settled = false;
      let maxTimer: NodeJS.Timeout | null = null;
      const clearMaxTimer = () => {
        if (maxTimer) clearTimeout(maxTimer);
        maxTimer = null;
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const req = requester(
        {
          protocol: url.protocol,
          hostname: address,
          port: url.port || (isHttps ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method: reqDesc.method,
          signal: reqDesc.signal,
          headers,
          ...(isHttps ? { servername: url.hostname.replace(/^\[|\]$/g, "") } : {}),
        },
        (res) => {
          clearTimeout(connectTimer);
          res.on("end", clearMaxTimer);
          res.on("close", clearMaxTimer);
          res.on("error", clearMaxTimer);
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.resume();
            finish(() =>
              reject(new ApiError(502, "channel_redirect", "上游返回重定向；为防止凭据泄漏，渠道请求不跟随跳转")),
            );
            return;
          }
          if (options.stream) {
            let size = 0;
            const counter = new Transform({
              transform(chunk: Buffer, _enc, cb) {
                size += chunk.length;
                if (size > options.maxBytes) {
                  cb(new ChannelFetchError("too_large", "上游响应体超过上限"));
                  return;
                }
                cb(null, chunk);
              },
            });
            res.pipe(counter);
            res.on("error", (err) => counter.destroy(err));
            finish(() =>
              resolve({
                status,
                headers: res.headers,
                stream: Readable.toWeb(counter) as ReadableStream<Uint8Array>,
              }),
            );
            return;
          }

          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > options.maxBytes) {
              res.destroy();
              finish(() => reject(new ChannelFetchError("too_large", "上游响应体超过上限")));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => finish(() => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) })));
          res.on("error", (err) => finish(() => reject(err)));
        },
      );

      const connectTimer = setTimeout(() => {
        req.destroy();
        clearMaxTimer();
        finish(() => reject(new ChannelFetchError("connect", "连接上游超时")));
      }, connectTimeoutMs);
      connectTimer.unref?.();

      if (reqDesc.maxDurationMs && reqDesc.maxDurationMs > 0) {
        maxTimer = setTimeout(() => {
          req.destroy();
          clearMaxTimer();
          finish(() => reject(new ChannelFetchError("timeout", "上游总时长超时")));
        }, reqDesc.maxDurationMs);
        maxTimer.unref?.();
      }

      req.setTimeout(idleTimeoutMs, () => {
        req.destroy();
        clearMaxTimer();
        finish(() => reject(new ChannelFetchError("timeout", "上游响应超时")));
      });
      req.on("error", (err) => {
        clearTimeout(connectTimer);
        clearMaxTimer();
        if (err instanceof ChannelFetchError) {
          finish(() => reject(err));
          return;
        }
        const code = (err as NodeJS.ErrnoException).code ?? "";
        const connectCodes = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"];
        const phase = connectCodes.includes(code) ? "connect" : "network";
        finish(() => reject(new ChannelFetchError(phase, `上游连接失败（${code || "network"}）`)));
      });

      if (reqDesc.body) req.write(reqDesc.body as never);
      req.end();
    }, reject);
  });
}

function shape(status: number, headers: IncomingHttpHeaders, body: Buffer): ChannelFetchResult {
  return {
    status,
    headers,
    contentType: sanitizeContentType(headers["content-type"]),
    requestId: pickRequestId(headers),
    body,
  };
}

export async function fetchUpstream(
  reqDesc: UpstreamRequest,
  options: { maxBytes: number } = { maxBytes: env.limits.maxUpstreamBytes },
): Promise<ChannelFetchResult> {
  const res = await open(reqDesc, { stream: false, maxBytes: options.maxBytes });
  return shape(res.status, res.headers, res.body ?? Buffer.alloc(0));
}

export async function streamUpstream(
  reqDesc: UpstreamRequest,
  options: { maxBytes?: number } = {},
): Promise<ChannelStreamResult> {
  const res = await open(reqDesc, { stream: true, maxBytes: options.maxBytes ?? env.limits.maxUpstreamBytes });
  return {
    status: res.status,
    headers: res.headers,
    contentType: sanitizeContentType(res.headers["content-type"]),
    requestId: pickRequestId(res.headers),
    stream: res.stream!,
  };
}

/** 极简 multipart 编码：只用于 image-edits 这类必须上传文件的端点 */
export function encodeMultipart(
  fields: Record<string, string>,
  files: Array<{ field: string; buffer: Buffer; mime: string; filename: string }>,
): { body: Buffer; contentType: string } {
  const boundary = `----lihuo${randomHex(16)}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapeName(name)}"\r\n\r\n${escapeValue(value)}\r\n`,
        "utf8",
      ),
    );
  }
  for (const file of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapeName(file.field)}"; filename="${escapeName(file.filename)}"\r\nContent-Type: ${file.mime || "application/octet-stream"}\r\n\r\n`,
        "utf8",
      ),
    );
    parts.push(file.buffer);
    parts.push(Buffer.from("\r\n", "utf8"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

function escapeName(value: string): string {
  return value.replace(/["\r\n]/g, "_").slice(0, 120);
}

/** 值里出现 CR/LF 会破坏 multipart 结构，统一压成空格 */
function escapeValue(value: string): string {
  return String(value).replace(/[\r\n]+/g, " ");
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

/** 渠道请求体的脱敏摘要，仅用于日志与审计 */
export function describeUpstream(reqDesc: UpstreamRequest): { url: string; method: string } {
  try {
    const url = new URL(reqDesc.url);
    return { url: `${url.origin}${url.pathname}`, method: reqDesc.method };
  } catch {
    return { url: "(invalid)", method: reqDesc.method };
  }
}
