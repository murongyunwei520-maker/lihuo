// Stage 5.3.1 R3：视频结果文件严格校验。
// 只通过 storageKey 回读真实落盘文件，依次校验：字节数 → MIME → 容器特征 → 解码元数据。
// 任何一步失败都 fail-closed：不写正式版、不写候选版，也不自动重新生成。

export type Stage5VideoContainer = "mp4" | "webm" | "ogg" | "unknown";

export type Stage5VideoProbe = {
    ok: boolean;
    reason?: string;
    width?: number;
    height?: number;
    durationMs?: number;
};

export type Stage5VideoValidationInput = {
    storageKey?: string;
    bytes?: number;
    mimeType?: string;
};

export type Stage5VideoValidationDeps = {
    readBlob: (storageKey: string) => Promise<Blob | null | undefined>;
    probe: (blob: Blob) => Promise<Stage5VideoProbe>;
};

export type Stage5VideoValidationSuccess = {
    ok: true;
    storageKey: string;
    bytes: number;
    mimeType: string;
    container: Stage5VideoContainer;
    width?: number;
    height?: number;
    durationMs?: number;
};

export type Stage5VideoValidationFailure = { ok: false; reason: string };

export type Stage5VideoValidationResult = Stage5VideoValidationSuccess | Stage5VideoValidationFailure;

const VIDEO_MIME_PREFIX = "video/";
const GENERIC_MIME_TYPES = new Set(["", "application/octet-stream", "binary/octet-stream"]);

function normalizeMime(value: string | undefined) {
    return String(value || "").split(";")[0].trim().toLowerCase();
}

function expectedContainer(mime: string): Stage5VideoContainer {
    if (["video/mp4", "video/quicktime", "video/x-m4v", "application/mp4"].includes(mime)) return "mp4";
    if (["video/webm", "video/x-matroska"].includes(mime)) return "webm";
    if (mime === "video/ogg") return "ogg";
    return "unknown";
}

/** 读取文件头判断容器；不依赖扩展名。 */
export function sniffStage5VideoContainer(head: Uint8Array): Stage5VideoContainer {
    if (head.length >= 12
        && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
        return "mp4"; // ....ftyp
    }
    if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
        return "webm";
    }
    if (head.length >= 4 && head[0] === 0x4f && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53) {
        return "ogg";
    }
    return "unknown";
}

export function assertStage5VideoBasics(input: Stage5VideoValidationInput) {
    const storageKey = String(input.storageKey || "").trim();
    if (!storageKey) return { ok: false as const, reason: "视频未写入存储（storageKey 为空），不能写入镜头版本" };
    const bytes = input.bytes;
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
        return { ok: false as const, reason: `视频字节数无效（${String(input.bytes)}），不能写入镜头版本` };
    }
    const mimeType = normalizeMime(input.mimeType);
    if (mimeType && !mimeType.startsWith(VIDEO_MIME_PREFIX) && !GENERIC_MIME_TYPES.has(mimeType)) {
        return { ok: false as const, reason: `文件 MIME 不是视频（${mimeType}），不能写入镜头版本` };
    }
    return { ok: true as const, storageKey, bytes, mimeType };
}

/**
 * 生产校验：必须提供 readBlob（读回真实落盘文件）与 probe（浏览器解码元数据）。
 * 测试可以替换这两个环境边界，但字节数 / MIME / 容器特征始终真实执行。
 */
export async function validateStage5VideoFile(
    input: Stage5VideoValidationInput,
    deps: Stage5VideoValidationDeps,
): Promise<Stage5VideoValidationResult> {
    const basics = assertStage5VideoBasics(input);
    if (!basics.ok) return basics;
    const blob = await deps.readBlob(basics.storageKey).catch(() => null);
    if (!blob || !(blob instanceof Blob)) {
        return { ok: false, reason: "视频文件读取失败：storageKey 对应的文件不存在或不可读" };
    }
    if (!Number.isFinite(blob.size) || blob.size <= 0) {
        return { ok: false, reason: "视频文件为空（0 字节或大小未知）" };
    }
    const blobMime = normalizeMime(blob.type);
    if (blobMime && !blobMime.startsWith(VIDEO_MIME_PREFIX) && !GENERIC_MIME_TYPES.has(blobMime)) {
        return { ok: false, reason: `实际文件 MIME 不是视频（${blobMime}）` };
    }
    const head = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
    const container = sniffStage5VideoContainer(head);
    if (container === "unknown") {
        return { ok: false, reason: "无法识别视频容器特征（不是 MP4 / WebM / Ogg），可能已损坏或不是视频" };
    }
    const mimeForContainer = blobMime || basics.mimeType;
    for (const mime of [basics.mimeType, blobMime]) {
        const expected = expectedContainer(mime);
        if (expected !== "unknown" && expected !== container) {
            return { ok: false, reason: `MIME（${mime}）与文件容器（${container}）不一致` };
        }
    }
    const probe: Stage5VideoProbe = await deps.probe(blob).catch((error) => ({
        ok: false,
        reason: `视频解码探测失败：${error instanceof Error ? error.message : "未知错误"}`,
    }));
    if (!probe.ok) return { ok: false, reason: probe.reason || "视频无法解码或缺少有效画面" };
    if (!Number.isFinite(probe.width) || !probe.width || probe.width <= 0
        || !Number.isFinite(probe.height) || !probe.height || probe.height <= 0) {
        return { ok: false, reason: "视频缺少有效画面尺寸" };
    }
    if (!Number.isFinite(probe.durationMs) || !probe.durationMs || probe.durationMs <= 0) {
        return { ok: false, reason: "视频缺少有效时长" };
    }
    return {
        ok: true,
        storageKey: basics.storageKey,
        bytes: basics.bytes,
        mimeType: mimeForContainer || "video/mp4",
        container,
        width: probe.width,
        height: probe.height,
        durationMs: probe.durationMs,
    };
}

/** 浏览器解码元数据探测：要求能读到尺寸与时长；不能只靠扩展名或 MIME。 */
export function probeStage5VideoInBrowser(blob: Blob, timeoutMs = 8000): Promise<Stage5VideoProbe> {
    if (typeof document === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
        return Promise.resolve({ ok: false, reason: "当前环境不支持视频解码探测，按校验失败处理" });
    }
    const mime = normalizeMime(blob.type);
    const video = document.createElement("video");
    const url = URL.createObjectURL(blob);
    return new Promise<Stage5VideoProbe>((resolve) => {
        let settled = false;
        const finish = (result: Stage5VideoProbe) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            video.onloadedmetadata = null;
            video.onerror = null;
            try {
                video.removeAttribute("src");
                video.load();
            } catch {
                // 清理失败不影响校验结论。
            }
            URL.revokeObjectURL(url);
            resolve(result);
        };
        const timer = setTimeout(() => finish({ ok: false, reason: "视频元数据读取超时（8 秒）" }), timeoutMs);
        video.preload = "metadata";
        video.muted = true;
        video.playsInline = true;
        video.onloadedmetadata = () => {
            const width = video.videoWidth;
            const height = video.videoHeight;
            const duration = video.duration;
            const durationMs = Number.isFinite(duration) ? Math.round(duration * 1000) : NaN;
            if (!width || !height) {
                finish({ ok: false, reason: "视频没有有效画面尺寸" });
                return;
            }
            if (!Number.isFinite(durationMs) || durationMs <= 0) {
                finish({ ok: false, reason: "视频没有有效时长" });
                return;
            }
            if (mime && video.canPlayType(blob.type) === "") {
                finish({ ok: false, reason: `浏览器不支持该视频格式（${mime}）` });
                return;
            }
            finish({ ok: true, width, height, durationMs });
        };
        video.onerror = () => finish({ ok: false, reason: "浏览器无法解码该视频文件" });
        video.src = url;
    });
}
