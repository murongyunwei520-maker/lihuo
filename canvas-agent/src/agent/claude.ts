import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { AGENT_PROMPT } from "../config.js";
import { createAgentLogWriter } from "../utils/agent-runtime.js";
import { errorMessage } from "../utils/value.js";
import type { AgentEmit } from "./types.js";

/** 使用 Claude CLI 执行一次带 Canvas Agent 工具的任务。 */
export function runClaudeTurn(prompt: string, emit: AgentEmit) {
    const fullPrompt = withAgentPrompt(prompt);
    if (!fullPrompt) return;
    const child = spawnAgent(fullPrompt, emit);
    if (child) pipeJsonLines(child, emit, "claude");
}

/** 为 Claude CLI 请求拼接 Canvas Agent 指令。 */
function withAgentPrompt(prompt: string) {
    return prompt.trim() ? `${AGENT_PROMPT}\n\n用户请求：${prompt}` : "";
}

/** 将 Claude CLI 的 JSON Lines 输出转换为 Agent 事件。 */
function pipeJsonLines(child: ReturnType<typeof spawn>, emit: AgentEmit, agent: string) {
    let out = "";
    const stderr = createAgentLogWriter((text) => emit("agent_log", { text }));
    child.stdout?.on("data", (chunk) => {
        out += chunk.toString();
        const lines = out.split(/\r?\n/);
        out = lines.pop() || "";
        lines.filter(Boolean).forEach((line) => {
            try {
                emit("agent_event", { agent, ...JSON.parse(line) });
            } catch {
                emit("agent_event", { agent, type: "raw", text: line });
            }
        });
    });
    child.stderr?.on("data", (chunk) => stderr.write(chunk.toString()));
    child.on("error", (error) => {
        stderr.flush();
        emit("agent_error", { message: error.message });
    });
    child.on("close", (code) => {
        stderr.flush();
        emit("agent_done", { agent, code });
    });
}

/** 启动外部 Agent CLI，并将同步启动异常转换为事件。 */
function spawnAgent(prompt: string, emit: AgentEmit) {
    try {
        const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--allowedTools", "mcp__infinite-canvas__*"];
        let command = "claude";
        if (process.platform === "win32") {
            const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
            const executable = dirs.map((dir) => path.join(dir, "claude.exe")).find(existsSync);
            const script = dirs.map((dir) => path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "cli.js")).find(existsSync);
            if (executable) command = executable;
            else if (script) { command = process.execPath; args.unshift(script); }
            else throw new Error("未找到 Claude 可执行程序或 npm 安装的 CLI");
        }
        const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true });
        child.stdin?.on("error", (error) => emit("agent_error", { message: error.message }));
        child.stdin?.end(prompt);
        return child;
    } catch (error) {
        emit("agent_error", { message: errorMessage(error) });
        return null;
    }
}
