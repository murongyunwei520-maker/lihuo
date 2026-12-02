#!/usr/bin/env node
/**
 * provider_request_id 持久化测试
 *
 * 用法：
 *   node --experimental-sqlite scripts/provider-request-id-test.mjs <baseUrl> <dbPath>
 *
 * 断言：
 * - 创建视频任务后，tasks.provider_task_id 与 provider_request_id 都有值；
 * - 该字段不通过任务接口暴露给普通用户；
 * - 任务接口原有字段不受影响。
 */

import { DatabaseSync } from "node:sqlite";

const BASE = (process.argv[2] || "").replace(/\/+$/, "");
const DB_PATH = process.argv[3];
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS;

if (!BASE || !DB_PATH || !ADMIN_PASS) {
  console.error("用法：ADMIN_PASS=... node --experimental-sqlite scripts/provider-request-id-test.mjs <baseUrl> <dbPath>");
  process.exit(2);
}

const jar = new Map();
const csrf = () => (jar.get("lihuo_csrf") ?? "").replace("lihuo_csrf=", "");
async function call(method, path, body) {
  const headers = {};
  if (jar.size) headers.cookie = [...jar.values()].join("; ");
  if (!["GET", "HEAD"].includes(method) && csrf()) headers["x-csrf-token"] = csrf();
  let payload;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, { method, headers, body: payload });
  for (const raw of res.headers.getSetCookie?.() ?? []) {
    const pair = raw.split(";")[0];
    const name = pair.split("=")[0];
    if (name === "lihuo_session" || name === "lihuo_csrf") jar.set(name, pair);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, json, text };
}

const results = [];
const check = (name, ok, extra = "") => {
  results.push(ok);
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || !extra ? "" : ` — ${extra}`}`);
};

await call("POST", "/api/auth/login", { username: ADMIN_USER, password: ADMIN_PASS });
const created = await call("POST", "/api/generate/video-generations", { model: "demo-video", prompt: "request-id test" });
check("创建视频任务成功", created.status === 202 && Boolean(created.json?.data?.taskId), created.text.slice(0, 140));
const taskId = created.json?.data?.taskId;

const db = new DatabaseSync(DB_PATH);
const row = db.prepare(`SELECT provider_task_id, provider_request_id FROM tasks WHERE id = ?`).get(taskId);
check("provider_task_id 已保存", Boolean(row?.provider_task_id), JSON.stringify(row));
check("provider_request_id 已保存", Boolean(row?.provider_request_id), JSON.stringify(row));
db.close();

const detail = await call("GET", `/api/tasks/${taskId}`);
check("任务接口可用", detail.status === 200, `status=${detail.status}`);
check(
  "不向普通用户暴露 provider_request_id",
  detail.json?.data ? !("providerRequestId" in detail.json.data) && !("provider_request_id" in detail.json.data) : false,
  Object.keys(detail.json?.data ?? {}).join(","),
);
check("原有字段保持", ["id", "status", "providerTaskId", "result"].every((key) => key in (detail.json?.data ?? {})), Object.keys(detail.json?.data ?? {}).join(","));

const failed = results.filter((ok) => !ok).length;
console.log(`\n结果：${results.length - failed} 通过 / ${failed} 失败`);
if (failed) process.exit(1);
