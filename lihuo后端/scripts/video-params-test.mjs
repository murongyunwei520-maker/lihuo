/**
 * Phase 5 P0-2 单元测试：视频参数内部命名与上游映射。
 *
 * 不连数据库、不发上游请求：
 * - `mapVideoParamsForUpstream` 是纯函数；
 * - `pickParams` 也是纯函数（只依赖模型声明），用假模型对象即可验证白名单。
 */
import assert from "node:assert/strict";
import { CAPABILITY_PARAMS, pickParams } from "../src/core/registry.ts";
import {
  DEFAULT_VIDEO_PARAM_ALIASES,
  VIDEO_CANONICAL_PARAMS,
  mapVideoParamsForUpstream,
  readVideoParamMap,
  upstreamFieldOf,
} from "../src/core/channel/video-params.ts";

let pass = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push({ name, message: error.message });
    console.log(`  ✗ ${name} — ${error.message}`);
  }
}

console.log("\n[V1] 内部参数清单");
{
  check("清单无重复", () => {
    assert.equal(new Set(VIDEO_CANONICAL_PARAMS).size, VIDEO_CANONICAL_PARAMS.length);
  });
  check("清单覆盖画布配置的九项", () => {
    for (const key of ["duration", "size", "aspect_ratio", "resolution", "generate_audio", "watermark", "mode", "seed", "fps"]) {
      assert.ok(VIDEO_CANONICAL_PARAMS.includes(key), `缺少 ${key}`);
    }
  });
  check("模型默认白名单与清单一致", () => {
    assert.deepEqual([...CAPABILITY_PARAMS.video].sort(), [...VIDEO_CANONICAL_PARAMS].sort());
  });
}

console.log("\n[V2] 默认映射");
{
  check("duration 默认映射为 seconds", () => {
    assert.equal(DEFAULT_VIDEO_PARAM_ALIASES.duration, "seconds");
  });

  const mapped = mapVideoParamsForUpstream(
    { duration: 8, size: "1280x720", aspect_ratio: "16:9", resolution: "720p", generate_audio: true, watermark: false, mode: "frames", seed: 42 },
    null,
  );
  check("duration 被改名", () => assert.equal(mapped.params.seconds, 8));
  check("原始 duration 不再出现", () => assert.equal("duration" in mapped.params, false));
  check("其余字段原样透传", () => {
    assert.equal(mapped.params.size, "1280x720");
    assert.equal(mapped.params.aspect_ratio, "16:9");
    assert.equal(mapped.params.resolution, "720p");
    assert.equal(mapped.params.generate_audio, true);
    assert.equal(mapped.params.watermark, false);
    assert.equal(mapped.params.mode, "frames");
    assert.equal(mapped.params.seed, 42);
  });
  check("renamed 记录真实改名", () => assert.deepEqual(mapped.renamed, { duration: "seconds" }));
}

console.log("\n[V3] 渠道自定义映射");
{
  const options = JSON.stringify({ videoParamMap: { aspect_ratio: "ratio", resolution: "resolution_name" } });
  const mapped = mapVideoParamsForUpstream({ duration: 5, aspect_ratio: "9:16", resolution: "1080p" }, options);
  check("渠道映射生效", () => {
    assert.equal(mapped.params.seconds, 5);
    assert.equal(mapped.params.ratio, "9:16");
    assert.equal(mapped.params.resolution_name, "1080p");
  });
  check("渠道映射优先于默认别名", () => {
    const override = JSON.stringify({ videoParamMap: { duration: "length_seconds" } });
    const out = mapVideoParamsForUpstream({ duration: 4 }, override);
    assert.equal(out.params.length_seconds, 4);
    assert.equal("seconds" in out.params, false);
  });
  check("非法映射被忽略", () => {
    const parsed = readVideoParamMap(JSON.stringify({ videoParamMap: { "bad key": "x", ok: "Not-A-Field", fine: "fine_value" } }));
    assert.deepEqual(parsed, { fine: "fine_value" });
  });
  check("非对象映射不抛错", () => {
    assert.deepEqual(readVideoParamMap(JSON.stringify({ videoParamMap: ["x"] })), {});
    assert.deepEqual(readVideoParamMap("not-json"), {});
  });
  check("upstreamFieldOf 与映射一致", () => {
    assert.equal(upstreamFieldOf("duration", null), "seconds");
    assert.equal(upstreamFieldOf("size", null), "size");
    assert.equal(upstreamFieldOf("aspect_ratio", options), "ratio");
  });
}

console.log("\n[V4] 空值与丢弃");
{
  const mapped = mapVideoParamsForUpstream({ duration: 5, size: undefined, watermark: null, seed: 0 }, null);
  check("undefined/null 被丢弃", () => {
    assert.equal("size" in mapped.params, false);
    assert.equal("watermark" in mapped.params, false);
    assert.deepEqual(mapped.dropped.sort(), ["size", "watermark"]);
  });
  check("0 与 false 不会被丢弃", () => {
    assert.equal(mapped.params.seed, 0);
  });

  const falsy = mapVideoParamsForUpstream({ generate_audio: false, watermark: false }, null);
  check("false 保留", () => {
    assert.equal(falsy.params.generate_audio, false);
    assert.equal(falsy.params.watermark, false);
  });
}

console.log("\n[V5] 模型白名单");
{
  const model = { modelId: "demo-video", supportedParameters: [...CAPABILITY_PARAMS.video] };
  const accepted = pickParams(model, { prompt: "x", duration: 5, size: "1280x720", generate_audio: true }, ["prompt"]);
  check("清单内参数全部通过", () => {
    assert.equal(accepted.duration, 5);
    assert.equal(accepted.size, "1280x720");
    assert.equal(accepted.generate_audio, true);
  });
  check("prompt 始终允许", () => assert.equal(accepted.prompt, "x"));

  let error = null;
  try {
    pickParams(model, { prompt: "x", unknown_param: 1 }, ["prompt"]);
  } catch (err) {
    error = err;
  }
  check("清单外参数明确报错", () => {
    assert.ok(error, "应当抛错");
    assert.equal(error.code, "unsupported_parameter");
    assert.match(error.message, /unknown_param/);
  });

  const narrow = { modelId: "narrow", supportedParameters: ["duration"] };
  let narrowError = null;
  try {
    pickParams(narrow, { prompt: "x", size: "1280x720" }, ["prompt"]);
  } catch (err) {
    narrowError = err;
  }
  check("窄白名单不会盲目放行 size", () => {
    assert.ok(narrowError);
    assert.equal(narrowError.code, "unsupported_parameter");
  });
}

console.log(`\n结果：${pass} 通过 / ${failures.length} 失败`);
if (failures.length) {
  for (const failure of failures) console.error(` - ${failure.name}: ${failure.message}`);
  process.exit(1);
}
