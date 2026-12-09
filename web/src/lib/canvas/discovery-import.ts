import { getNodeSpec } from "@/constant/canvas";
import { discoveryApi } from "@/services/api/lihuo-server";
import { useCanvasStore, type CanvasProject } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";

/**
 * 案例广场 ↔ 画布
 * ------------------------------------------------------------
 * 复用：后端 `GET /api/discovery/cases/:id/reuse` 已脱敏并重映射节点 / 连线 ID，
 * 这里只做「快照 → 画布节点 + 连线」的结构映射，不再实现第二套脱敏。
 * 快照里的字段一律当不可信：metadata 只保留白名单，类型不认识的节点直接跳过。
 */

const BUILTIN_TYPES: readonly string[] = Object.values(CanvasNodeType);

/** 快照节点 metadata 的白名单；其余字段（含任何凭证类）丢弃 */
const METADATA_WHITELIST = ["content", "prompt", "width", "height", "title", "model", "size", "quality", "background", "count", "seconds", "vquality", "generateAudio", "watermark", "videoMode"] as const;

export type DiscoverySnapshot = Awaited<ReturnType<typeof discoveryApi.reuse>>;

export type DiscoveryImportResult = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    /** 快照里无法识别、已跳过的节点数 */
    skipped: number;
    /** 两端任一节点被跳过而丢弃的连线数 */
    droppedEdges: number;
};

type RawRecord = Record<string, unknown>;

function asRecord(value: unknown): RawRecord {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as RawRecord) : {};
}

function finite(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** 只取白名单字段，且限定为 string / number，其余类型丢弃 */
function pickMetadata(source: RawRecord): CanvasNodeMetadata {
    const out: Record<string, unknown> = {};
    for (const key of METADATA_WHITELIST) {
        const value = source[key];
        if (typeof value === "string" || typeof value === "number") out[key] = value;
    }
    return out as CanvasNodeMetadata;
}

/**
 * 快照 → 画布节点 + 连线。
 * - 节点 ID 直接用后端返回的新 ID（后端已重映射，不会与现有画布冲突）
 * - type 只接受画布内置类型，其他（插件节点等）跳过并计数
 * - position / 尺寸缺失时退回节点规格的默认值
 */
export function mapSnapshotToCanvas(snapshot: DiscoverySnapshot): DiscoveryImportResult {
    const kept = new Set<string>();
    const nodes: CanvasNodeData[] = [];
    let skipped = 0;

    for (const raw of snapshot.nodes ?? []) {
        const node = asRecord(raw);
        const id = typeof node.id === "string" ? node.id : "";
        const type = typeof node.type === "string" ? node.type : "";
        if (!id || !BUILTIN_TYPES.includes(type)) {
            skipped += 1;
            continue;
        }
        kept.add(id);
        const spec = getNodeSpec(type);
        const position = asRecord(node.position);
        nodes.push({
            id,
            type,
            title: typeof node.title === "string" && node.title ? node.title : spec.title,
            position: { x: finite(position.x, 0), y: finite(position.y, 0) },
            width: finite(node.width, spec.width),
            height: finite(node.height, spec.height),
            metadata: pickMetadata(asRecord(node.metadata)),
        });
    }

    const connections: CanvasConnection[] = [];
    let droppedEdges = 0;
    for (const raw of snapshot.edges ?? []) {
        const edge = asRecord(raw);
        const from = typeof edge.source === "string" ? edge.source : "";
        const to = typeof edge.target === "string" ? edge.target : "";
        if (!kept.has(from) || !kept.has(to)) {
            droppedEdges += 1;
            continue;
        }
        connections.push({ id: typeof edge.id === "string" ? edge.id : `${from}-${to}`, fromNodeId: from, toNodeId: to });
    }

    return { nodes, connections, skipped, droppedEdges };
}

/**
 * 一键复用：拉取快照 → 建新画布项目 → 返回项目 id。
 * 没有任何可用节点时不建项目，返回 null。
 */
export async function reuseCaseToCanvas(caseId: string, title: string): Promise<{ projectId: string | null; result: DiscoveryImportResult }> {
    const snapshot = await discoveryApi.reuse(caseId);
    const result = mapSnapshotToCanvas(snapshot);
    if (!result.nodes.length) return { projectId: null, result };
    const projectId = useCanvasStore.getState().importProject({ title, nodes: result.nodes, connections: result.connections });
    return { projectId, result };
}

/**
 * 发布为案例：把画布导出成可发布的 workflow。
 * 与 mapSnapshotToCanvas 对称——只取类型 / 位置 / 尺寸 / 白名单 metadata，
 * 不带 storageKey、临时 blob: 地址或任何凭证。
 */
export function exportDiscoveryWorkflow(project: CanvasProject): { nodes: unknown[]; edges: unknown[] } {
    const nodes = project.nodes
        .filter((node) => BUILTIN_TYPES.includes(node.type))
        .map((node) => ({
            id: node.id,
            type: node.type,
            title: node.title,
            position: { x: node.position.x, y: node.position.y },
            width: node.width,
            height: node.height,
            metadata: pickMetadata(asRecord(node.metadata)),
        }));
    const ids = new Set(nodes.map((node) => node.id as string));
    const edges = project.connections
        .filter((connection) => ids.has(connection.fromNodeId) && ids.has(connection.toNodeId))
        .map((connection) => ({ id: connection.id, source: connection.fromNodeId, target: connection.toNodeId }));
    return { nodes, edges };
}
