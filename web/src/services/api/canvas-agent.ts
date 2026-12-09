import { request as businessRequest } from "./lihuo-server";
import i18n from "@/i18n";
import type { CanvasAgentSnapshot } from "@/lib/canvas/canvas-agent-ops";
import type { AgentReasoningEffort } from "@/stores/use-agent-store";

type AgentConfigResponse = { ok?: boolean; protocolVersion?: number; url?: string; token?: string; hasToken?: boolean };
const AGENT_MESSAGE_ASSET_PATTERN = /^agent-asset:([a-f0-9]{64})\/([a-f0-9]{64}\.(?:gif|jpe?g|png|webp))$/;

export class AgentApiError<T = unknown> extends Error {
    constructor(readonly status: number, readonly response: T & { code?: string; error?: string; msg?: string }) {
        super(response.error || response.msg || i18n.t("agent.state.requestFailed"));
        this.name = "AgentApiError";
    }
}

export type AgentSkillScope = "user" | "repo" | "system" | "admin";
export type AgentSkillInterface = { displayName?: string | null; shortDescription?: string | null; defaultPrompt?: string | null };
export type AgentSkillSummary = {
    name: string;
    description: string;
    shortDescription?: string | null;
    interface?: AgentSkillInterface | null;
    dependencies?: unknown;
    path: string;
    scope: AgentSkillScope;
    enabled: boolean;
    managed: boolean;
};
export type AgentSkillDetail = {
    name: string;
    description: string;
    instructions: string;
    interface?: AgentSkillInterface | null;
    path: string;
    managed: true;
    revision: string;
};
export type AgentSkillInput = { name?: string; description: string; instructions: string; interface?: AgentSkillInterface | null; expectedRevision?: string };
export type AgentSkillDraft = { name: string; displayName: string; description: string; instructions: string; shortDescription: string; defaultPrompt: string };
export type AgentSkillDraftInput = { source: "conversation" | "canvas"; threadId: string; clientId: string; model?: string; effort?: AgentReasoningEffort };
export type AgentSkillsResponse = { ok?: boolean; data?: AgentSkillSummary[]; errors?: unknown[] };
export type AgentSkillResponse = { ok?: boolean; data?: AgentSkillDetail };
export type AgentSkillDraftResponse = { ok?: boolean; data?: AgentSkillDraft };

export async function postState(endpoint: string, token: string, clientId: string, snapshot: CanvasAgentSnapshot | null) {
    try {
        const response = await agentFetch(endpoint, token, `/canvas/state?clientId=${encodeURIComponent(clientId)}`, {
            method: "POST", redirect: "error",
            headers: { "content-type": "application/json", "x-canvas-agent-token": token },
            body: JSON.stringify(snapshot ? { ...snapshot, hasCanvas: true } : { hasCanvas: false }),
        });
        return response.ok;
    } catch {
        return false;
    }
}

export async function activateAgentClient(endpoint: string, token: string, clientId: string) {
    try {
        await agentFetch(endpoint, token, `/canvas/activate?clientId=${encodeURIComponent(clientId)}`, { method: "POST", redirect: "error", headers: { "x-canvas-agent-token": token } });
    } catch {}
}

export async function postToolResult(endpoint: string, token: string, clientId: string, body: { requestId: string; result?: unknown; error?: string }) {
    await fetchAgentJson(endpoint, token, `/canvas/result?clientId=${encodeURIComponent(clientId)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

export async function postCodexApproval(endpoint: string, token: string, requestId: string, decision: "accept" | "acceptForSession" | "decline") {
    await fetchAgentJson(endpoint, token, "/agent/codex/approval", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId, decision }) });
}

export async function interruptCodexTurn(endpoint: string, token: string, threadId?: string) {
    await fetchAgentJson(endpoint, token, "/agent/codex/interrupt", jsonPost({ threadId }));
}

export async function acknowledgeCodexHistory(endpoint: string, token: string, threadId: string, turnIds: string[]) {
    await fetchAgentJson(endpoint, token, "/agent/codex/history/ack", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId, turnIds }) });
}

export async function revealAgentLocalFile(endpoint: string, token: string, path: string) {
    await fetchAgentJson(endpoint, token, "/agent/local-file/reveal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) });
}

export async function agentReadUrl(endpoint: string, token: string, clientId: string, resource: string, signal?: AbortSignal) {
    const config = await fetchAgentJson<{ deviceId?: string }>(endpoint, token, "/config", { signal });
    const grant = config.deviceId ? (await businessRequest<{grant:string}>(
        "/api/agent-devices/" + encodeURIComponent(config.deviceId) + "/read-grants",
        { ...jsonPost({clientId, resource}), signal, redirect:"error" })).grant : undefined;
    const { ticket } = await fetchAgentJson<{ ticket: string }>(endpoint, token, "/agent/read-ticket", {
        ...jsonPost({ clientId, resource, grant }), signal,
    });
    return `${endpoint}${resource}?${new URLSearchParams({ ticket, clientId })}`;
}

export async function fetchAgentMessageAsset(endpoint: string, token: string, clientId: string, value: string, signal: AbortSignal) {
    const match = AGENT_MESSAGE_ASSET_PATTERN.exec(value);
    if (!match) throw new Error("Invalid Agent asset");
    const ticketUrl = await agentReadUrl(endpoint, token, clientId, `/agent/message-assets/${match[1]}/${match[2]}`, signal);
    const res = await fetch(ticketUrl, { signal, redirect: "error", cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.blob();
}

export function fetchCodexSkills(endpoint: string, token: string, forceReload = false) {
    return fetchAgentJson<AgentSkillsResponse>(endpoint, token, `/agent/codex/skills${forceReload ? "?forceReload=1" : ""}`);
}

export function fetchCodexSkill(endpoint: string, token: string, name: string) {
    return fetchAgentJson<AgentSkillResponse>(endpoint, token, `/agent/codex/skills/${encodeURIComponent(name)}`);
}

export function createCodexSkill(endpoint: string, token: string, input: AgentSkillInput) {
    return fetchAgentJson<AgentSkillResponse>(endpoint, token, "/agent/codex/skills", jsonPost(input));
}

export function createCodexSkillDraft(endpoint: string, token: string, input: AgentSkillDraftInput) {
    return fetchAgentJson<AgentSkillDraftResponse>(endpoint, token, "/agent/codex/skills/draft", jsonPost(input));
}

export function updateCodexSkill(endpoint: string, token: string, name: string, input: AgentSkillInput) {
    return fetchAgentJson<AgentSkillResponse>(endpoint, token, `/agent/codex/skills/${encodeURIComponent(name)}`, jsonPost(input));
}

export function deleteCodexSkill(endpoint: string, token: string, name: string, expectedRevision: string) {
    return fetchAgentJson<{ ok?: boolean }>(endpoint, token, `/agent/codex/skills/${encodeURIComponent(name)}/delete`, jsonPost({ expectedRevision }));
}

export function setCodexSkillEnabled(endpoint: string, token: string, skill: Pick<AgentSkillSummary, "name" | "path">, enabled: boolean) {
    return fetchAgentJson<{ ok?: boolean }>(endpoint, token, `/agent/codex/skills/${encodeURIComponent(skill.name)}/enabled`, jsonPost({ ...skill, enabled }));
}

let httpClient: string | undefined;
export async function agentFetch(endpoint: string, token: string, path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("x-canvas-agent-token", token);
    if (path !== "/config" && path !== "/agent/read-ticket") {
        const configRes = await fetch(endpoint + "/config", { redirect:"error", signal:init.signal, cache:"no-store" });
        if (!configRes.ok) throw new Error("无法读取设备绑定状态");
        const {deviceId} = await configRes.json();
        if (deviceId) {
            const url = new URL(endpoint + path);
            const canonical = JSON.stringify([(init.method || "GET").toUpperCase(), url.pathname + url.search,
                typeof init.body === "string" && init.body ? JSON.parse(init.body) : null]);
            const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
            const resource = "http:" + Array.from(hash, n => n.toString(16).padStart(2,"0")).join("");
            const clientId = httpClient ??= crypto.randomUUID();
            const {grant} = await businessRequest<{grant:string}>("/api/agent-devices/" + encodeURIComponent(deviceId) + "/read-grants",
                { ...jsonPost({resource,clientId}), redirect:"error", signal:init.signal });
            headers.set("x-agent-grant",grant);
            headers.set("x-agent-client",clientId);
        }
    }
    return fetch(endpoint + path,{ ...init,headers,redirect:"error" });
}

export async function fetchAgentJson<T>(endpoint: string, token: string, path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    headers.set("x-canvas-agent-token", token);
    const res = await agentFetch(endpoint, token, path, { ...init, headers });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; msg?: string };
    if (!res.ok) throw new AgentApiError(res.status, data);
    return data;
}

export async function discoverAgentConfig(endpoint: string) {
    try {
        const res = await fetch(`${endpoint}/config`, { redirect: "error", cache: "no-store" });
        if (!res.ok) return null;
        const data = (await res.json()) as AgentConfigResponse;
        return data.ok ? data : null;
    } catch {
        return null;
    }
}

function jsonPost(body: unknown): RequestInit {
    return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}
