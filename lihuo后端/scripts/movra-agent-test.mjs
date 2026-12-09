import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

// 可控协议对端，只测试真实 HTTP、流式解析、工具分派、持久化与账本。
// 供应商模型质量及第三方生产凭证需另行验收。
const calls = [];
let holding;
const startedHold = new Promise((resolve) => { holding = resolve; });
const upstream = createServer(async (req, res) => {
  const buffers = [];
  for await (const chunk of req) buffers.push(chunk);
  const call = JSON.parse(Buffer.concat(buffers).toString());
  calls.push(call);
  const isToolResult = call.messages.some((message) => message.role === "tool");
  const asksForTool = call.messages.some((message) => JSON.stringify(message.content).includes("写入画布"));
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (data) => res.write(`data: ${JSON.stringify(data)}\r\n\r\n`);
  if (String(call.messages.at(-1)?.content).startsWith("hold-stream")) {
    send({ choices: [{ delta: { content: "运行中" } }] });
    holding();
    return;
  }
  if (call.tools && asksForTool && !isToolResult) {
    send({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_test", function: { name: "canvas_add_node", arguments: '{"title":"分镜",' } }] } }] });
    send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"text":"第一镜"}' } }] }, finish_reason: "tool_calls" }] });
  } else {
    send({ choices: [{ delta: { content: "镜头计划" } }] });
    send({ choices: [{ delta: { content: "已整理。" }, finish_reason: "stop" }] });
  }
  send({ usage: { prompt_tokens: 100, completion_tokens: 100 } });
  res.end("data: [DONE]\r\n\r\n");
});
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
process.env.NEW_API_BASE_URL = `http://127.0.0.1:${upstream.address().port}`;
process.env.NEW_API_KEY = "protocol-fixture";
process.env.LIHUO_MOCK_GATEWAY = "false";
process.env.LIHUO_DB_DRIVER = "sqlite";
process.env.MAX_CONCURRENT_PER_USER = "1";

const { useMemoryDb, rawDb, closeDb } = await import("../src/db.ts");
const { env } = await import("../src/env.ts");
const { buildApp } = await import("../src/app.ts");
const { createSession } = await import("../src/core/session.ts");
const { createModel } = await import("../src/core/registry.ts");
useMemoryDb();
const db = rawDb();
const app = await buildApp();
const root = "/api/movra-agent";

try {
  for (const [username, role] of [["agent_admin", "admin"], ["agent_other", "user"]]) {
    db.prepare("INSERT INTO users (username,password_hash,role,status,quota_cents,created_at,updated_at) VALUES (?,?,?,'active',500,1,1)")
      .run(username, "fixture", role);
  }
  for (const modelId of ["creative", "planner", "restricted"]) {
    await createModel({ modelId, capability: "text", streaming: true, supportsTools: true, contextLength: 4096, maxOutputTokens: 512, enabled: true,
      price: { inCentsPer1k: 1, outCentsPer1k: 1 } });
  }
  db.exec("UPDATE models SET access_tier = 'admin' WHERE model_id = 'restricted'");
  const csrf = "integration-csrf";
  const adminToken = await createSession(1, null, null);
  const otherToken = await createSession(2, null, null);
  const headers = (token = adminToken) => ({
    cookie: `${env.sessionCookieName}=${token}; ${env.csrf.cookieName}=${csrf}`,
    [env.csrf.headerName]: csrf,
  });
  const request = (method, url, payload, token) => app.inject({ method, url, headers: headers(token), payload });
  const json = async (method, url, payload, token) => {
    const reply = await request(method, url, payload, token);
    assert.equal(reply.statusCode, 200, reply.payload);
    return reply.json().data;
  };
  const config = {
    preferredModel: "creative", collaboratorModel: "planner", backupModel: "", maxModelCalls: 5, maxTurnCents: 30, projectMemory: true,
  };
  assert.equal((await app.inject({ method: "GET", url: `${root}/options` })).statusCode, 401);
  assert.equal((await request("PUT", "/api/admin/movra-agent", config, otherToken)).statusCode, 403);
  assert.equal((await app.inject({ method: "PUT", url: "/api/admin/movra-agent", headers: { cookie: `${env.sessionCookieName}=${adminToken}` }, payload: config })).statusCode, 403);
  await json("PUT", "/api/admin/movra-agent", config);
  const options = await json("GET", `${root}/options`, undefined, otherToken);
  assert.equal(options.models.find((model) => model.id === "restricted").allowed, false);

  const open = async (mode, { budget = 30, collaborate = false, prompt = "请把分镜写入画布" } = {}) => {
    const id = randomUUID();
    const payload = { turnId: randomUUID(), project: "agent-test-canvas", revision: 0, prompt, model: "auto", skill: "auto", mode, budget, collaborate };
    const path = `${root}/threads/${id}`;
    const thread = await json("POST", `${path}/turns`, payload);
    const replay = await json("POST", `${path}/turns`, payload);
    assert.equal(replay.items.length, 1);
    assert.equal((await request("POST", `${path}/turns`, { ...payload, prompt: "不同的需求" })).statusCode, 409);
    assert.equal((await request("GET", path, undefined, otherToken)).statusCode, 404);
    return thread;
  };
  const payloadOf = (thread, action, extra) => ({ turnId: thread.turn.id, revision: thread.revision, action, ...extra });
  const pathOf = (thread) => `${root}/threads/${thread.id}/actions`;
  const act = (thread, action, extra) => json("POST", pathOf(thread), payloadOf(thread, action, extra));
  const next = async (thread) => {
    const reply = await request("POST", pathOf(thread), payloadOf(thread, "next"));
    assert.equal(reply.statusCode, 200, reply.payload);
    assert.match(reply.headers["content-type"], /application\/x-ndjson/);
    return reply.payload.trim().split("\n").map((line) => JSON.parse(line));
  };

  const chat = await open("chat");
  const streamed = await next(chat);
  assert.equal(streamed[0].thread.turn.status, "running");
  assert.equal(streamed.filter((entry) => entry.delta).map((entry) => entry.delta).join(""), "镜头计划已整理。");
  assert.equal(streamed.at(-1).thread.turn.status, "done");
  assert.equal(calls.at(-1).tools, undefined);

  const denied = await open("auto", { budget: 0 });
  const before = calls.length;
  assert.equal((await next(denied)).at(-1).thread.turn.status, "failed");
  assert.equal(calls.length, before);

  let step = (await next(await open("step"))).at(-1).thread;
  const tool = { project: step.projectId, toolId: step.turn.tool.id };
  assert.equal(step.turn.status, "approval");
  assert.equal((await request("POST", pathOf(step), payloadOf(step, "claim", tool))).statusCode, 409);
  step = await act(step, "approve");
  const claims = await Promise.all([1, 2].map(() => request("POST", pathOf(step), payloadOf(step, "claim", tool))));
  assert.deepEqual(claims.map((response) => response.statusCode).sort(), [200, 409]);
  step = await act(claims.find((response) => response.statusCode === 200).json().data, "result", { ...tool, applied: true });
  step = (await next(step)).at(-1).thread;
  assert.equal(step.turn.status, "done");
  assert.equal(step.turn.spent, 4);
  assert.equal(calls.at(-1).messages.at(-1).role, "tool");
  assert.equal(step.items.find((item) => item.role === "tool").nodeIds.length, 1);
  assert.equal((await json("GET", `${root}/threads/${step.id}`)).items.length, step.items.length);

  const plan = (await next(await open("plan"))).at(-1).thread;
  assert.equal(plan.turn.status, "plan");
  assert.equal(calls.at(-1).tools, undefined);
  assert.equal(plan.items.some((item) => item.role === "plan"), true);
  const plannedTool = (await next(await act(plan, "approve"))).at(-1).thread;
  assert.equal(plannedTool.turn.status, "tool");
  assert.equal((await act(plannedTool, "cancel")).turn.status, "cancelled");

  const collaboration = (await next(await open("auto", { collaborate: true }))).at(-1).thread;
  assert.equal(collaboration.turn.status, "ready");
  assert.equal(calls.at(-1).model, "planner");
  const automatic = (await next(collaboration)).at(-1).thread;
  assert.equal(automatic.turn.status, "tool");
  assert.equal(calls.at(-1).model, "creative");

  const holdingThread = await open("chat", { prompt: "hold-stream" });
  const pending = next(holdingThread);
  await startedHold;
  const contender = await open("chat");
  assert.equal((await request("POST", pathOf(contender), payloadOf(contender, "next"))).statusCode, 429);
  const running = await json("GET", `${root}/threads/${holdingThread.id}`);
  assert.equal(running.turn.status, "running");
  assert.equal((await act(running, "cancel")).turn.status, "cancelled");
  assert.equal((await pending).at(-1).thread.turn.status, "cancelled");

  const usage = await json("GET", "/api/admin/movra-agent/usage");
  assert.equal(usage.calls, calls.length - 1);
  assert.equal(usage.cents, usage.calls * 2);
  console.log("Movra Agent: authentication, CSRF, isolation, model-eligibility, budget, streaming, persistence, tool approval, claim concurrency, plan, cancellation, collaboration and accounting passed");
} finally {
  await app.close();
  closeDb();
  upstream.closeAllConnections();
  upstream.close();
}
