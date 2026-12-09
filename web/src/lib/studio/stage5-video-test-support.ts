// 测试专用适配层：正式业务入口不接收 runtime / capsSnapshot / 开关覆盖。
// 本模块直接绑定内部实现，生产代码不 import 本文件。
import { fetchVideoCaps, listAccounts } from "@/services/api/doubao-bridge";
import { createVideoGenerationTask, storeGeneratedVideo, waitForVideoGenerationTask } from "@/services/api/video";
import { STAGE5_FORMAL_GENERATION_ENABLED, runStage5VideoPreflight } from "./stage5-workbench";
import { checkStage5VideoCaps } from "./stage5-video-caps";
import {
    regenerateStudioTaskInternal,
    runShotVideoInternal,
    runStage5VideoBatchInternal,
    toReferenceImages,
    type Stage5VideoBatchInput,
    type Stage5VideoBatchRuntime,
    type Stage5VideoUserOptions,
} from "./stage5-actions-core";
import { createMemoryStage5ReservationPort } from "./stage5-task-reservation";
import type { StudioTask } from "@/types/studio";

/** 浏览器回归必须读生产动作层同一份任务 store；避免测试脚本另起模块实例。 */
export { useStudioTasks } from "@/stores/use-studio-tasks";

/** 默认返回带 ftyp 头的假 MP4，只是测试环境替身；R3 的字节 / MIME / 容器校验仍走真实实现。 */
function fixtureVideoBlob() {
    const bytes = new Uint8Array(32);
    bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0);
    return new Blob([bytes], { type: "video/mp4" });
}

export function createStage5VideoTestApi(runtimeOverrides: Partial<Stage5VideoBatchRuntime>) {
    const runtime: Stage5VideoBatchRuntime = {
        formalGenerationEnabled: STAGE5_FORMAL_GENERATION_ENABLED,
        fetchVideoCaps,
        listAccounts,
        checkVideoCaps: checkStage5VideoCaps,
        createTask: createVideoGenerationTask,
        waitTask: waitForVideoGenerationTask,
        storeVideo: storeGeneratedVideo,
        resolveReferences: toReferenceImages,
        runPreflight: runStage5VideoPreflight,
        reservation: createMemoryStage5ReservationPort(),
        readVideoBlob: async () => fixtureVideoBlob(),
        probeVideoMetadata: async () => ({ ok: true, width: 720, height: 1280, durationMs: 10000 }),
        ...runtimeOverrides,
    };
    return {
        reservation: runtime.reservation,
        runtime,
        runShotVideo: (projectId: string, episodeId: string, shotId: string, options?: Stage5VideoUserOptions) =>
            runShotVideoInternal(projectId, episodeId, shotId, options, runtime),
        runStage5VideoBatch: (input: Stage5VideoBatchInput) => runStage5VideoBatchInternal(input, runtime),
        regenerateStudioTask: (task: StudioTask, options?: { confirmUnknown?: boolean }) =>
            regenerateStudioTaskInternal(task, options ?? {}, runtime),
    };
}
