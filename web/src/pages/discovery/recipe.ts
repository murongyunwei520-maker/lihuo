import { CLOUD_CHANNEL_ID } from "@/lib/cloud-channel";
import type { AiConfig } from "@/stores/use-config-store";

export type DiscoveryRecipe = { prompt: string; model: string; params?: Record<string, unknown> };

export function discoveryConfig(recipe: DiscoveryRecipe | undefined, kind: "image" | "video"): Partial<AiConfig> {
    if (!recipe?.model) return {};
    const model = `${CLOUD_CHANNEL_ID}::${recipe.model}`;
    const params = recipe.params ?? {};
    const config: Partial<AiConfig> = { channelMode: "cloud", systemPrompt: "" };
    const entries = kind === "image"
        ? Object.entries({ size: "size", quality: "quality", background: "background", n: "count" } as const)
        : Object.entries({ size: "size", aspect_ratio: "size", resolution: "vquality", duration: "videoSeconds", generate_audio: "videoGenerateAudio", watermark: "videoWatermark", mode: "videoMode" } as const);
    for (const [key, value] of entries) {
        const parameter = params[key];
        if (typeof parameter === "string" || typeof parameter === "number" || typeof parameter === "boolean") config[value] = String(parameter);
    }
    if (kind === "image") config.imageModel = model;
    else config.videoModel = model;
    return config;
}
