// 视频 API 的正式公开入口：只导出业务 API，不导出测试路由工厂或内部实现。
// 实现位于 video-core；测试适配层直接使用内部实现，生产模块不转发测试能力。
export type {
    VideoGenerationResult,
    VideoGenerationTask,
    VideoGenerationTaskState,
    VideoGenerationRoute,
} from "./video-core";

export {
    requestVideoGeneration,
    waitForVideoGenerationTask,
    isVideoTaskFailed,
    resolveVideoGenerationRoute,
    createVideoGenerationTask,
    cancelCloudVideoTask,
    pollVideoGenerationTask,
    storeGeneratedVideo,
} from "./video-core";
