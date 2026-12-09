import { decodeResponse, request, requestResponse } from "./lihuo-server";

export type AgentMode = "auto" | "step" | "plan" | "chat";
export type AgentStatus = "ready" | "running" | "plan" | "approval" | "tool" | "applying" | "done" | "failed" | "cancelled";
export type AgentCanvasTool = { id: string; name: "canvas_add_node"; title: string; text: string; nodeId: string }
    | { id: string; name: "canvas_merge_video"; nodeIds: string[]; nodeId: string }
    | { id: string; name: "canvas_connect_nodes"; fromNodeId: string; toNodeId: string };
export type AgentThread = {
    id: string; projectId: string; title: string; revision: number;
    items: Array<{ id: string; turnId: string; role: "user" | "assistant" | "plan" | "tool"; text: string; nodeIds?: string[]; attachments?: Array<{ key: string; name: string }> }>;
    turn?: { id: string; status: AgentStatus; tool?: AgentCanvasTool; spent: number; budget: number; error?: string };
};
export type AgentOptions = {
    models: Array<{ id: string; name: string; description: string; tier: string; allowed: boolean; tools: boolean; vision: boolean;
        price: { inCentsPer1k: number; outCentsPer1k: number }; contextLength: number; maxOutputTokens: number }>;
    skills: Array<{ id: string; name: string; description: string }>;
    enabled: boolean; maxTurnCents: number; collaborate: boolean;
};
export type AgentSettings = {
    systemPrompt: string; preferredModel: string; backupModel: string; collaboratorModel: string;
    skillIds: string[]; maxModelCalls: number; maxTurnCents: number; projectMemory: boolean;
};
type AgentEvent = { thread: AgentThread } | { threadId: string; turnId: string; itemId: string; delta: string };
const root = "/api/movra-agent";
const threadPath = (id: string) => `${root}/threads/${encodeURIComponent(id)}`;

export const movraAgent = {
    options: () => request<AgentOptions>(`${root}/options`),
    history: (project: string, page: number) =>
        request<{ items: Array<Pick<AgentThread, "id" | "title">> }>(`${root}/threads?${new URLSearchParams({ project, page: String(page) })}`),
    thread: (id: string) => request<AgentThread>(threadPath(id)),
    turn: (id: string, input: object) => request<AgentThread>(`${threadPath(id)}/turns`, { method: "POST", body: JSON.stringify(input) }),
    async action(
        thread: AgentThread, action: string, signal: AbortSignal, onEvent: (event: AgentEvent) => void, extra?: object,
    ): Promise<AgentThread> {
        const res = await requestResponse(`${threadPath(thread.id)}/actions`, {
            method: "POST", body: JSON.stringify({ action, revision: thread.revision, turnId: thread.turn?.id, ...extra }), signal,
        });
        if (!res.ok || !res.body || !res.headers.get("content-type")?.includes("application/x-ndjson")) {
            return decodeResponse<AgentThread>(res);
        }
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let text = "";
        let current = thread;
        let itemId: string | undefined;
        try {
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                text += value;
                const lines = text.split("\n");
                text = lines.pop() ?? "";
                for (const line of lines) {
                    if (!line) continue;
                    const event = JSON.parse(line) as AgentEvent;
                    if ("thread" in event) {
                        if (event.thread.id !== thread.id || event.thread.turn?.id !== thread.turn?.id) continue;
                        current = event.thread;
                    } else {
                        if (event.threadId !== thread.id || event.turnId !== thread.turn?.id || (itemId && itemId !== event.itemId)) continue;
                        itemId = event.itemId;
                    }
                    onEvent(event);
                }
            }
            if (text || current.turn?.status === "running") throw new Error("连接已中断，请重新加载当前任务");
            return current;
        } finally {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
    },
    settings: () => request<AgentSettings>("/api/admin/movra-agent"),
    saveSettings: (input: AgentSettings) => request<AgentSettings>("/api/admin/movra-agent", { method: "PUT", body: JSON.stringify(input) }),
    usage: () => request<{ calls: number; cents: number; input: number; output: number }>("/api/admin/movra-agent/usage"),
};
