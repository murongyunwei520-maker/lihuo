#!/usr/bin/env node
/**
 * Phase 5.3 一键验收：并发安全 + 任务认领 + Worker 租约 + 孤儿回收 + 全量回归。
 *
 * 判定规则与 5.2 一致：子进程必须**断言 0 失败 且 退出码 0**，两者缺一不可。
 *
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/phase-5-3-verify.mjs
 */

import { execFileSync, spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE_ARGS = ["--experimental-strip-types", "--experimental-sqlite"];

const rows = [];
let totalPass = 0;
let totalFail = 0;

function record(name, pass, fail, note = "") {
  rows.push({ name, pass, fail, note });
  totalPass += pass;
  totalFail += fail;
  console.log(`  ${fail === 0 ? "✓" : "✗"} ${name.padEnd(24, " ")} ${String(pass).padStart(4)} 通过 / ${fail} 失败${note ? `  ${note}` : ""}`);
}

function run(args, env = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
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

function parse(out) {
  const matches = [...out.matchAll(/(\d+)\s*通过\s*\/\s*(\d+)\s*失败/g)];
  if (!matches.length) return { pass: 0, fail: 1, missing: true, first: (out.split("\n").find((l) => l.includes("✗")) ?? "").trim() };
  const last = matches[matches.length - 1];
  return { pass: Number(last[1]), fail: Number(last[2]), missing: false, first: (out.split("\n").find((l) => l.includes("✗")) ?? "").trim() };
}

function judge(name, result) {
  const parsed = parse(result.out);
  let failCount = parsed.fail;
  let note = parsed.first;
  if (parsed.missing) {
    failCount = 1;
    note = `未找到结果汇总（可能崩溃）code=${result.code}`;
  } else if (result.code !== 0 && failCount === 0) {
    failCount = 1;
    note = `断言通过但退出码=${result.code}`;
  } else if (result.code !== 0) {
    note = `code=${result.code} ${note}`.trim();
  }
  record(name, parsed.pass, failCount, note);
}

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).replace(/\r\n/g, "\n").replace(/\n+$/, "");
}

async function main() {
  console.log("\n[A] 静态检查");
  {
    const tscBin = join(ROOT, "node_modules", "typescript", "bin", "tsc");
    const r = await run([tscBin, "--noEmit"]);
    record("TypeScript", r.code === 0 ? 1 : 0, r.code === 0 ? 0 : 1, r.code === 0 ? "" : (r.out || "").split("\n").slice(0, 2).join(" "));
  }
  {
    const r = await run(["scripts/dal-cleanup-test.mjs"]);
    judge("架构与并发边界扫描", r);
  }
  {
    // P0-2：视频参数内部命名 / 渠道映射 / 模型白名单（纯函数，无数据库）
    const r = await run([...NODE_ARGS, "scripts/video-params-test.mjs"]);
    judge("视频参数映射（P0-2）", r);
  }

  console.log("\n[B] 并发与一致性（真实数据库，非 mock）");
  {
    const r = await run([...NODE_ARGS, "scripts/concurrency-test.mjs", "--driver", "sqlite"]);
    judge("并发 · SQLite", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/concurrency-test.mjs", "--driver", "postgres"], { TEST_PG_PORT: "55480" });
    judge("并发 · PostgreSQL", r);
  }

  console.log("\n[B2] 任务准入与人工复核（5.3G）");
  {
    const r = await run([...NODE_ARGS, "scripts/task-admission-test.mjs", "--driver", "sqlite"], { ADMISSION_PORT: "3251" });
    judge("准入 · SQLite", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/task-admission-test.mjs", "--driver", "postgres"], {
      ADMISSION_PORT: "3252",
      ADMISSION_PG_PORT: "55481",
    });
    judge("准入 · PostgreSQL", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/review-admin-test.mjs", "--driver", "sqlite"], { REVIEW_PORT: "3261" });
    judge("Review · SQLite", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/review-admin-test.mjs", "--driver", "postgres"], {
      REVIEW_PORT: "3262",
      REVIEW_PG_PORT: "55482",
    });
    judge("Review · PostgreSQL", r);
  }

  console.log("\n[B3] 上游补偿与账务一致性（5.3H）");
  {
    const r = await run([...NODE_ARGS, "scripts/upstream-outcome-test.mjs"]);
    judge("结果判定矩阵", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/upstream-compensation-test.mjs", "--driver", "sqlite"], { COMP_PORT: "3281" });
    judge("补偿 · SQLite", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/upstream-compensation-test.mjs", "--driver", "postgres"], {
      COMP_PORT: "3282",
      COMP_PG_PORT: "55492",
    });
    judge("补偿 · PostgreSQL", r);
  }

  console.log("\n[B4] 客户端幂等与账务安全（5.3I）");
  {
    const r = await run([...NODE_ARGS, "scripts/idempotency-billing-safety-test.mjs", "--driver", "sqlite"], { IDEM_PORT: "3291" });
    judge("幂等 · SQLite", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/idempotency-billing-safety-test.mjs", "--driver", "postgres"], {
      IDEM_PORT: "3292",
      IDEM_PG_PORT: "55493",
    });
    judge("幂等 · PostgreSQL", r);
  }

  console.log("\n[B5] Provider 契约与资金安全（5.3J）");
  {
    const r = await run([...NODE_ARGS, "scripts/provider-contract-test.mjs", "--driver", "sqlite"], { CONTRACT_PORT: "3301" });
    judge("契约 · SQLite", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/provider-contract-test.mjs", "--driver", "postgres"], {
      CONTRACT_PORT: "3302",
      CONTRACT_PG_PORT: "55494",
    });
    judge("契约 · PostgreSQL", r);
  }

  console.log("\n[C] 回归");
  {
    const r = await run([...NODE_ARGS, "scripts/phase-5-2-verify.mjs"]);
    judge("Phase 5.1 + 5.2 回归", r);
  }

  console.log("\n[D] 仓库状态一致性");
  {
    const status = git(["status", "--porcelain", "-uall"]).split("\n").filter(Boolean);
    const staged = git(["diff", "--cached", "--name-only"]).split("\n").filter(Boolean);
    const numstat = git(["diff", "--numstat"]).split("\n").filter(Boolean);

    const modified = status.filter((l) => /^[ MARC]M/.test(l)).length;
    const deleted = status.filter((l) => /^( D|D[ M])/.test(l)).length;
    const untracked = status.filter((l) => l.startsWith("??")).length;
    const renamed = status.filter((l) => /^R/.test(l)).length;

    console.log(`    Git 条目：修改 ${modified} / 删除 ${deleted} / 新增 ${untracked} / 重命名 ${renamed}（合计 ${status.length}）`);
    console.log(`    Diff 文件数：${numstat.length}，暂存区：${staged.length}`);

    record("暂存区为空", staged.length === 0 ? 1 : 0, staged.length === 0 ? 0 : 1, staged.length ? `${staged.length} 个已暂存` : "");
    record(
      "条目数自洽",
      status.length === modified + deleted + untracked + renamed ? 1 : 0,
      status.length === modified + deleted + untracked + renamed ? 0 : 1,
      `${status.length} vs ${modified + deleted + untracked + renamed}`,
    );
    record(
      "Diff 文件数 = 修改+删除",
      numstat.length === modified + deleted ? 1 : 0,
      numstat.length === modified + deleted ? 0 : 1,
      `${numstat.length} vs ${modified + deleted}`,
    );
    const stray = status.filter((l) => {
      const path = l.slice(3).trim();
      return path.startsWith("scripts/.") || path.endsWith(".log") || path.includes(".tmp");
    }).length;
    record("无临时文件残留", stray === 0 ? 1 : 0, stray === 0 ? 0 : 1, stray ? `${stray} 个` : "");
  }

  console.log("\n----------------------------------------");
  for (const row of rows) {
    console.log(`${row.name.padEnd(24, " ")} ${String(row.pass).padStart(4)} / ${String(row.fail).padStart(2)}${row.note ? `  ${row.note.slice(0, 60)}` : ""}`);
  }
  console.log("----------------------------------------");
  console.log(`合计：${totalPass} 通过 / ${totalFail} 失败`);
  process.exit(totalFail === 0 ? 0 : 1);
}

await main();
