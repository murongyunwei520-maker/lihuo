#!/usr/bin/env node
/**
 * SQLite ↔ PostgreSQL 结构差异检查。
 *
 * 目的：证明 PostgreSQL baseline 与当前 SQLite 真实结构**逐项等价**。
 *
 * 比对维度：
 *   表、列（名称 / 精确类型 / 可空 / 自增 / 默认值）、
 *   主键、唯一约束、外键（含 ON DELETE / ON UPDATE）、
 *   显式索引（含唯一性与部分索引谓词）、CHECK 约束。
 *
 * 两类结果严格分开：
 *   - **结构差异**：必须为 0，否则退出码 1；
 *   - **有意保留的双驱动差异**：逐条枚举并校验数量（布尔 0/1 的 CHECK 只加在
 *     PostgreSQL 上，SQLite 沿用历史 Schema）。这里不做过滤丢弃：如果某个布尔列
 *     缺了 CHECK、或多出一个非预期 CHECK，都会落进「结构差异」。
 *
 * 口径说明（两侧必须一致，否则会出现假阳性）：
 * - 主键列在 SQLite 的 pragma 里 notnull=0，但语义上非空 → 两边都归一为 NOT NULL；
 * - 主键/唯一约束自动生成的索引不参与「显式索引」比较；
 * - 索引列排序关键字（DESC/ASC/NULLS）与 WHERE 外层括号不影响语义 → 归一化后比较；
 * - 默认值：PostgreSQL 的 `'x'::text` 与 SQLite 的 `'x'` 视为同值。
 *
 * 用法：
 *   TEST_PG_EMBEDDED=1 node --experimental-strip-types --experimental-sqlite scripts/schema-diff.mjs
 *   （或先启动外部实例并用 PG* 环境变量指定）
 *
 * 退出码：0 结构一致；1 有结构差异或有意差异与预期不符。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { booleanColumnsOf, expectedPgUdt } from "./lib/pg-type-map.mjs";

const dir = mkdtempSync(join(tmpdir(), "lihuo-schema-diff-"));
process.env.LIHUO_DATA_DIR = dir;
process.env.LIHUO_DB_FILE = "diff.db";

// 设 TEST_PG_EMBEDDED=1 时自动拉起内置实例；否则连 PG* 指定的外部实例
let embedded = null;
if (process.env.TEST_PG_EMBEDDED === "1") {
  const { PostgresTestEnv } = await import("./pg-test-env.mjs");
  embedded = new PostgresTestEnv();
  await embedded.start();
  Object.assign(process.env, embedded.env);
}

const { rawDb } = await import("../src/db.ts");
const { pgPoolForMigrations, closePostgresPool } = await import("../src/dal/postgres.ts");
const { migrateUp, migrationStatus } = await import("../src/dal/migration-runner.ts");
const { assertSafeTestDatabase } = await import("./pg-test-guard.mjs");

const sqlite = rawDb();
const pool = pgPoolForMigrations();

/* ------------------------------ 归一化 ------------------------------ */

/** 索引列：去掉排序关键字/引号/空白 */
function normalizeColumns(raw) {
  return String(raw)
    .split(",")
    .map((part) =>
      part
        .trim()
        .replace(/\s+(desc|asc)\b/gi, "")
        .replace(/\s+nulls\s+(first|last)\b/gi, "")
        .replace(/"/g, "")
        .trim(),
    )
    .filter(Boolean)
    .join(",");
}

/**
 * WHERE 子句归一化：PostgreSQL 会把部分索引谓词重新加括号
 * （`is_default = 1 AND deleted_at IS NULL` → `(is_default = 1) AND (deleted_at IS NULL)`）。
 * 只做「比较用」的括号剥离：本项目所有部分索引谓词都是简单合取，不存在 OR 嵌套。
 */
function normalizeWhere(raw) {
  let text = String(raw).trim().replace(/\s+/g, " ");
  let previous;
  do {
    previous = text;
    text = text.replace(/\(([^()]*)\)/g, "$1");
  } while (text !== previous);
  return text.replace(/\s+/g, " ").trim();
}

function indexKey(unique, columns, where) {
  return `${unique ? "U" : "I"}:${normalizeColumns(columns)}${where ? `:${normalizeWhere(where)}` : ""}`;
}

/**
 * 默认值归一化。
 * - PostgreSQL 会给字面量加类型转换：`'x'::text`、`0`（bigint 不加）；
 * - SQLite 偶尔把整个表达式包一层括号：`(0)`；
 * - `NULL` 与「没有默认值」等价。
 * 返回 {kind, value} 便于按语义比较（数字 0 与字符串 '0' 不等价）。
 */
function normalizeDefault(raw) {
  if (raw === null || raw === undefined) return null;
  let text = String(raw).trim();
  if (!text || /^null$/i.test(text)) return null;

  text = text.replace(
    /::(character varying|text|bigint|smallint|integer|boolean|double precision|numeric(?:\(\d+,\d+\))?)(\[\])?$/i,
    "",
  );

  // 去掉最外层成对括号（只有整串被一层括号包住时才剥）
  while (text.startsWith("(") && text.endsWith(")") && isWrapped(text)) {
    text = text.slice(1, -1).trim();
  }

  if (/^'.*'$/s.test(text)) return { kind: "string", value: text.slice(1, -1).replace(/''/g, "'") };
  if (/^[+-]?\d+$/.test(text)) return { kind: "number", value: Number(text) };
  if (/^true$/i.test(text)) return { kind: "number", value: 1 };
  if (/^false$/i.test(text)) return { kind: "number", value: 0 };
  return { kind: "expr", value: text.toLowerCase().replace(/\s+/g, " ") };
}

/** 判断整串是否被一对括号完整包住：`(a) OR (b)` 不算 */
function isWrapped(text) {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'") {
      if (inString && text[i + 1] === "'") {
        i += 1;
        continue;
      }
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0 && i !== text.length - 1) return false;
    }
  }
  return depth === 0;
}

/**
 * CHECK 表达式归一化：把 SQLite 的 `enabled IN (0,1)` 与 PostgreSQL 的
 * `enabled = ANY (ARRAY[0, 1])` 归成同一种可比较形式。
 */
function canonicalCheck(raw) {
  let text = String(raw)
    .toLowerCase()
    .replace(/[()"]/g, "")
    .replace(/\s+/g, "");
  text = text.replace(/=anyarray\[0,1\]/g, "in01");
  text = text.replace(/in0,1/g, "in01");
  return text;
}

/** 从 SQLite 建表语句里提取 CHECK(...)（按括号配平，支持嵌套与字符串） */
function extractSqliteChecks(tableSql) {
  const checks = [];
  const re = /CHECK\s*\(/gi;
  let match;
  while ((match = re.exec(tableSql))) {
    let i = match.index + match[0].length;
    const start = i;
    let depth = 1;
    let inString = false;
    while (i < tableSql.length && depth > 0) {
      const ch = tableSql[i];
      if (ch === "'") {
        if (inString && tableSql[i + 1] === "'") {
          i += 2;
          continue;
        }
        inString = !inString;
      } else if (!inString) {
        if (ch === "(") depth += 1;
        else if (ch === ")") depth -= 1;
      }
      i += 1;
    }
    checks.push(canonicalCheck(tableSql.slice(start, i - 1)));
  }
  return checks;
}

/** 识别 PostgreSQL 的布尔 CHECK：col = ANY (ARRAY[0,1])，允许 nullable 变体 */
function classifyPgCheck(def) {
  // pg_get_constraintdef 返回形如 `CHECK ((enabled = ANY (ARRAY[0, 1])))`，先去掉 CHECK 前缀
  const compact = String(def)
    .replace(/[()"\s]/g, "")
    .toLowerCase()
    .replace(/^check/, "");
  // 先匹配 nullable 变体：`col IS NULL OR col = ANY(...)`。否则第一个正则会把整段
  // `colisnullorcol` 当成列名吞掉。
  let m = compact.match(/^([a-z0-9_]+)isnullor\1=anyarray\[0,1\]$/);
  if (m) return { kind: "bool01", column: m[1] };
  m = compact.match(/^([a-z0-9_]+)=anyarray\[0,1\]$/);
  if (m) return { kind: "bool01", column: m[1] };
  return { kind: "other", normalized: canonicalCheck(def) };
}

/* ------------------------------ SQLite 侧 ------------------------------ */

function sqliteSchema() {
  const tables = sqlite
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
  const result = new Map();

  for (const table of tables) {
    const name = table.name;
    const tableSql = String(table.sql ?? "");
    const autoincrement = /AUTOINCREMENT/i.test(tableSql);
    const cols = sqlite.prepare(`PRAGMA table_info(${name})`).all();
    const fks = sqlite.prepare(`PRAGMA foreign_key_list(${name})`).all();
    const indexes = sqlite.prepare(`PRAGMA index_list(${name})`).all();

    const pk = cols
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    const pkKey = pk.join(",");

    const columns = cols.map((c) => ({
      name: c.name,
      // 主键语义上非空（SQLite 的 pragma 对 INTEGER PRIMARY KEY 报 notnull=0）
      notNull: Boolean(c.notnull) || c.pk > 0,
      declaredType: String(c.type || ""),
      expectedUdt: expectedPgUdt(c.type, `${name}.${c.name}`),
      identity: c.pk > 0 && autoincrement && pk.length === 1,
      default: normalizeDefault(c.dflt_value),
    }));

    const uniques = [];
    const explicitIndexes = [];
    for (const item of indexes) {
      const info = sqlite.prepare(`PRAGMA index_info(${item.name})`).all();
      const colsJoined = info.map((c) => c.name).join(",");
      if (item.origin !== "c") {
        // 自动索引：主键索引跳过，其余是 UNIQUE 约束
        if (colsJoined === pkKey) continue;
        if (item.unique) uniques.push(normalizeColumns(colsJoined));
        continue;
      }
      const row = sqlite.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(item.name);
      const whereMatch = String(row?.sql ?? "").match(/WHERE\s+([\s\S]+)$/i);
      explicitIndexes.push(indexKey(Boolean(item.unique), colsJoined, whereMatch ? whereMatch[1] : null));
    }

    result.set(name, {
      columns,
      pk: [...pk],
      uniques: uniques.sort(),
      fks: fks
        .map((fk) => {
          const deleteRule = fk.on_delete && fk.on_delete !== "NO ACTION" ? fk.on_delete : "";
          const updateRule = fk.on_update && fk.on_update !== "NO ACTION" ? fk.on_update : "";
          return `${fk.from}->${fk.table}.${fk.to}${deleteRule ? `/DEL:${deleteRule}` : ""}${updateRule ? `/UPD:${updateRule}` : ""}`;
        })
        .sort(),
      indexes: explicitIndexes.sort(),
      checks: extractSqliteChecks(tableSql).sort(),
    });
  }
  return result;
}

/* ------------------------------ PostgreSQL 侧 ------------------------------ */

async function pgSchema() {
  const tables = await pool.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name NOT LIKE 'schema_migration%'
      ORDER BY table_name`,
  );
  const result = new Map();

  for (const row of tables.rows) {
    const name = row.table_name;

    const cols = await pool.query(
      `SELECT column_name, data_type, udt_name, is_nullable, is_identity, column_default
         FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`,
      [name],
    );

    const pkRes = await pool.query(
      `SELECT a.attname AS name
         FROM pg_index i
         JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(i.indkey)
        WHERE t.relname = $1 AND i.indisprimary
        ORDER BY array_position(i.indkey::int2[], a.attnum)`,
      [name],
    );
    const pk = pkRes.rows.map((r) => r.name);
    const pkSet = new Set(pk);

    const columns = cols.rows.map((c) => ({
      name: c.column_name,
      notNull: c.is_nullable === "NO" || pkSet.has(c.column_name),
      actualUdt: c.udt_name,
      identity: c.is_identity === "YES",
      default: normalizeDefault(c.column_default),
    }));

    const uniques = await pool.query(
      `SELECT c.conkey FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        WHERE c.contype='u' AND t.relname = $1`,
      [name],
    );
    const uniqueCols = [];
    for (const u of uniques.rows) {
      const attrs = await pool.query(
        `SELECT attname FROM pg_attribute
          WHERE attrelid = (SELECT oid FROM pg_class WHERE relname=$1 AND relkind='r')
            AND attnum = ANY($2::smallint[])
          ORDER BY array_position($2::smallint[], attnum)`,
        [name, u.conkey],
      );
      uniqueCols.push(normalizeColumns(attrs.rows.map((a) => a.attname).join(",")));
    }

    const fks = await pool.query(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        WHERE c.contype='f' AND t.relname = $1`,
      [name],
    );

    const checks = await pool.query(
      `SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        WHERE c.contype='c' AND t.relname = $1 ORDER BY c.conname`,
      [name],
    );

    // 显式索引：排除主键索引与 UNIQUE 约束背后的索引
    const idx = await pool.query(
      `SELECT i.indexname, i.indexdef,
              EXISTS (
                SELECT 1 FROM pg_constraint c
                 WHERE c.conindid = (quote_ident(i.schemaname) || '.' || quote_ident(i.indexname))::regclass
                   AND c.contype IN ('p','u')
              ) AS backed
         FROM pg_indexes i
        WHERE i.schemaname='public' AND i.tablename=$1`,
      [name],
    );

    const indexes = [];
    for (const item of idx.rows) {
      if (item.backed) continue;
      const def = String(item.indexdef);
      const colsMatch = def.match(/\(([^)]*)\)/);
      const whereMatch = def.match(/WHERE\s+([\s\S]+)$/i);
      indexes.push(indexKey(/^CREATE UNIQUE/i.test(def), colsMatch ? colsMatch[1] : "", whereMatch ? whereMatch[1] : null));
    }

    result.set(name, {
      columns,
      pk,
      uniques: uniqueCols.sort(),
      fks: fks.rows
        .map((r) => {
          const m = String(r.def).match(/FOREIGN KEY \(([^)]+)\) REFERENCES ([^(]+)\(([^)]+)\)(.*)/);
          if (!m) return String(r.def);
          const deleteRule = /ON DELETE (\w+)/.exec(m[4])?.[1] ?? "";
          const updateRule = /ON UPDATE (\w+)/.exec(m[4])?.[1] ?? "";
          return `${m[1]}->${m[2]}.${m[3]}${deleteRule && deleteRule !== "NO ACTION" ? `/DEL:${deleteRule}` : ""}${updateRule && updateRule !== "NO ACTION" ? `/UPD:${updateRule}` : ""}`;
        })
        .sort(),
      indexes: indexes.sort(),
      checks: checks.rows.map((r) => classifyPgCheck(r.def)),
    });
  }
  return result;
}

/* ------------------------------ 比对 ------------------------------ */

function diffSets(label, left, right, problems) {
  const a = new Set(left);
  const b = new Set(right);
  for (const item of a) if (!b.has(item)) problems.push(`${label}: PostgreSQL 缺少 ${item}`);
  for (const item of b) if (!a.has(item)) problems.push(`${label}: PostgreSQL 多出 ${item}`);
}

function describeDefault(value) {
  return value === null ? "(无)" : `${value.kind}:${JSON.stringify(value.value)}`;
}

async function main() {
  await migrateUp();
  await assertSafeTestDatabase(pool, { destructive: false, context: "schema-diff" });
  const status = await migrationStatus();
  const lite = sqliteSchema();
  const pg = await pgSchema();

  const problems = [];
  const intentional = [];

  for (const name of lite.keys()) if (!pg.has(name)) problems.push(`表缺失：${name}`);
  for (const name of pg.keys()) if (!lite.has(name)) problems.push(`表多余：${name}`);

  for (const [name, l] of lite) {
    const p = pg.get(name);
    if (!p) continue;

    /* ---- 列：名称 / 可空 / 精确类型 / 自增 / 默认值 ---- */
    diffSets(`${name} 列`, l.columns.map((c) => c.name), p.columns.map((c) => c.name), problems);
    for (const column of l.columns) {
      const other = p.columns.find((c) => c.name === column.name);
      if (!other) continue;
      if (column.notNull !== other.notNull) {
        problems.push(
          `${name}.${column.name}: 可空性不一致（SQLite ${column.notNull ? "NOT NULL" : "NULL"} / PG ${other.notNull ? "NOT NULL" : "NULL"}）`,
        );
      }
      if (column.expectedUdt !== other.actualUdt) {
        problems.push(
          `${name}.${column.name}: 类型不一致（SQLite ${column.declaredType || "(无)"} → 期望 ${column.expectedUdt} / 实际 ${other.actualUdt}）`,
        );
      }
      if (column.identity !== other.identity) {
        problems.push(`${name}.${column.name}: 自增不一致（${column.identity} / ${other.identity}）`);
      }
      if (JSON.stringify(column.default) !== JSON.stringify(other.default)) {
        problems.push(
          `${name}.${column.name}: 默认值不一致（SQLite ${describeDefault(column.default)} / PG ${describeDefault(other.default)}）`,
        );
      }
    }

    /* ---- 主键 / 唯一 / 外键 / 索引 ---- */
    diffSets(`${name} 主键`, l.pk, p.pk, problems);
    diffSets(`${name} 唯一约束`, l.uniques, p.uniques, problems);
    diffSets(`${name} 外键`, l.fks, p.fks, problems);
    diffSets(`${name} 索引`, l.indexes, p.indexes, problems);

    /* ---- CHECK 约束 ---- */
    const boolColumns = booleanColumnsOf(name).filter((col) => l.columns.some((c) => c.name === col));
    const pgBoolChecked = new Map();
    const pgOtherChecks = [];
    for (const item of p.checks) {
      if (item.kind === "bool01" && boolColumns.includes(item.column)) {
        pgBoolChecked.set(item.column, true);
        intentional.push(`${name}.${item.column}: PostgreSQL 有 CHECK … IN (0,1)，SQLite 历史 Schema 无`);
      } else if (item.kind === "bool01") {
        problems.push(`${name}: PostgreSQL 存在意外的布尔 CHECK（列 ${item.column} 不在布尔列清单里）`);
      } else {
        pgOtherChecks.push(item.normalized);
      }
    }
    for (const col of boolColumns) {
      if (!pgBoolChecked.has(col)) problems.push(`${name}.${col}: 布尔列缺少 CHECK (col IN (0,1))`);
    }

    const sqliteOtherChecks = [];
    for (const check of l.checks) {
      const m = check.match(/^([a-z0-9_]+)in01$/);
      if (m && boolColumns.includes(m[1]) && pgBoolChecked.has(m[1])) continue; // 与 PG 的布尔 CHECK 等价
      sqliteOtherChecks.push(check);
    }
    diffSets(`${name} CHECK`, sqliteOtherChecks, pgOtherChecks, problems);
  }

  const totalIndexes = (map) => [...map.values()].reduce((n, t) => n + t.indexes.length, 0);
  const expectedBooleanChecks = [...lite.keys()].reduce(
    (n, name) => n + booleanColumnsOf(name).filter((col) => lite.get(name).columns.some((c) => c.name === col)).length,
    0,
  );
  console.log(`SQLite：${lite.size} 张表 / ${totalIndexes(lite)} 个显式索引`);
  console.log(`PostgreSQL：${pg.size} 张表 / ${totalIndexes(pg)} 个显式索引（schema 版本 ${status.currentVersion}）`);
  console.log(`布尔 CHECK 期望 ${expectedBooleanChecks} 个，实际 ${intentional.length} 个`);

  console.log("\n【有意保留的双驱动差异】");
  if (intentional.length === 0) console.log("  （无）");
  for (const item of intentional) console.log(`  · ${item}`);

  if (intentional.length !== expectedBooleanChecks) {
    problems.push(
      `有意差异数量不符：期望 ${expectedBooleanChecks} 个布尔 CHECK，实际 ${intentional.length} 个`,
    );
  }

  if (problems.length === 0) {
    console.log(
      "\n结构一致：表、列、精确类型、可空、自增、默认值、主键、唯一约束、外键（含 ON UPDATE）、索引、CHECK 全部对齐",
    );
    return 0;
  }
  console.log(`\n发现 ${problems.length} 处结构差异：`);
  for (const problem of problems) console.log(`  - ${problem}`);
  return 1;
}

let code = 1;
try {
  code = await main();
} catch (error) {
  console.error("结构比对失败：", error instanceof Error ? error.message : error);
} finally {
  await closePostgresPool();
  if (embedded) await embedded.stop();
  sqlite.close();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows 句柄 */
  }
}
process.exit(code);
