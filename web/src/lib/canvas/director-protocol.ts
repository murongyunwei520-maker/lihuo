/**
 * 3D 导演台与画布节点之间的消息协议（版本化）。
 *
 * v1（既有，必须继续兼容）：子应用只回 `captures[]`，每项仅 `{ dataUrl, fileName }`。
 * v2（本次新增）：`captures[]` 额外带 `shot`（机位/焦距/景别/构图/运镜），会话消息可回带资产引用。
 *
 * 兼容策略是"只加字段、不改语义"：
 * - 解析端同时接受 `protocolVersion` 与 `version`，缺失按 v1 处理；
 * - v2 字段全部可选，非法值逐项丢弃而不是整条报错（不能因为一个焦距写错就吞掉截图）；
 * - 发送端只声明愿意接受的版本，不要求子应用必须升级。
 *
 * 本文件零依赖（不 import 别名），便于用 node --experimental-strip-types 直接单测。
 */

export const DIRECTOR_PROTOCOL_VERSION = 2;

export type DirectorShotSize = "extreme-wide" | "wide" | "full" | "medium" | "close-up" | "extreme-close-up";

export interface DirectorShot {
    camera?: { position?: [number, number, number]; target?: [number, number, number]; fov?: number };
    /** 等效焦距，毫米。 */
    focalLength?: number;
    shotSize?: DirectorShotSize;
    composition?: string;
    movement?: string;
    durationMs?: number;
}

export interface DirectorAssets {
    characters?: string[];
    scenes?: string[];
    props?: string[];
}

export interface DirectorCapture {
    dataUrl?: string;
    fileName?: string;
    shot?: DirectorShot;
}

export type DirectorMessage =
    | { kind: "ready" }
    | { kind: "session" }
    | { kind: "captures"; version: number; captures: DirectorCapture[] }
    | null;

const SHOT_SIZES: DirectorShotSize[] = ["extreme-wide", "wide", "full", "medium", "close-up", "extreme-close-up"];

const SHOT_SIZE_LABEL: Record<DirectorShotSize, string> = {
    "extreme-wide": "大远景",
    wide: "远景",
    full: "全景",
    medium: "中景",
    "close-up": "近景",
    "extreme-close-up": "特写",
};

function num(value: unknown): number | undefined {
    const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : undefined;
}

function vec3(value: unknown): [number, number, number] | undefined {
    if (!Array.isArray(value) || value.length !== 3) return undefined;
    const [x, y, z] = value.map(num);
    if (x === undefined || y === undefined || z === undefined) return undefined;
    return [x, y, z];
}

function list(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim().slice(0, 80));
    return items.length ? items.slice(0, 24) : undefined;
}

/** 逐字段清洗：只保留能用的，范围按真实拍摄习惯钳制。 */
export function normalizeShot(input: unknown): DirectorShot | undefined {
    if (!input || typeof input !== "object") return undefined;
    const raw = input as Record<string, unknown>;
    const shot: DirectorShot = {};

    if (raw.camera && typeof raw.camera === "object") {
        const camera = raw.camera as Record<string, unknown>;
        const position = vec3(camera.position);
        const target = vec3(camera.target);
        const fov = num(camera.fov);
        if (position || target || fov !== undefined) {
            shot.camera = {
                ...(position ? { position } : {}),
                ...(target ? { target } : {}),
                ...(fov !== undefined ? { fov: Math.min(120, Math.max(5, fov)) } : {}),
            };
        }
    }

    const focal = num(raw.focalLength);
    if (focal !== undefined) shot.focalLength = Math.min(300, Math.max(8, Math.round(focal)));
    if (typeof raw.shotSize === "string" && SHOT_SIZES.includes(raw.shotSize as DirectorShotSize)) shot.shotSize = raw.shotSize as DirectorShotSize;
    if (typeof raw.composition === "string" && raw.composition.trim()) shot.composition = raw.composition.trim().slice(0, 40);
    if (typeof raw.movement === "string" && raw.movement.trim()) shot.movement = raw.movement.trim().slice(0, 40);
    const duration = num(raw.durationMs);
    if (duration !== undefined) shot.durationMs = Math.min(60_000, Math.max(200, Math.round(duration)));

    return Object.keys(shot).length ? shot : undefined;
}

export function normalizeAssets(input: unknown): DirectorAssets {
    if (!input || typeof input !== "object") return {};
    const raw = input as Record<string, unknown>;
    return { characters: list(raw.characters), scenes: list(raw.scenes), props: list(raw.props) };
}

export function parseDirectorMessage(data: unknown): DirectorMessage {
    if (!data || typeof data !== "object") return null;
    const message = data as { type?: unknown; payload?: unknown };
    if (typeof message.type !== "string") return null;

    if (message.type === "storyai:director-desk-ready") return { kind: "ready" };
    if (message.type === "storyai:director-desk-session") return { kind: "session" };
    if (message.type !== "storyai:director-desk-captures-sent") return null;

    const payload = (message.payload ?? {}) as { captures?: unknown; protocolVersion?: unknown; version?: unknown };
    const version = num(payload.protocolVersion) ?? num(payload.version) ?? 1;
    const items = Array.isArray(payload.captures) ? payload.captures : [];
    const captures = items
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item) => ({
            dataUrl: typeof item.dataUrl === "string" ? item.dataUrl : undefined,
            fileName: typeof item.fileName === "string" ? item.fileName.slice(0, 80) : undefined,
            shot: normalizeShot(item.shot),
        }));
    return { kind: "captures", version, captures };
}

function triplet(value?: [number, number, number]) {
    return value ? `(${value.map((item) => Math.round(item * 100) / 100).join(", ")})` : "";
}

/**
 * 把机位数据翻译成可直接喂给图片/视频模型的中文提示词。
 * 只输出有值的部分：缺焦距就不写焦距，不臆造。
 */
export function shotPrompt(shot: DirectorShot | undefined, assets: DirectorAssets = {}, index = 0): string {
    const parts: string[] = [];
    if (shot?.shotSize) parts.push(SHOT_SIZE_LABEL[shot.shotSize]);
    if (shot?.focalLength) parts.push(`${shot.focalLength}mm`);
    if (shot?.composition) parts.push(shot.composition);
    if (shot?.movement) parts.push(`运镜：${shot.movement}`);
    if (shot?.durationMs) parts.push(`时长约 ${(shot.durationMs / 1000).toFixed(1)}s`);

    if (shot?.camera?.position || shot?.camera?.target) {
        const from = triplet(shot?.camera?.position);
        const to = triplet(shot?.camera?.target);
        parts.push(`机位${from || ""}${to ? ` 看向 ${to}` : ""}`);
    }
    if (shot?.camera?.fov) parts.push(`视场角 ${shot.camera.fov}°`);

    const assetsLine = [assets.characters?.length ? `角色：${assets.characters.join("、")}` : "", assets.scenes?.length ? `场景：${assets.scenes.join("、")}` : "", assets.props?.length ? `道具：${assets.props.join("、")}` : ""]
        .filter(Boolean)
        .join("；");
    if (assetsLine) parts.push(assetsLine);

    const body = parts.join("，");
    if (!body) return "";
    return `镜头 ${index + 1}：${body}。`;
}

/** 供子应用读取的会话载荷；assets 只传 id/名称，不传任何凭证。 */
export function sessionPayload(nodeId: string, assets: DirectorAssets = {}) {
    return {
        type: "storyai:director-desk-session",
        payload: { instanceId: nodeId, theme: "dark", protocolVersion: DIRECTOR_PROTOCOL_VERSION, assets },
    };
}
