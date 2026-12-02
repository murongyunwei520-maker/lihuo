#!/usr/bin/env node
/**
 * Phase 5.1D 架构边界扫描（静态，不启动 HTTP / 不连数据库）。
 *
 * 断言以下边界成立：
 * 1. 业务代码（src/modules、src/core）不再出现同步数据访问（getOne/getAll/run/tx/db）；
 * 2. 业务代码不直接调用 rawDb()，同步连接只属于初始化与异步适配器；
 * 3. 只有白名单文件允许接触 rawDb / db.ts 的同步导出；
 * 4. 所有导出的异步函数在调用点都带 await（启发式扫描，覆盖 void 返回的写操作）；
 * 5. 三个后台 Worker 都有「上一次未结束就跳过」的保护和未捕获 rejection 兜底；
 * 6. 事务只通过 dal 的 transaction() 开启，不存在手工 BEGIN/COMMIT。
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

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

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

const files = walk(join(ROOT, "src"));
const sources = new Map();
for (const file of files) {
  sources.set(relative(ROOT, file).split(sep).join("/"), readFileSync(file, "utf8"));
}

/** 业务运行代码：模块与核心逻辑（不含 DAL 自身与启动引导） */
function isBusiness(rel) {
  if (rel.startsWith("src/modules/")) return true;
  if (rel.startsWith("src/core/")) return true;
  return false;
}

/** 允许触碰同步连接的文件（初始化、适配器、启动引导、类型） */
const SYNC_ALLOWED = new Set(["src/db.ts", "src/dal/sqlite.ts", "src/index.ts", "src/seed.ts"]);
/** seed.ts 通过 dal 访问，不直接用 rawDb；放行只为避免误报启动期代码 */
const RAWDB_ALLOWED = new Set(["src/db.ts", "src/dal/sqlite.ts", "src/index.ts"]);

console.log("\n[1] 业务代码无同步数据接口");
const syncNames = ["getOne", "getAll", "run", "tx"];
const syncHits = [];
for (const [rel, code] of sources) {
  if (!isBusiness(rel)) continue;
  for (const name of syncNames) {
    const re = new RegExp(`(?<![\\w.])${name}\\s*\\(`, "g");
    let m;
    while ((m = re.exec(code))) {
      // `xxx.run(` / `app.run(` 已由负向后顾排除；这里只保留独立标识符
      const line = code.slice(0, m.index).split("\n").length;
      syncHits.push(`${rel}:${line} ${name}(`);
    }
  }
}
check("modules/core 无 getOne/getAll/run/tx 调用", syncHits.length === 0, syncHits.slice(0, 8).join(" | "));

const dbImportHits = [];
for (const [rel, code] of sources) {
  if (!isBusiness(rel)) continue;
  for (const m of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*"[^"]*db\.ts"/g)) {
    const names = m[1].split(",").map((item) => item.trim()).filter(Boolean);
    const bad = names.filter((name) => !["now", "parseJson"].includes(name));
    if (bad.length) dbImportHits.push(`${rel} -> ${bad.join(",")}`);
  }
}
check("业务代码只从 db.ts 导入 now/parseJson", dbImportHits.length === 0, dbImportHits.join(" | "));

console.log("\n[2] rawDb 使用范围受限");
const rawHits = [];
for (const [rel, code] of sources) {
  if (RAWDB_ALLOWED.has(rel)) continue;
  if (/(?<![\w.])rawDb\s*\(/.test(code)) rawHits.push(rel);
}
check("除白名单外无 rawDb() 调用", rawHits.length === 0, rawHits.join(", "));
check("db.ts 不再导出同步业务接口", (() => {
  const code = sources.get("src/db.ts") ?? "";
  return !/export function (getOne|getAll|run|tx|db)\b/.test(code);
})());
check("src/dal/state.ts 已删除（冲突保护不再需要）", !sources.has("src/dal/state.ts"));

console.log("\n[3] 异步调用都带 await");
// 只在「同名异步函数可见」的范围内检查：
// - 本文件内定义的 async 函数（定义行之后）
// - 其他文件 export 的 async 函数
// 同名但未导出的局部函数（如 byok.ts/channels.ts 各自的 channelView）不应跨文件误报。
const exportedAsync = new Set();
const localAsync = new Map();
for (const [rel, code] of sources) {
  const locals = [];
  for (const m of code.matchAll(/(?:(export)\s+)?async\s+function\s+([A-Za-z0-9_]+)/g)) {
    if (m[1]) exportedAsync.add(m[2]);
    else locals.push({ name: m[2], index: m.index });
  }
  localAsync.set(rel, locals);
}
const IGNORE = new Set(["main", "tick", "prepare", "acquireSlot"]);
const missingAwait = [];
for (const [rel, code] of sources) {
  const lines = code.split("\n");
  const locals = localAsync.get(rel) ?? [];
  const offsets = [];
  let cursor = 0;
  for (const line of lines) {
    offsets.push(cursor);
    cursor += line.length + 1;
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
    if (/^\s*(export\s+)?async\s+function\s/.test(line)) continue;

    const visible = new Set(exportedAsync);
    for (const item of locals) if (item.index < offsets[i]) visible.add(item.name);

    for (const name of visible) {
      if (IGNORE.has(name)) continue;
      const re = new RegExp(`(?<![\\w.])${name}\\s*\\(`, "g");
      let m;
      let flagged = false;
      while ((m = re.exec(line))) {
        const before = line.slice(0, m.index);
        if (/(await\s+|return\s+|=\s*|\(\s*|,\s*|\|\|\s*|&&\s*|:\s*|=>\s*)$/.test(before)) continue;
        // 显式 fire-and-forget（定时器回调里无法 await）必须自带 catch，
        // 否则会变成 unhandledRejection。这里向后看几行确认有 .catch(。
        if (/^\s*void\s+/.test(line)) {
          const window = lines.slice(i, i + 8).join("\n");
          if (/\.catch\s*\(/.test(window)) continue;
        }
        // 接口/类型声明形如 `name(sql: string): Promise<...>;`
        if (/\)\s*:\s*(Promise|readonly|string|number|void)/.test(line.slice(m.index))) continue;
        // 跨行实参：上一行以 => / ( / , 结尾
        let prev = i - 1;
        while (prev >= 0 && !lines[prev].trim()) prev -= 1;
        if (prev >= 0 && /(=>|\(|,|\?|:|&&|\|\|)\s*$/.test(lines[prev].trim())) continue;
        flagged = true;
        break;
      }
      if (flagged) {
        missingAwait.push(`${rel}:${i + 1} ${trimmed}`);
        break;
      }
    }
  }
}
check("无未 await 的异步数据库调用", missingAwait.length === 0, missingAwait.slice(0, 6).join(" | "));

console.log("\n[4] 手工事务已清零");
const manualTx = [];
for (const [rel, code] of sources) {
  if (rel === "src/db.ts" || rel === "src/dal/sqlite.ts") continue;
  if (/exec\(\s*["'](BEGIN|COMMIT|ROLLBACK)/.test(code)) manualTx.push(rel);
}
check("无手工 BEGIN/COMMIT/ROLLBACK", manualTx.length === 0, manualTx.join(", "));

console.log("\n[5] Worker 生命周期防护");
const workers = [
  ["src/modules/tasks.ts", "startTaskWorker", "running"],
  ["src/modules/channel-health.ts", "startChannelHealthWorker", "running"],
  ["src/core/byok/quota/service.ts", "startQuotaMirrorWorker", "mirrorRunning"],
];
for (const [rel, fn, flag] of workers) {
  const code = sources.get(rel) ?? "";
  const start = code.indexOf(`function ${fn}`);
  const body = start >= 0 ? code.slice(start, start + 1600) : "";
  check(`${fn} 存在`, start >= 0);
  check(`${fn} 有重入保护（${flag}）`, new RegExp(`if \\(${flag}\\) return`).test(body));
  check(`${fn} 有 stop 对应函数`, /export function stop[A-Za-z]*Worker/.test(code));
  check(`${fn} 对 tick 做了 rejection 兜底`, /\.catch\(/.test(body));
}

console.log("\n[6] 路由注册链路已异步化");
const ctx = sources.get("src/http/context.ts") ?? "";
check("attachUser 为异步函数", /export async function attachUser/.test(ctx));
const app = sources.get("src/app.ts") ?? "";
check("app.ts await attachUser", /await attachUser\(req\)/.test(app));

console.log("\n[7] 并发安全边界（Phase 5.3）");

// 7.1 业务代码不得直接依赖 pg 驱动（只能经由 dal/postgres.ts）
const pgImporters = [];
for (const [rel, code] of sources) {
  if (rel === "src/dal/postgres.ts" || rel === "src/dal/migration-runner.ts") continue;
  if (/from\s+"pg"|from\s+'pg'|require\(\s*["']pg["']\s*\)/.test(code)) pgImporters.push(rel);
}
check("业务代码不直接 import pg", pgImporters.length === 0, pgImporters.join(", "));

// 7.2 SQLite 适配器不得出现 PostgreSQL 专属行锁语法
const sqliteAdapter = sources.get("src/dal/sqlite.ts") ?? "";
// 注释里解释「SQLite 不支持 FOR UPDATE」是正常的，只检查真实代码
const sqliteCode = sqliteAdapter.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
check("SQLite 适配器无 FOR UPDATE", !/for\s+update/i.test(sqliteCode));

// 7.3 任务认领必须使用 SKIP LOCKED（PostgreSQL 侧）
const tasksCode = sources.get("src/modules/tasks.ts") ?? "";
check("任务认领使用 FOR UPDATE SKIP LOCKED 语义", tasksCode.includes('lock: "update-skip-locked"'));
check("任务提交带 fencing（owner + token）", /AND lease_owner = \? AND lease_token = \?/.test(tasksCode));
check("任务状态迁移检查 affectedRows", /affectedRows\s*===\s*1/.test(tasksCode) || /affectedRows\s*===\s*0/.test(tasksCode));

// 7.4 全局唯一 Worker 必须走数据库租约
const reconcileCode = sources.get("src/modules/billing-reconcile.ts") ?? "";
check("回收 Worker 使用 withWorkerLease", /withWorkerLease\(/.test(reconcileCode));
check("回收 Worker 不是靠进程内变量做唯一性", !/if \(globalRunning\)/.test(reconcileCode));

// 7.5 账务模块不得残留「读余额 → 写回绝对值」的丢失更新写法
const moneyFiles = ["src/modules/billing.ts", "src/modules/points.ts"];
const absoluteWrites = [];
for (const rel of moneyFiles) {
  const code = sources.get(rel) ?? "";
  // 匹配 UPDATE users SET quota_cents = ? / SET points = ?（问号表示传入计算后的绝对值）
  if (/SET\s+quota_cents\s*=\s*\?/.test(code)) absoluteWrites.push(`${rel}: quota_cents = ?`);
  if (/SET\s+points\s*=\s*\?/.test(code)) absoluteWrites.push(`${rel}: points = ?`);
}
check("余额/积分不使用绝对值覆盖写", absoluteWrites.length === 0, absoluteWrites.join(", "));

// 7.6 账务写入必须成对出现原子增量与条件扣减
for (const [rel, column] of [
  ["src/modules/billing.ts", "quota_cents"],
  ["src/modules/points.ts", "points"],
]) {
  const code = sources.get(rel) ?? "";
  check(`${rel} 使用原子增量（${column} + ?）`, new RegExp(`SET\\s+${column}\\s*=\\s*${column}\\s*\\+\\s*\\?`).test(code));
  check(`${rel} 扣减带余额条件`, new RegExp(`SET\\s+${column}\\s*=\\s*${column}\\s*\\+\\s*\\?[\\s\\S]{0,200}AND\\s+${column}\\s*>=\\s*\\?`).test(code));
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail > 0) {
  console.log("失败项：\n  - " + failures.join("\n  - "));
  process.exit(1);
}
