import { resolveCloudTarget } from "@/lib/cloud-channel";
import type { AiConfig, ModelCapability } from "@/stores/use-config-store";

export function createModelDeclaration(action: ModelCapability, target: string) {
    const source = JSON.stringify({ sdk: 2, action, target }, null, 2);
    modelDeclaration(source, action);
    return source;
}

export function modelDeclaration(source: string, capability: ModelCapability): string {
    let spec;
    try { spec = JSON.parse(source); } catch {
        throw new Error("请在模型编辑器中将旧脚本迁移为 SDK 2 声明，选择已授权的服务端模型");
    }
    if (!spec || spec.sdk !== 2 || spec.action !== capability || typeof spec.target !== "string"
        || !resolveCloudTarget(spec.target) || Object.keys(spec).some(key => !["sdk", "action", "target"].includes(key))) {
        throw new Error("模型声明必须包含 sdk、匹配的 action 和已选择的云端 target");
    }
    return spec.target;
}

export function pluginCloudConfig(source: string, capability: ModelCapability, config: AiConfig): AiConfig {
    const target = modelDeclaration(source, capability);
    return { ...config, channelMode: "cloud", model: target, [capability + "Model"]: target, apiKey: "", baseUrl: "" };
}
