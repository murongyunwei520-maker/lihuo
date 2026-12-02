#!/usr/bin/env node
/**
 * P1 渠道单元测试（不启动 HTTP 服务）
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/channel-unit-test.mjs
 *
 * 覆盖：加权选路（含固定随机源）、健康排序、密钥 AAD/轮换、三家 Provider 的
 *       请求构造与响应/SSE 归一化。
 */

process.env.LIHUO_CHANNEL_KEY_SECRET = process.env.LIHUO_CHANNEL_KEY_SECRET || "unit-test-channel-secret-0123456789abcdef";
process.env.LIHUO_CHANNEL_ALLOW_PRIVATE_HOSTS = "true";

let pass = 0;
let fail = 0;
const failures = [];

function check(name, condition, extra = "") {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const { rankCandidates } = await import("../src/core/channel/router.ts");
const { encryptChannelSecret, decryptChannelSecret, channelAad, secretHint } = await import(
  "../src/core/channel/secret-box.ts"
);
const { anthropicAdapter } = await import("../src/core/channel/providers/anthropic.ts");
const { geminiAdapter } = await import("../src/core/channel/providers/gemini.ts");
const { openAiAdapter } = await import("../src/core/channel/providers/openai.ts");

function ctxOf(overrides = {}) {
  return {
    channel: {
      id: "ch_test",
      name: "test",
      provider_type: "openai",
      base_url: "https://api.example.com",
      api_key_cipher: null,
      api_key_hint: "",
      api_key_version: 1,
      api_key_updated_at: null,
      status: "enabled",
      priority: 100,
      weight: 100,
      max_concurrency: 4,
      timeout_ms: 120000,
      connect_timeout_ms: 10000,
      extra_headers: "{}",
      provider_options: "{}",
      health_status: "healthy",
      consecutive_failures: 0,
      last_health_check_at: null,
      last_error: null,
      source: "manual",
      created_at: 0,
      updated_at: 0,
      ...(overrides.channel ?? {}),
    },
    binding: {
      id: 1,
      channel_id: "ch_test",
      model_id: "m1",
      provider_model: "upstream-m1",
      enabled: 1,
      context_length: null,
      max_output_tokens: null,
      supports_streaming: 1,
      supports_vision: 0,
      supports_tools: 0,
      supports_video: 0,
      upstream_in_micros_per_1k: 0,
      upstream_out_micros_per_1k: 0,
      upstream_call_micros: 0,
      params_override: "{}",
      created_at: 0,
      updated_at: 0,
      ...(overrides.binding ?? {}),
    },
    apiKey: "sk-test",
    providerModel: "upstream-m1",
    logicalModel: "m1",
    ...overrides,
  };
}

function sseStream(frames) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
}

async function readAll(response) {
  return await response.text();
}

async function main() {
  console.log("\n[1] 选路算法");
  {
    const items = [
      { channelId: "low", priority: 50, weight: 100, health: "healthy" },
      { channelId: "high", priority: 200, weight: 1, health: "healthy" },
    ];
    const r = rankCandidates(items, () => 0.99);
    check("优先级高者胜出（与权重无关）", r.picked?.channelId === "high");

    const same = [
      { channelId: "a", priority: 100, weight: 1, health: "healthy" },
      { channelId: "b", priority: 100, weight: 3, health: "healthy" },
    ];
    check("权重 1:3，rand=0.2 命中 a", rankCandidates(same, () => 0.2).picked?.channelId === "a");
    check("权重 1:3，rand=0.3 命中 b", rankCandidates(same, () => 0.3).picked?.channelId === "b");
    check("同层多候选时原因标记 weighted", rankCandidates(same, () => 0.9).reason === "weighted");

    const zero = [
      { channelId: "z1", priority: 100, weight: 0, health: "healthy" },
      { channelId: "z2", priority: 100, weight: 0, health: "healthy" },
    ];
    check("权重全 0 时仍能兜底选出", Boolean(rankCandidates(zero, () => 0.5).picked));

    const degraded = [
      { channelId: "sick", priority: 100, weight: 100, health: "degraded" },
      { channelId: "ok", priority: 100, weight: 100, health: "healthy" },
    ];
    check("同优先级优先健康渠道", rankCandidates(degraded, () => 0.9).picked?.channelId === "ok");

    check("空候选返回 null", rankCandidates([], () => 0.5).picked === null);
  }

  console.log("\n[2] 密钥加密");
  {
    const aad = channelAad("ch_abc", 1);
    const cipher = encryptChannelSecret("sk-secret-value-1234", aad);
    check("密文格式为 v1.iv.tag.ct", cipher.startsWith("v1.") && cipher.split(".").length === 4);
    check("密文不含明文", !cipher.includes("sk-secret"));
    check("可解密回明文", decryptChannelSecret(cipher, aad) === "sk-secret-value-1234");
    check("hint 只留末 4 位", secretHint("sk-secret-value-1234") === "••••1234");

    let wrongAad = false;
    try {
      decryptChannelSecret(cipher, channelAad("ch_other", 1));
    } catch {
      wrongAad = true;
    }
    check("换渠道 ID 解密失败（AAD 绑定）", wrongAad);

    let wrongVersion = false;
    try {
      decryptChannelSecret(cipher, channelAad("ch_abc", 2));
    } catch {
      wrongVersion = true;
    }
    check("换密钥版本解密失败", wrongVersion);

    const cipher2 = encryptChannelSecret("sk-secret-value-1234", aad);
    check("同一明文两次加密结果不同（随机 IV）", cipher !== cipher2);
  }

  console.log("\n[3] OpenAI 兼容适配器");
  {
    const ctx = ctxOf();
    const req = openAiAdapter.buildChat(ctx, { messages: [{ role: "user", content: "hi" }], temperature: 0.2, maxTokens: 64 }, true);
    const body = JSON.parse(req.body);
    check("URL 指向 /v1/chat/completions", req.url === "https://api.example.com/v1/chat/completions");
    check("使用上游模型名", body.model === "upstream-m1");
    check("流式参数传递", body.stream === true && body.stream_options?.include_usage === true);
    check("温度与 max_tokens 透传", body.temperature === 0.2 && body.max_tokens === 64);
    check("Bearer 鉴权", req.headers.authorization === "Bearer sk-test");

    const normalized = openAiAdapter.normalizeChat({
      status: 200,
      headers: {},
      contentType: "application/json",
      requestId: "r1",
      body: Buffer.from(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 3, completion_tokens: 2 } })),
    });
    check("usage 归一化", normalized.usage.promptTokens === 3 && normalized.usage.completionTokens === 2);

    const custom = openAiAdapter.buildImage(ctx, {
      prompt: "cat",
      params: { size: "1024x1024" },
      files: [],
      multipart: false,
    });
    check("图片端点路径正确", custom.url.endsWith("/v1/images/generations"));
  }

  console.log("\n[4] Anthropic 适配器");
  {
    const ctx = ctxOf({ channel: { provider_type: "anthropic", base_url: "https://api.anthropic.com" } });
    const req = anthropicAdapter.buildChat(
      ctx,
      {
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "hello" },
        ],
        maxTokens: null,
        temperature: 0.5,
      },
      false,
    );
    const body = JSON.parse(req.body);
    check("system 抽到顶层字段", body.system === "be brief");
    check("messages 只保留对话角色", body.messages.length === 1 && body.messages[0].role === "user");
    check("max_tokens 有默认值（Anthropic 必填）", body.max_tokens === 1024);
    check("使用 x-api-key 鉴权", req.headers["x-api-key"] === "sk-test");
    check("带 anthropic-version", typeof req.headers["anthropic-version"] === "string");
    check("URL 指向 /v1/messages", req.url === "https://api.anthropic.com/v1/messages");

    const normalized = anthropicAdapter.normalizeChat({
      status: 200,
      headers: {},
      contentType: "application/json",
      requestId: null,
      body: Buffer.from(
        JSON.stringify({
          content: [
            { type: "text", text: "he" },
            { type: "text", text: "llo" },
          ],
          usage: { input_tokens: 7, output_tokens: 2 },
          stop_reason: "max_tokens",
        }),
      ),
    });
    const payload = JSON.parse(normalized.body.toString("utf8"));
    check("content block 合并为文本", payload.choices[0].message.content === "hello");
    check("stop_reason 映射为 length", payload.choices[0].finish_reason === "length");
    check("usage 字段映射", normalized.usage.promptTokens === 7 && normalized.usage.completionTokens === 2);
  }

  console.log("\n[5] Anthropic 流式归一化");
  {
    const stream = sseStream([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":11}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
    ]);
    const response = anthropicAdapter.normalizeStream({
      status: 200,
      headers: {},
      contentType: "text/event-stream",
      requestId: null,
      stream,
    });
    const text = await readAll(response);
    check("输出 OpenAI SSE 帧", text.includes('"delta":{"content":"Hi"}'));
    check("结束帧带 usage", text.includes('"prompt_tokens":11') && text.includes('"completion_tokens":3'));
  }

  console.log("\n[6] Gemini 适配器");
  {
    const ctx = ctxOf({ channel: { provider_type: "gemini", base_url: "https://generativelanguage.googleapis.com" } });
    const req = geminiAdapter.buildChat(
      ctx,
      {
        messages: [
          { role: "system", content: "be nice" },
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ],
        maxTokens: 128,
        temperature: 0.4,
      },
      true,
    );
    const body = JSON.parse(req.body);
    check("流式走 streamGenerateContent?alt=sse", req.url.includes(":streamGenerateContent?alt=sse"));
    check("模型名在 URL 中", req.url.includes("/models/upstream-m1:"));
    check("systemInstruction 独立", body.systemInstruction.parts[0].text === "be nice");
    check("assistant 映射为 model 角色", body.contents[1].role === "model");
    check("generationConfig 映射", body.generationConfig.maxOutputTokens === 128 && body.generationConfig.temperature === 0.4);
    check("x-goog-api-key 鉴权", req.headers["x-goog-api-key"] === "sk-test");

    const normalized = geminiAdapter.normalizeChat({
      status: 200,
      headers: {},
      contentType: "application/json",
      requestId: null,
      body: Buffer.from(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "hey" }, { text: "!" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
        }),
      ),
    });
    const payload = JSON.parse(normalized.body.toString("utf8"));
    check("parts 拼接为文本", payload.choices[0].message.content === "hey!");
    check("usageMetadata 映射", normalized.usage.promptTokens === 4 && normalized.usage.completionTokens === 2);

    const image = geminiAdapter.normalizeImage({
      status: 200,
      headers: {},
      contentType: "application/json",
      requestId: null,
      body: Buffer.from(
        JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "QUJD" } }] } }],
        }),
      ),
    });
    check("inlineData 转 b64_json", JSON.parse(image.body.toString("utf8")).data[0].b64_json === "QUJD");
  }

  console.log("\n[7] Gemini 流式归一化");
  {
    const stream = sseStream([
      'data: {"candidates":[{"content":{"parts":[{"text":"He"}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"llo"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2}}\n\n',
    ]);
    const response = geminiAdapter.normalizeStream({
      status: 200,
      headers: {},
      contentType: "text/event-stream",
      requestId: null,
      stream,
    });
    const text = await readAll(response);
    check("文本增量映射", text.includes('"content":"He"') && text.includes('"content":"llo"'));
    check("结束帧带 usage", text.includes('"prompt_tokens":5') && text.includes('"completion_tokens":2'));
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (failures.length) console.log("失败项：\n  - " + failures.join("\n  - "));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("单元测试异常：", err);
  process.exit(1);
});
