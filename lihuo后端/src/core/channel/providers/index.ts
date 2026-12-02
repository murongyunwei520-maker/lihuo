import type { Operation, ProviderAdapter, ProviderType } from "../types.ts";
import { anthropicAdapter } from "./anthropic.ts";
import { geminiAdapter } from "./gemini.ts";
import { openAiAdapter, newApiAdapter, customAdapter } from "./openai.ts";
import { mockAdapter } from "./mock.ts";

const REGISTRY: Record<ProviderType, ProviderAdapter> = {
  openai: openAiAdapter,
  newapi: newApiAdapter,
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
  custom: customAdapter,
  mock: mockAdapter,
};

export function adapterFor(type: ProviderType): ProviderAdapter {
  return REGISTRY[type] ?? openAiAdapter;
}

export function providerSupports(type: ProviderType, op: Operation): boolean {
  try {
    return adapterFor(type).supports(op);
  } catch {
    return false;
  }
}

export { openAiAdapter, newApiAdapter, anthropicAdapter, geminiAdapter, customAdapter, mockAdapter };
