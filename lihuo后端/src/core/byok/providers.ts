import { env } from "../../env.ts";
import { ApiError } from "../../http/context.ts";
import { providerSupports } from "../channel/providers/index.ts";
import type { Operation } from "../channel/types.ts";

/**
 * BYOK 支持的 Provider。
 *
 * 与平台渠道共用同一套 Adapter（core/channel/providers），但 Base URL 的来源不同：
 * - 官方 Provider 有默认端点，用户可以不填（填了就按中转地址用，仍要过 SSRF 校验）
 * - newapi / custom 没有官方端点，必须由用户填写
 * - mock 仅非生产，用于本地联调与自动化测试
 */

export type ByokProvider = "openai" | "anthropic" | "gemini" | "newapi" | "custom" | "mock";

export const BYOK_PROVIDERS: ByokProvider[] = ["openai", "anthropic", "gemini", "newapi", "custom", "mock"];

const DEFAULT_BASE_URL: Record<ByokProvider, string> = {
  openai: "https://api.openai.com",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
  newapi: "",
  custom: "",
  mock: "mock://upstream",
};

const PROVIDER_LABEL: Record<ByokProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
  newapi: "New-API",
  custom: "自定义兼容接口",
  mock: "Mock（本地测试）",
};

export function parseByokProvider(value: unknown): ByokProvider {
  const raw = String(value ?? "");
  if (!BYOK_PROVIDERS.includes(raw as ByokProvider)) {
    throw new ApiError(400, "invalid_provider", `providerType 只能是 ${BYOK_PROVIDERS.join(" / ")}`);
  }
  const provider = raw as ByokProvider;
  if (provider === "mock" && !env.byok.allowMock) {
    throw new ApiError(400, "mock_not_allowed", "当前环境不允许使用 mock Provider");
  }
  return provider;
}

export function defaultBaseUrl(provider: ByokProvider): string {
  return DEFAULT_BASE_URL[provider];
}

export function baseUrlRequired(provider: ByokProvider): boolean {
  return provider === "newapi" || provider === "custom";
}

export function providerLabel(provider: ByokProvider): string {
  return PROVIDER_LABEL[provider] ?? provider;
}

/** Provider 与操作的匹配：能对话的不一定能做视频/语音 */
export function byokSupports(provider: ByokProvider, op: Operation): boolean {
  try {
    return providerSupports(provider, op);
  } catch {
    return false;
  }
}

export function providerCatalog(): Array<{
  value: ByokProvider;
  label: string;
  defaultBaseUrl: string;
  baseUrlRequired: boolean;
  editableBaseUrl: boolean;
}> {
  return BYOK_PROVIDERS.filter((provider) => provider !== "mock" || env.byok.allowMock).map((provider) => ({
    value: provider,
    label: providerLabel(provider),
    defaultBaseUrl: defaultBaseUrl(provider),
    baseUrlRequired: baseUrlRequired(provider),
    editableBaseUrl: provider !== "mock",
  }));
}
