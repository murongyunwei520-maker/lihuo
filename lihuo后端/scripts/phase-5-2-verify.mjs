#!/usr/bin/env node
/**
 * Phase 5.2 一键验收。
 *
 * 覆盖：
 *   [A] 纯逻辑 / 静态扫描 / 类型检查
 *   [B] PostgreSQL（每个套件独立实例、独立端口）
 *   [C] 业务 E2E（同一套断言 × SQLite / PostgreSQL）
 *   [D] Phase 5.1 全量回归（20 个套件）
 *   [E] 仓库状态一致性（Git 条目 / Diff 文件数 / 暂存区）
 *
 * 判定规则（关键）：
 *   每个子进程必须**同时**满足「断言 0 失败」和「退出码 0」。
 *   只解析输出不看退出码，会漏掉「测试自身崩溃但已经打印了半截结果」的情况；
 *   只看退出码不看断言数，会漏掉「脚本吞掉失败并 exit 0」的情况。
 *
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/phase-5-2-verify.mjs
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
  console.log(
    `  ${fail === 0 ? "✓" : "✗"} ${name.padEnd(22, " ")} ${String(pass).padStart(4)} 通过 / ${fail} 失败${note ? `  ${note}` : ""}`,
  );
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

/** 取最后一个 `N 通过 / M 失败`（嵌套套件会先打印分项再打印合计） */
function parse(out) {
  const matches = [...out.matchAll(/(\d+)\s*通过\s*\/\s*(\d+)\s*失败/g)];
  if (!matches.length) {
    return { pass: 0, fail: 1, missingSummary: true, firstFailure: (out.split("\n").find((l) => l.includes("✗")) ?? "").trim() };
  }
  const last = matches[matches.length - 1];
  return {
    pass: Number(last[1]),
    fail: Number(last[2]),
    missingSummary: false,
    firstFailure: (out.split("\n").find((l) => l.includes("✗")) ?? "").trim(),
  };
}

/**
 * 断言 + 退出码双重判定。
 * @param {string} name
 * @param {{code:number,out:string}} result
 * @param {{marker?: string, expectZero?: boolean}} options
 */
function judge(name, result, options = {}) {
  const { code, out } = result;

  // 有些套件没有「N 通过」汇总（如 schema-diff），用标记字符串判定
  if (options.marker) {
    const ok = out.includes(options.marker) && code === 0;
    record(name, ok ? 1 : 0, ok ? 0 : 1, ok ? "" : `code=${code} 缺少标记「${options.marker}」`);
    return;
  }

  const parsed = parse(out);
  let note = parsed.firstFailure;
  let failCount = parsed.fail;

  if (parsed.missingSummary) {
    failCount = 1;
    note = `未找到结果汇总（可能崩溃）code=${code}`;
  } else if (code !== 0 && failCount === 0) {
    // 断言全过但退出码非 0：脚本后半段崩了 / finally 抛错 / 端口清理失败
    failCount = 1;
    note = `断言通过但退出码=${code}`;
  } else if (code !== 0) {
    note = `code=${code} ${note}`.trim();
  }

  if (failCount > 0 && !note) {
    note = (out.split("\n").filter((l) => l.includes("✗")).slice(0, 2).join(" / ") || "").trim();
  }
  record(name, parsed.pass, failCount, note);
}

function git(args) {
  // 不能用 trim()：porcelain 首行形如 " M path"，trim 会把前导空格吃掉，
  // 结果 "M path" 被误判为已暂存，统计就永远差 1。
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).replace(/\r\n/g, "\n").replace(/\n+$/, "");
}

async function main() {
  console.log("\n[A] 纯逻辑与静态检查");
  {
    const r = await run([...NODE_ARGS, "scripts/sql-placeholder-test.mjs"]);
    judge("SQL 占位符转换", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/db-config-test.mjs"]);
    judge("驱动配置", r);
  }
  {
    const r = await run(["scripts/dal-cleanup-test.mjs"]);
    judge("架构边界扫描", r);
  }
  {
    const tscBin = join(ROOT, "node_modules", "typescript", "bin", "tsc");
    const r = await run([tscBin, "--noEmit"]);
    const ok = r.code === 0;
    record("TypeScript", ok ? 1 : 0, ok ? 0 : 1, ok ? "" : (r.out || "").split("\n").slice(0, 2).join(" "));
  }

  console.log("\n[B] PostgreSQL（每个套件独立实例与端口）");
  {
    const r = await run([...NODE_ARGS, "scripts/pg-guard-test.mjs"], { TEST_PG_PORT: "55460" });
    judge("测试库安全护栏", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/dal-postgres-test.mjs"], { TEST_PG_PORT: "55461" });
    judge("PG Driver", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/migration-postgres-test.mjs"], { TEST_PG_PORT: "55462" });
    judge("迁移系统", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/schema-diff.mjs"], { TEST_PG_EMBEDDED: "1", TEST_PG_PORT: "55463" });
    judge("结构比对", r, { marker: "结构一致" });
  }
  {
    const r = await run([...NODE_ARGS, "scripts/schema-diff-negative-test.mjs"], { TEST_PG_PORT: "55464" });
    judge("结构比对负向对照", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/dual-driver-test.mjs"], { TEST_PG_PORT: "55465" });
    judge("双驱动一致性", r);
  }

  console.log("\n[C] 业务 E2E（同一套断言 × 两个驱动）");
  {
    const r = await run([...NODE_ARGS, "scripts/phase-5-1-e2e.mjs"]);
    judge("SQLite E2E", r);
  }
  {
    const r = await run([...NODE_ARGS, "scripts/phase-5-1-e2e.mjs"], { E2E_DB_DRIVER: "postgres", E2E_PG_PORT: "55466" });
    judge("PostgreSQL E2E", r);
  }

  console.log("\n[D] Phase 5.1 全量回归");
  {
    const r = await run([...NODE_ARGS, "scripts/phase-5-1-verify.mjs"]);
    judge("Phase 5.1 回归", r);
  }

  console.log("\n[E] 仓库状态一致性");
  {
    // -uall：把新增目录展开成具体文件，否则 src/dal/schema/ 只算 1 条，数量对不上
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
      "Git 条目 = 修改+删除+新增+重命名",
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
    // 临时产物不能留在仓库里：scripts/ 下的点文件与 *.log 都不该被提交
    const stub = status.filter((l) => {
      const path = l.slice(3).trim();
      return path.startsWith("scripts/.") || path.endsWith(".log") || path.includes(".tmp");
    }).length;
    record("无临时文件残留", stub === 0 ? 1 : 0, stub === 0 ? 0 : 1, stub ? `${stub} 个` : "");
  }

  console.log("\n----------------------------------------");
  for (const row of rows) console.log(`${row.name.padEnd(22, " ")} ${String(row.pass).padStart(4)} / ${String(row.fail).padStart(2)}${row.note ? `  ${row.note.slice(0, 60)}` : ""}`);
  console.log("----------------------------------------");
  console.log(`合计：${totalPass} 通过 / ${totalFail} 失败`);
  process.exit(totalFail === 0 ? 0 : 1);
}

await main();
