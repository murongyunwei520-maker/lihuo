/** 本地 JSON 解析：不从 providers/openai.ts 导入，避免 provider ↔ params 的循环依赖 */
function safeOptions(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * 视频创建参数：内部统一命名与上游字段映射（Phase 5 P0-2）。
 *
 * 为什么需要这一层：
 * - 前端画布、本地直连、云端后端对同一个概念使用不同字段名（duration / seconds、
 *   aspect_ratio / ratio、resolution / resolution_name）；
 * - Provider 适配器不应该理解「画布参数」，只应理解「上游字段」；
 * - 同一字段在不同 Provider / 中转下的真实含义必须可追溯，不能写死在通用分支里。
 *
 * 重要限制（不要当成已验证结论）：
 * - 默认别名只有 `duration → seconds`，这是 OpenAI 视频接口最常见的形式，
 *   但**未经真实上游验证**（5.3K 取证前一律视为假设）；
 * - 其余字段默认原样透传，具体是否需要改名由渠道 `providerOptions.videoParamMap`
 *   声明（例如 `{ "aspect_ratio": "ratio", "resolution": "resolution_name" }`）；
 * - 因此「模型能力白名单 + 渠道映射」共同决定实际发往上游的字段，
 *   未声明的参数不会因为前端多传就出现在请求体里（pickParams 会先拒绝）。
 */

/** 内部统一命名：模型 supportedParameters 使用这一组名字 */
export const VIDEO_CANONICAL_PARAMS = [
  "duration",
  "size",
  "aspect_ratio",
  "resolution",
  "generate_audio",
  "watermark",
  "mode",
  "seed",
  "fps",
] as const;

export type VideoCanonicalParam = (typeof VIDEO_CANONICAL_PARAMS)[number];

/**
 * 默认别名：内部名 → 上游名。
 *
 * 只有 `duration → seconds` 进入默认值，原因是它是唯一在现有代码里
 * （本地直连 multipart、OpenAI 兼容生态）反复出现的差异；
 * 其余改名必须由渠道显式声明，避免「猜错字段名导致上游 400」。
 */
export const DEFAULT_VIDEO_PARAM_ALIASES: Record<string, string> = {
  duration: "seconds",
};

const PARAM_NAME_RE = /^[a-z][a-z0-9_]{0,40}$/;

/**
 * 读取渠道声明的映射表。
 *
 * `providerOptions.videoParamMap` 形状：`{ "<内部名>": "<上游名>" }`。
 * 非法键值（非字符串、不符合字段名规范）直接忽略，不抛错 —— 映射错误不应该
 * 让整个渠道不可用，但也不应该被静默当成有效配置，因此由调用方在审计里记录。
 */
export function readVideoParamMap(providerOptionsRaw: string): Record<string, string> {
  const options = safeOptions(providerOptionsRaw);
  const raw = options.videoParamMap;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};

  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    const from = key.trim();
    const to = value.trim();
    if (!PARAM_NAME_RE.test(from) || !PARAM_NAME_RE.test(to)) continue;
    if (from === to) continue;
    out[from] = to;
  }
  return out;
}

export interface VideoParamMapping {
  /** 实际发往上游的参数 */
  params: Record<string, unknown>;
  /** 内部名 → 上游名（仅包含真正发生改名的字段） */
  renamed: Record<string, string>;
  /** 被丢弃的字段（值为 undefined / null） */
  dropped: string[];
}

/**
 * 把内部参数映射成上游字段。
 *
 * 规则：
 * 1. `undefined` / `null` 一律丢弃（「没配置」不等于「显式传 null」）；
 * 2. 先应用默认别名，再应用渠道映射（渠道优先）；
 * 3. 改名后如果与已有键冲突，以改名后的值为准并记录在 renamed 里；
 * 4. 不做类型转换 —— 类型是模型 schema 的职责，这里只处理命名。
 */
export function mapVideoParamsForUpstream(
  params: Record<string, unknown>,
  providerOptionsRaw: string | null | undefined,
): VideoParamMapping {
  const aliases = { ...DEFAULT_VIDEO_PARAM_ALIASES, ...readVideoParamMap(providerOptionsRaw ?? "") };
  const out: Record<string, unknown> = {};
  const renamed: Record<string, string> = {};
  const dropped: string[] = [];

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) {
      dropped.push(key);
      continue;
    }
    const target = aliases[key] ?? key;
    if (target !== key) renamed[key] = target;
    out[target] = value;
  }

  return { params: out, renamed, dropped };
}

/** 反向查询：某个内部名最终会以什么字段发出去（用于管理与审计展示） */
export function upstreamFieldOf(internal: string, providerOptionsRaw: string | null | undefined): string {
  const aliases = { ...DEFAULT_VIDEO_PARAM_ALIASES, ...readVideoParamMap(providerOptionsRaw ?? "") };
  return aliases[internal] ?? internal;
}
