#!/usr/bin/env node
/**
 * Phase 5.1 一键验收：跑完全部相关测试并汇总。
 *
 * 分组：
 *  A. 独立脚本（自己建库，不需要 HTTP）
 *  B. 需要运行中服务的脚本（本脚本统一拉起一个实例）
 *  C. 类型检查与架构扫描
 *
 * 用法：node scripts/phase-5-1-verify.mjs
 * 输出：每组的 `结果：N 通过 / M 失败` 与最终合计；任何失败都会以非零码退出。
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.VERIFY_PORT || 3241);
const BASE = `http://127.0.0.1:${PORT}`;
const DIR = mkdtempSync(join(tmpdir(), "lihuo-verify-"));

const STANDALONE = [
  ["DAL 基础", ["--experimental-strip-types", "--experimental-sqlite", "scripts/dal-async-test.mjs"]],
  ["架构边界扫描", ["scripts/dal-cleanup-test.mjs"]],
  ["计费", ["--experimental-strip-types", "--experimental-sqlite", "scripts/billing-async-test.mjs"]],
  ["任务与 Worker", ["--experimental-strip-types", "--experimental-sqlite", "scripts/tasks-async-test.mjs"]],
  ["配额单元", ["--experimental-strip-types", "--experimental-sqlite", "scripts/byok-quota-unit-test.mjs"]],
  ["渠道单元", ["--experimental-strip-types", "--experimental-sqlite", "scripts/channel-unit-test.mjs"]],
  ["BYOK 单元", ["--experimental-strip-types", "--experimental-sqlite", "scripts/byok-unit-test.mjs"]],
  ["旧库迁移", ["--experimental-strip-types", "--experimental-sqlite", "scripts/migration-test.mjs"]],
  ["BYOK 表迁移", ["--experimental-strip-types", "--experimental-sqlite", "scripts/byok-schema-migration-test.mjs"]],
  ["SSRF 重定向", ["--experimental-strip-types", "--experimental-sqlite", "scripts/redirect-test.mjs"]],
];

const HTTP = [
  ["全链路 E2E", "scripts/phase-5-1-e2e.mjs", []],
  ["渠道管理", "scripts/channel-test.mjs", [BASE]],
  ["配置→渠道统一", "scripts/channel-unify-test.mjs", [BASE]],
  ["BYOK 密钥", "scripts/byok-test.mjs", [BASE]],
  ["BYOK 自定义模型", "scripts/byok-custom-model-test.mjs", [BASE]],
  ["安全", "scripts/security-test.mjs", [BASE]],
  ["上游请求 ID", "scripts/provider-request-id-test.mjs", [BASE, join(DIR, "verify.db")]],
];

function run(cmd, args, env) {
  return new Promise((resolveRun) => {
    const child = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => {
      out += c.toString();
    });
    child.stderr.on("data", (c) => {
      out += c.toString();
    });
    child.on("close", (code) => resolveRun({ code, out }));
  });
}

function parseResult(out) {
  // 兼容 "结果：39 通过 / 0 失败" 与 "全部通过：46 通过 / 0 失败"
  const m = out.match(/(\d+)\s*通过\s*\/\s*(\d+)\s*失败/);
  if (!m) return { pass: 0, fail: 1 };
  return { pass: Number(m[1]), fail: Number(m[2]) };
}

const rows = [];
let totalPass = 0;
let totalFail = 0;

function record(name, pass, fail, note = "") {
  rows.push({ name, pass, fail, note });
  totalPass += pass;
  totalFail += fail;
  console.log(`  ${fail === 0 ? "✓" : "✗"} ${name.padEnd(16, " ")} ${String(pass).padStart(4)} 通过 / ${fail} 失败${note ? `  ${note}` : ""}`);
}

async function main() {
  console.log("\n[A] 独立脚本（自建库）");
  for (const [name, args] of STANDALONE) {
    const { code, out } = await run(process.execPath, args, {});
    const { pass, fail } = parseResult(out);
    record(name, pass, fail, code === 0 && fail === 0 ? "" : "（退出码非 0）");
  }

  console.log("\n[B] HTTP 套件（统一实例）");
  const server = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", "src/index.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      LIHUO_DATA_DIR: DIR,
      LIHUO_DB_FILE: "verify.db",
      LIHUO_PORT: String(PORT),
      LIHUO_HOST: "127.0.0.1",
      LIHUO_LOG_LEVEL: "warn",
      LIHUO_PUBLIC_ORIGIN: BASE,
      LIHUO_CORS_ORIGINS: BASE,
      LIHUO_MOCK_GATEWAY: "true",
      LIHUO_CHANNEL_ALLOW_MOCK: "true",
      LIHUO_BYOK_ALLOW_MOCK: "true",
      LIHUO_BYOK_QUOTA_DRIVER: "memory",
      LIHUO_BYOK_QUOTA_ENFORCE: "true",
      LIHUO_SEED_DEMO: "true",
      LIHUO_ALLOW_REGISTER: "true",
      LIHUO_INVITE_CODE: "dev-invite",
      LIHUO_NEW_USER_QUOTA_CENTS: "100000",
      LIHUO_NEW_USER_POINTS: "100",
      LIHUO_ADMIN_USERNAME: "admin",
      LIHUO_ADMIN_PASSWORD: "Admin-Passw0rd!",
      LIHUO_ADMIN_QUOTA_CENTS: "100000",
      LIHUO_PAYMENT_DRIVER: "mock",
      STORAGE_DRIVER: "local",
      RATE_LIMIT_PER_MINUTE: "100000",
      LIHUO_DAILY_COST_CAP_CENTS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout.on("data", (c) => {
    serverLog += c.toString();
  });
  server.stderr.on("data", (c) => {
    serverLog += c.toString();
  });

  const started = Date.now();
  let healthy = false;
  while (Date.now() - started < 25_000) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      /* 未就绪 */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!healthy) {
    console.error("服务未启动：\n" + serverLog);
    server.kill("SIGKILL");
    process.exit(1);
  }

  const env = { ADMIN_PASS: "Admin-Passw0rd!", INVITE_CODE: "dev-invite", SMOKE_BASE: BASE, DB_PATH: join(DIR, "verify.db") };
  for (const [name, script, args] of HTTP) {
    const { out } = await run(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", script, ...args], env);
    const { pass, fail } = parseResult(out);
    record(name, pass, fail, fail > 0 ? out.split("\n").filter((l) => l.includes("✗") || l.includes("异常")).slice(0, 2).join(" ") : "");
  }

  server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 500));
  try {
    server.kill("SIGKILL");
  } catch {
    /* 已退出 */
  }

  // 注册类/统计类套件对「干净库」和「注册限流」敏感：各用一个独立实例
  async function runOnFreshInstance(name, script, extraArgs = []) {
    const dir = mkdtempSync(join(tmpdir(), "lihuo-verify-iso-"));
    const port = PORT + 1 + Math.floor(Math.random() * 200);
    const base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, ["--experimental-strip-types", "--experimental-sqlite", "src/index.ts"], {
      cwd: ROOT,
      env: {
        ...process.env,
        LIHUO_DATA_DIR: dir,
        LIHUO_DB_FILE: "iso.db",
        LIHUO_PORT: String(port),
        LIHUO_HOST: "127.0.0.1",
        LIHUO_LOG_LEVEL: "warn",
        LIHUO_PUBLIC_ORIGIN: base,
        LIHUO_CORS_ORIGINS: base,
        LIHUO_MOCK_GATEWAY: "true",
        LIHUO_CHANNEL_ALLOW_MOCK: "true",
        LIHUO_BYOK_ALLOW_MOCK: "true",
        LIHUO_BYOK_QUOTA_DRIVER: "memory",
        LIHUO_BYOK_QUOTA_ENFORCE: "true",
        LIHUO_SEED_DEMO: "true",
        LIHUO_ALLOW_REGISTER: "true",
        LIHUO_INVITE_CODE: "dev-invite",
        LIHUO_NEW_USER_QUOTA_CENTS: "100000",
        LIHUO_NEW_USER_POINTS: "100",
        LIHUO_ADMIN_USERNAME: "admin",
        LIHUO_ADMIN_PASSWORD: "Admin-Passw0rd!",
        LIHUO_ADMIN_QUOTA_CENTS: "100000",
        LIHUO_PAYMENT_DRIVER: "mock",
        STORAGE_DRIVER: "local",
        RATE_LIMIT_PER_MINUTE: "100000",
        LIHUO_DAILY_COST_CAP_CENTS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const t0 = Date.now();
    let ok = false;
    while (Date.now() - t0 < 25_000) {
      try {
        const res = await fetch(`${base}/health`);
        if (res.ok) {
          ok = true;
          break;
        }
      } catch {
        /* 未就绪 */
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (ok) {
      const { out } = await run(
        process.execPath,
        ["--experimental-strip-types", "--experimental-sqlite", script, base, ...extraArgs],
        { ADMIN_PASS: "Admin-Passw0rd!", INVITE_CODE: "dev-invite", SMOKE_BASE: base, DB_PATH: join(dir, "iso.db") },
      );
      const { pass, fail } = parseResult(out);
      record(name, pass, fail, fail > 0 ? (out.split("\n").find((l) => l.includes("✗") || l.includes("异常")) ?? "").trim() : "");
    } else {
      record(name, 0, 1, "实例未启动");
    }
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 400));
    try {
      child.kill("SIGKILL");
    } catch {
      /* 已退出 */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 句柄 */
    }
  }

  console.log("\n[B2] 需要干净实例的套件");
  await runOnFreshInstance("冒烟", "scripts/smoke.mjs");
  await runOnFreshInstance("BYOK 配额", "scripts/byok-quota-test.mjs");

  console.log("\n[C] 静态检查");
  const tscBin = join(ROOT, "node_modules", "typescript", "bin", "tsc");
  const tsc = await run(process.execPath, [tscBin, "--noEmit"], {});
  record("TypeScript", tsc.code === 0 ? 1 : 0, tsc.code === 0 ? 0 : 1, tsc.code === 0 ? "" : (tsc.out || "").slice(0, 200));

  try {
    rmSync(DIR, { recursive: true, force: true });
  } catch {
    /* Windows 句柄延迟 */
  }

  console.log("\n----------------------------------------");
  for (const row of rows) console.log(`${row.name.padEnd(16, " ")} ${String(row.pass).padStart(4)} / ${row.fail}`);
  console.log("----------------------------------------");
  console.log(`合计：${totalPass} 通过 / ${totalFail} 失败`);
  process.exit(totalFail === 0 ? 0 : 1);
}

await main();
