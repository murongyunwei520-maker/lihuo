import { createVideoGenerationTask, waitForVideoGenerationTask, type VideoGenerationTask } from "@/services/api/video";
import { BridgeRequestError, getJob, listAccounts } from "@/services/api/doubao-bridge";
import { builtinProviderOf } from "@/constants/doubao-builtin";
import { resolveDoubaoAccountId } from "@/services/api/doubao-bridge-adapter";

// 只供画布普通视频生成使用；升级和短剧工作室不经过这里。
export async function generateCanvasVideo(
    config: Parameters<typeof createVideoGenerationTask>[0],
    prompt: string,
    images: Parameters<typeof createVideoGenerationTask>[2],
    options: Parameters<typeof createVideoGenerationTask>[3],
    onTask: (task: VideoGenerationTask) => void,
) {
    const tried = new Set<string>();
    let current = builtinProviderOf(config.videoModel || config.model) === 'doubao'
        ? { ...config, doubaoAccountId: await resolveDoubaoAccountId(String(config.doubaoAccountId || ''), 'doubao') }
        : config;
    for (;;) {
        let task: VideoGenerationTask | undefined;
        try {
            if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            task = await createVideoGenerationTask(current, prompt, images, options);
            onTask(task);
            return { task, result: await waitForVideoGenerationTask(current, task, options) };
        } catch (error) {
            if (options?.signal?.aborted || builtinProviderOf(current.videoModel || current.model) !== "doubao") throw error;
            const job = task?.provider === 'doubao' ? await getJob(task.id) : null;
            const rejectedQuota = job?.status === 'failed' && job.error?.reason === 'QUOTA_EXCEEDED';
            const cause = error instanceof Error && 'cause' in error ? error.cause : error;
            const preflightQuota = cause instanceof BridgeRequestError && cause.status === 400 && /额度不足，请手动换号/.test(cause.message);
            if (!rejectedQuota && !preflightQuota) throw error;
            const accounts = await listAccounts();
            const previous = job?.accountId || String(current.doubaoAccountId || "");
            if (!previous) throw error;
            tried.add(previous);
            const next = accounts.find(a => (a.provider || 'doubao') === 'doubao' && a.state.loggedIn && !tried.has(a.id) && !a.state.quotaBlocks?.some(b => b.capability === '视频生成'));
            if (!next) throw error;
            current = { ...config, doubaoAccountId: next.id };
            // 每个账号重新上传参考素材；不把前一账号的本地附件路径交给新账号。
        }
    }
}
