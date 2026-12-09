import { FFmpeg } from "@ffmpeg/ffmpeg";
import classWorkerURL from "@ffmpeg/ffmpeg/worker?worker&url";
import coreURL from "@ffmpeg/core?url";
import wasmURL from "@ffmpeg/core/wasm?url";
import type { CanvasNodeData } from "@/types/canvas";
import { getMediaBlob, uploadMediaFile } from "@/services/file-storage";

export async function mergeVideoFiles(files: Blob[], signal: AbortSignal, onProgress: (text: string) => void) {
    const ffmpeg = new FFmpeg();
    const abort = () => ffmpeg.terminate();
    signal.addEventListener("abort", abort, { once: true });
    try {
        signal.throwIfAborted();
        onProgress("加载视频处理器…");
        await ffmpeg.load({ classWorkerURL, coreURL, wasmURL });
        // 统一编码；音轨保留，没有音轨的片段补静音。
        for (let i = 0; i < files.length; i++) {
            signal.throwIfAborted();
            onProgress(`处理片段 ${i + 1}/${files.length}`);
            const input = new Uint8Array(await files[i].arrayBuffer());
            signal.throwIfAborted();
            await ffmpeg.writeFile(`in${i}`, input);
            const logs: string[] = [];
            const log = ({ message }: { message: string }) => logs.push(message);
            ffmpeg.on("log", log);
            await ffmpeg.exec(["-hide_banner", "-i", `in${i}`]).finally(() => ffmpeg.off("log", log));
            const hasAudio = logs.some((line) => /Stream.*Audio:/.test(line));
            const args = ["-i", `in${i}`];
            if (!hasAudio) args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
            args.push("-map", "0:v:0", "-map", hasAudio ? "0:a:0" : "1:a:0",
                "-vf", "scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1",
                "-r", "30", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-crf", "23",
                "-af", "apad", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", `part${i}.mp4`);
            if (await ffmpeg.exec(args) !== 0) throw new Error(`片段 ${i + 1} 转码失败`);
            await ffmpeg.deleteFile(`in${i}`);
        }
        onProgress("拼接视频…");
        await ffmpeg.writeFile("list.txt", files.map((_, i) => `file 'part${i}.mp4'`).join("\n"));
        if (await ffmpeg.exec(["-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy", "-movflags", "+faststart", "output.mp4"]) !== 0) throw new Error("视频合并失败");
        const data = await ffmpeg.readFile("output.mp4");
        if (typeof data === "string" || !data.length) throw new Error("未生成有效视频");
        return new Blob([new Uint8Array(data)], { type: "video/mp4" });
    } finally {
        signal.removeEventListener("abort", abort);
        ffmpeg.terminate();
    }
}
export async function mergeCanvasVideoNodes(clips: CanvasNodeData[], signal: AbortSignal, onProgress: (text: string) => void) {
    const files = await Promise.all(clips.map(async (clip) => {
        const key = clip.metadata?.storageKey;
        if (key) {
            const blob = await getMediaBlob(key);
            if (blob?.size) return blob;
        }
        const url = clip.metadata?.content;
        if (!url) throw new Error(`${clip.title} 没有视频产物`);
        const response = await fetch(url, { signal });
        if (!response.ok) throw new Error(`${clip.title} 下载失败`);
        const blob = await response.blob();
        if (!blob.size) throw new Error(`${clip.title} 的视频文件为空`);
        return blob;
    }));
    signal.throwIfAborted();
    const merged = await mergeVideoFiles(files, signal, onProgress);
    signal.throwIfAborted();
    return uploadMediaFile(merged, "video");
}
