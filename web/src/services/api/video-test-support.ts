// 测试专用适配层：正式 createVideoGenerationTask 已拒绝 routeHooks。
// 本模块直接绑定内部实现，生产代码不 import 本文件。
import type { AiConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";
import {
    createVideoGenerationTaskInternal,
    type VideoMediaOptions,
    type VideoRouteHooks,
} from "./video-core";

export function createVideoGenerationTaskTestApi(routeHooks: VideoRouteHooks) {
    return (config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions) =>
        createVideoGenerationTaskInternal(config, prompt, references, { ...options, routeHooks });
}
