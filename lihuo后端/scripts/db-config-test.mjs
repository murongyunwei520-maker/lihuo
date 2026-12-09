#!/usr/bin/env node
/**
 * 数据库驱动配置测试。
 *
 * 目标：证明「配置写错」不会静默降级，而是明确失败。
 *  - 非法 LIHUO_DB_DRIVER 不能悄悄变成 sqlite；
 *  - 非法 PGSSL 不能悄悄变成 off；
 *  - 生产环境 no-verify 必须显式授权；
 *  - postgres 模式缺密码/库名/端口直接报错。
 *
 * 做法：起独立子进程 import env.ts 并打印判定结果（不启服务、不连库），
 * 另外用真实启动验证「确实挡住了进程」。
 */

import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0;
let fail = 0;
const failures = [];
function check(name, ok, extra = "") {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

/** 在干净环境里跑探针，只保留必要变量，避免宿主机 .env 干扰 */
function probe(env) {
  return new Promise((resolveRun) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "scripts/lib/env-probe.mjs"],
      {
        cwd: ROOT,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => {
      out += c.toString();
    });
    child.stderr.on("data", (c) => {
      err += c.toString();
    });
    child.on("close", (code) => {
      let json = null;
      const line = out.split("\n").find((l) => l.trim().startsWith("{"));
      if (line) {
        try {
          json = JSON.parse(line);
        } catch {
          json = null;
        }
      }
      resolveRun({ code, json, out, err });
    });
  });
}

function runServer(env, timeoutMs = 25_000) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", "src/index.ts"], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        LIHUO_DATA_DIR: mkdtempSync(join(tmpdir(), "lihuo-cfg-")),
        LIHUO_MOCK_GATEWAY: "true",
        STORAGE_DRIVER: "local",
        LIHUO_LOG_LEVEL: "warn",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => {
      out += c.toString();
    });
    child.stderr.on("data", (c) => {
      out += c.toString();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code, out });
    });
  });
}

const criticalOf = (r) => (r.json?.critical ?? []).join(" | ");

console.log("\n[1] 驱动选择");
{
  const r = await probe({});
  check("未设置时默认 sqlite", r.json?.driver === "sqlite", JSON.stringify(r.json));
  check("未设置时无致命错误", (r.json?.critical ?? []).length === 0, criticalOf(r));
}
{
  const r = await probe({ LIHUO_DB_DRIVER: "sqlite" });
  check("显式 sqlite 正常", r.json?.driver === "sqlite" && r.json.critical.length === 0, JSON.stringify(r.json));
}
{
  const r = await probe({ LIHUO_DB_DRIVER: "postgres", PGPASSWORD: "pw", PGDATABASE: "db" });
  check("postgres 正常", r.json?.driver === "postgres" && r.json.critical.length === 0, JSON.stringify(r.json));
}
{
  const r = await probe({ LIHUO_DB_DRIVER: "PostgreSQL", PGPASSWORD: "pw", PGDATABASE: "db" });
  check("别名 PostgreSQL 正常（大小写不敏感）", r.json?.driver === "postgres", JSON.stringify(r.json));
}
{
  const r = await probe({ LIHUO_DB_DRIVER: "postgrs" });
  check("拼错驱动 → 致命错误", /不支持/.test(criticalOf(r)), criticalOf(r));
  check("拼错驱动不会被当成 postgres", r.json?.driver === "sqlite", JSON.stringify(r.json?.driver));
  check(
    "拼错驱动不会只出现在提醒里（已从 assertConfig 移出）",
    !(r.json?.problems ?? []).some((p) => p.includes("LIHUO_DB_DRIVER")),
    (r.json?.problems ?? []).join(" | "),
  );
}
{
  const r = await probe({ LIHUO_DB_DRIVER: "mysql" });
  check("不支持的驱动名 → 致命错误", /不支持/.test(criticalOf(r)), criticalOf(r));
}

console.log("\n[2] PostgreSQL 必填项");
{
  const r = await probe({ LIHUO_DB_DRIVER: "postgres", PGDATABASE: "db" });
  check("缺 PGPASSWORD 报错", /PGPASSWORD/.test(criticalOf(r)), criticalOf(r));
}
{
  const r = await probe({ LIHUO_DB_DRIVER: "postgres", PGPASSWORD: "pw", PGDATABASE: "" });
  check("缺 PGDATABASE 报错", /PGDATABASE/.test(criticalOf(r)), criticalOf(r));
}
{
  const r = await probe({ LIHUO_DB_DRIVER: "postgres", PGPASSWORD: "pw", PGDATABASE: "db", PGPORT: "0" });
  check("非法端口报错", /PGPORT/.test(criticalOf(r)), criticalOf(r));
}

console.log("\n[3] PGSSL 严格解析");
{
  const r = await probe({ NODE_ENV: "production", LIHUO_DB_DRIVER: "postgres", PGSSL: "false", PGPASSWORD: "fixture", PGDATABASE: "fixture", LIHUO_CSRF_ENFORCE: "false", NEW_API_ALLOW_INSECURE: "true", NEW_API_BASE_URL: "http://gateway.test", NEW_API_KEY: "fixture", LIHUO_MOCK_GATEWAY: "false" });
  check("生产 PG 拒绝明文", /PGSSL=verify-full/.test(criticalOf(r)));
  check("生产 CSRF 与网关 HTTPS 不能关闭", r.json.problems.some(x => x.includes("CSRF")) && r.json.problems.some(x => x.includes("上游网关必须是 https")));
}
{
  const r = await probe({ PGSSL: "maybe" });
  check("非法 PGSSL → 致命错误", /PGSSL/.test(criticalOf(r)) && /不支持/.test(criticalOf(r)), criticalOf(r));
  check("非法 PGSSL 不当作 verify", r.json?.ssl?.mode === "off", JSON.stringify(r.json?.ssl));
}
{
  const r = await probe({ PGSSL: "whatever", LIHUO_DB_DRIVER: "postgres", PGPASSWORD: "pw", PGDATABASE: "db" });
  check("postgres + 非法 PGSSL 仍报错", /PGSSL/.test(criticalOf(r)), criticalOf(r));
}
for (const [value, mode] of [
  ["false", "off"],
  ["off", "off"],
  ["true", "verify"],
  ["verify-full", "verify"],
  ["require", "no-verify"],
  ["no-verify", "no-verify"],
  ["insecure", "no-verify"],
]) {
  const r = await probe({ PGSSL: value });
  check(`PGSSL=${value} → ${mode}`, r.json?.ssl?.mode === mode && r.json.ssl.invalid === false, JSON.stringify(r.json?.ssl));
}

console.log("\n[4] 生产环境 no-verify 授权");
{
  const r = await probe({ NODE_ENV: "production", PGSSL: "no-verify" });
  check("生产 no-verify 未授权 → 致命错误", /生产环境禁止 PGSSL=no-verify/.test(criticalOf(r)), criticalOf(r));
}
{
  const r = await probe({ NODE_ENV: "production", PGSSL: "no-verify", PGSSL_ALLOW_INSECURE: "true" });
  check("生产 no-verify + 旧例外开关 → 拒绝", /PGSSL=no-verify/.test(criticalOf(r)), criticalOf(r));
}
{
  const r = await probe({ NODE_ENV: "production", PGSSL: "true" });
  check("生产 verify 不受影响", !/PGSSL/.test(criticalOf(r)), criticalOf(r));
}

{
  const downgraded = await probe({ NODE_ENV: "production", NODE_OPTIONS: "--tls-min-v1.1" });
  check("生产环境拒绝运行时降低出站 TLS 最低版本", downgraded.json?.problems.some(x => x.includes("TLS 1.2")));
  const standard = await probe({ NODE_ENV: "production", NODE_OPTIONS: "--tls-min-v1.2" });
  check("生产环境允许 TLS 1.2", standard.json && !standard.json.problems.some(x => x.includes("TLS 1.2")));
  const local = await probe({ NODE_ENV: "test", NODE_OPTIONS: "--tls-min-v1.1" });
  check("隔离测试仍可显式启动旧协议测试进程", local.json && !local.json.problems.some(x => x.includes("TLS 1.2")));
}

console.log("\n[5] 真实启动必须被挡住");
{
  const r = await runServer({ LIHUO_DB_DRIVER: "postgrs" });
  check(
    "非法驱动退出码 1 且提示不支持",
    r.code === 1 && /LIHUO_DB_DRIVER/.test(r.out) && /不支持/.test(r.out),
    `code=${r.code} ${r.out.slice(-140)}`,
  );
}
{
  const r = await runServer({ PGSSL: "maybe" });
  check(
    "非法 PGSSL 退出码 1 且提示不支持",
    r.code === 1 && /PGSSL/.test(r.out) && /不支持/.test(r.out),
    `code=${r.code} ${r.out.slice(-140)}`,
  );
}
{
  const r = await runServer({ NODE_ENV: "production", PGSSL: "no-verify", LIHUO_PUBLIC_ORIGIN: "https://example.com" });
  check(
    "生产 no-verify 退出码 1",
    r.code === 1 && /生产环境禁止 PGSSL=no-verify/.test(r.out),
    `code=${r.code} ${r.out.slice(-140)}`,
  );
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) console.log("失败项：\n  - " + failures.join("\n  - "));
process.exit(fail === 0 ? 0 : 1);
