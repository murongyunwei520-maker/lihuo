import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { toolDescriptions, toolInputSchemas, toolNames, type ToolName } from "../canvas/schemas.js";
import { AGENT_PROMPT, loadConfig, type CanvasAgentConfig, VERSION } from "../config.js";

type CanvasAgentToolResponse = { ok?: boolean; result?: unknown; error?: string };

/** 启动通过标准输入输出通信的 MCP 服务。 */
export async function startMcpServer() {
    const config = loadConfig(true);
    const origin = localToolEndpoint(config.url).origin;
    const server = new McpServer({ name: "canvas-agent", version: VERSION }, { instructions: AGENT_PROMPT });
    toolNames.forEach((name) => registerCanvasTool(server, origin, config.token, name));
    await server.connect(new StdioServerTransport());
}

/** 向 MCP Server 注册单个 Canvas Agent 工具。 */
function registerCanvasTool(server: McpServer, origin: string, token: CanvasAgentConfig["token"], name: ToolName) {
    const schema = toolInputSchemas[name];
    server.registerTool(name, { description: toolDescriptions[name], inputSchema: schema.shape }, async (input: unknown) => {
        const result = await postCanvasAgentTool(origin, token, name, schema.parse(input));
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    });
}

export function localToolEndpoint(value: string) {
    const url = new URL(value);
    if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
        url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
        throw new Error("Canvas Agent MCP 仅连接本机回环 HTTP 服务");
    }
    return new URL("/api/tools", url);
}

/** 将 MCP 工具调用转发到本地 Canvas Agent HTTP 服务。 */
export async function postCanvasAgentTool(origin: string, token: CanvasAgentConfig["token"], name: ToolName, input: unknown) {
    const res = await fetch(localToolEndpoint(origin), {
        method: "POST", redirect: "error",
        headers: { "content-type": "application/json", "x-canvas-agent-token": token },
        body: JSON.stringify({ name, input }),
    });
    const body = (await res.json()) as CanvasAgentToolResponse;
    if (!res.ok || !body.ok) throw new Error(body.error || "tool call failed");
    return body.result;
}
