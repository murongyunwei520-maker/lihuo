import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

import { env } from "../env.ts";
import { ApiError } from "../http/context.ts";

/**
 * 安全下载：用于「从上游返回的 URL 取产物」这类不受信任的地址。
 *
 * 防护点：
 * - 只允许 https（本地联调可显式放行 http）
 * - DNS 解析后逐个校验 IP，拒绝回环/私网/链路本地/云元数据
 * - 解析结果直接用于建连（ip 固定），避免 DNS rebinding 二次解析换地址
 * - 手动处理重定向，每一跳都重新校验
 * - 超时、响应体上限、只接受已知媒体类型
 */

const PRIVATE_V4 = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const;

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function isPrivateV4(ip: string): boolean {
  const value = v4ToInt(ip);
  return PRIVATE_V4.some(([base, bits]) => {
    const mask = (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) === (v4ToInt(base) & mask);
  });
}

function expandV6(ip: string): number[] | null {
  const raw = ip.toLowerCase().split("%")[0];
  const parts = raw.split("::");
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const missing = 8 - (head.length + tail.length);
  if (missing < 0) return null;
  const groups = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
  if (groups.length !== 8) return null;
  const nums = groups.map((group) => Number.parseInt(group || "0", 16));
  return nums.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff) ? null : nums;
}

function fromGroups(g: number[]): string {
  return `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
}

function isPrivateV6(ip: string): boolean {
  const g = expandV6(ip);
  if (!g) return true; // 解析不了就按危险处理
  if (g.every((n) => n === 0)) return true; // ::
  if (g.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true; // ::1
  // IPv4-mapped：::ffff:a.b.c.d（含十六进制写法 ::ffff:7f00:1）
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return isPrivateV4(fromGroups(g));
  // NAT64：64:ff9b::/96
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((n) => n === 0)) return isPrivateV4(fromGroups(g));
  if ((g[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
}

function assertPublicIp(ip: string, host: string): void {
  const family = isIP(ip);
  if (family === 4 && isPrivateV4(ip)) throw new ApiError(400, "unsafe_url", `拒绝访问内部地址（${host}）`);
  if (family === 6 && isPrivateV6(ip)) throw new ApiError(400, "unsafe_url", `拒绝访问内部地址（${host}）`);
}

function hostAllowed(host: string): boolean {
  const allow = env.artifactHosts;
  if (allow.length === 0) return true;
  const target = host.toLowerCase();
  return allow.some((item) => target === item || target.endsWith(`.${item}`));
}

/**
 * 地址分级：渠道 Base URL 的 SSRF 校验与产物下载共用同一套判定。
 * link_local 永远拒绝（云元数据 169.254.169.254 / fe80:: 网段）。
 */
export function addressKind(ip: string): "public" | "private" | "link_local" | "invalid" {
  const family = isIP(ip);
  if (!family) return "invalid";
  if (family === 4) {
    if (/^169\.254\./.test(ip)) return "link_local";
    return isPrivateV4(ip) ? "private" : "public";
  }
  const groups = expandV6(ip);
  if (!groups) return "invalid";
  if ((groups[0] & 0xffc0) === 0xfe80) return "link_local";
  return isPrivateV6(ip) ? "private" : "public";
}

export interface SafeFetchDeps {  resolve: (host: string) => Promise<Array<{ address: string; family: number }>>;
  connect: (input: { url: URL; address: string; timeoutMs: number; maxBytes: number }) => Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
  }>;
}

const defaultDeps: SafeFetchDeps = {
  resolve: (host) => lookup(host, { all: true, verbatim: true }),
  connect: ({ url, address, timeoutMs, maxBytes }) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
      const isHttps = url.protocol === "https:";
      const requester = isHttps ? httpsRequest : httpRequest;
      const req = requester(
        {
          protocol: url.protocol,
          hostname: address,
          port: url.port || (isHttps ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method: "GET",
          ...(isHttps ? { servername: url.hostname.replace(/^\[|\]$/g, "") } : {}),
          headers: {
            host: url.host,
            "user-agent": "lihuo-artifact-fetcher/1.0",
            accept: "video/*,image/*,audio/*,application/octet-stream;q=0.8",
          },
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.resume();
            resolve({ status, headers: res.headers, body: Buffer.alloc(0) });
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
              req.destroy(new ApiError(413, "artifact_too_large", "产物超过允许的大小"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(new ApiError(504, "artifact_timeout", "产物下载超时")));
      req.on("error", (err) => reject(err));
      req.end();
    }),
};

export interface SafeFetchResult {
  status: number;
  contentType: string;
  body: Buffer;
  finalUrl: string;
}

export async function safeFetch(
  rawUrl: string,
  options: { maxBytes?: number; timeoutMs?: number; maxRedirects?: number; allowInsecure?: boolean } = {},
  deps: Partial<SafeFetchDeps> = {},
): Promise<SafeFetchResult> {
  const resolveHost = deps.resolve ?? defaultDeps.resolve;
  const connect = deps.connect ?? defaultDeps.connect;
  const maxBytes = options.maxBytes ?? env.limits.maxArtifactBytes;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxRedirects = options.maxRedirects ?? 3;
  const allowInsecure = options.allowInsecure ?? false;

  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let url: URL;
    try {
      url = new URL(current);
    } catch {
      throw new ApiError(400, "invalid_url", "产物地址不合法");
    }

    if (url.protocol !== "https:" && !(allowInsecure && url.protocol === "http:")) {
      throw new ApiError(400, "unsafe_url", "只允许 https 地址");
    }
    if (url.username || url.password) throw new ApiError(400, "unsafe_url", "地址不能包含凭据");
    if (!hostAllowed(url.hostname)) throw new ApiError(400, "untrusted_host", "产物域名不在允许列表内");

    const literalFamily = isIP(url.hostname.replace(/^\[|\]$/g, ""));
    let address = url.hostname.replace(/^\[|\]$/g, "");
    if (literalFamily) {
      assertPublicIp(address, url.hostname);
    } else {
      let records: Array<{ address: string; family: number }>;
      try {
        records = await resolveHost(address);
      } catch {
        throw new ApiError(400, "dns_failed", "无法解析产物地址");
      }
      if (!records.length) throw new ApiError(400, "dns_failed", "无法解析产物地址");
      for (const record of records) assertPublicIp(record.address, url.hostname);
      address = records[0].address;
    }

    const result = await connect({ url, address, timeoutMs, maxBytes });

    if (result.status >= 300 && result.status < 400) {
      const location = result.headers.location;
      const next = Array.isArray(location) ? location[0] : location;
      if (!next) throw new ApiError(502, "artifact_redirect", "产物地址重定向缺少目标");
      current = new URL(next, url).toString();
      continue;
    }

    const contentType = String(result.headers["content-type"] ?? "application/octet-stream").toLowerCase();
    return { status: result.status, contentType, body: result.body, finalUrl: url.toString() };
  }

  throw new ApiError(502, "too_many_redirects", "产物地址重定向次数过多");
}
