#!/usr/bin/env node
/**
 * 模型参数校验单元测试（不启动 HTTP、不连数据库）
 * 覆盖：enum 白名单 / supported=false / range 收敛与越界 / 非数字 / 缺省跳过 / 只读巡检。
 */

import { applyModelParams, inspectModelParams } from "../src/core/model-params.ts";
import { ApiError } from "../src/http/context.ts";

let pass = 0;
let fail = 0;
function check(name, ok, extra = "") {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

function model(constraints) {
  return {
    modelId: "test-model",
    capability: "video",
    supportedParameters: Object.keys(constraints),
    defaultParameters: {},
    constraints,
  };
}

function rejects(fn, code) {
  try {
    fn();
    return `no error, expected ${code}`;
  } catch (err) {
    if (!(err instanceof ApiError)) return `wrong error type: ${err?.constructor?.name}`;
    return err.code === code && err.status === 400 ? "" : `code=${err.code} status=${err.status}`;
  }
}

const video = model({
  aspect_ratio: { type: "enum", options: ["16:9", "9:16", "1:1"] },
  duration: { type: "range", min: 4, max: 15, step: 1 },
  resolution: { type: "enum", options: ["720p", "1080p"], supported: false },
});

const okEnum = applyModelParams(video, { aspect_ratio: "9:16" });
check("enum 合法值通过", okEnum.aspect_ratio === "9:16");

const numeric = applyModelParams(video, { duration: "8" });
check("range 字符串收敛为 number", numeric.duration === 8 && typeof numeric.duration === "number");

check("range 越界被拒绝", rejects(() => applyModelParams(video, { duration: 30 }), "invalid_parameter") === "");
check("range 非数字被拒绝", rejects(() => applyModelParams(video, { duration: "长" }), "invalid_parameter") === "");
check("enum 非选项值被拒绝", rejects(() => applyModelParams(video, { aspect_ratio: "2:1" }), "invalid_parameter") === "");
check("supported=false 即使值在选项内也拒绝", rejects(() => applyModelParams(video, { resolution: "1080p" }), "invalid_parameter") === "");

const missing = applyModelParams(video, { prompt: "hi" });
check("未提供的受约束参数不报错", missing.prompt === "hi" && missing.duration === undefined);
check("未在约束内的参数原样透传", applyModelParams(video, { prompt: "hi", seed: 42 }).seed === 42);

const input = { duration: 6 };
applyModelParams(video, input);
check("不修改入参", input.duration === 6);

check("巡检不抛错并返回问题列表", inspectModelParams(video, { duration: 99, aspect_ratio: "4:3" }).length === 2);
check("巡检对合法参数返回空列表", inspectModelParams(video, { duration: 10, aspect_ratio: "16:9" }).length === 0);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
