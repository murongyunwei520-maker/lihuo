#!/usr/bin/env node
/**
 * SQL 占位符转换单测（纯函数，不连库）。
 *
 * 覆盖：字符串 / 转义 / 标识符 / 行注释 / 块注释（嵌套）/ dollar-quote /
 * JSON 与 JSONPath 运算符 / 已有 $n / 数量校验 / 未闭合结构报错。
 */

import { convertPlaceholders, SqlPlaceholderError } from "../src/dal/sql-placeholder.ts";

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

function eq(name, sql, expected, params) {
  let actual;
  try {
    actual = convertPlaceholders(sql, params).text;
  } catch (error) {
    check(name, false, `抛错 ${error.message}`);
    return;
  }
  check(name, actual === expected, `\n      期望: ${expected}\n      实际: ${actual}`);
}

function throws(name, sql, params, codeHint = "") {
  try {
    convertPlaceholders(sql, params);
    check(name, false, "未抛错");
  } catch (error) {
    const ok = error instanceof SqlPlaceholderError && error.message.includes(codeHint);
    check(name, ok, `${error.name}: ${error.message}`);
  }
}

console.log("\n[1] 基础替换与编号");

eq("单个占位符", "SELECT * FROM t WHERE id = ?", "SELECT * FROM t WHERE id = $1", 1);
eq(
  "多个占位符按顺序编号",
  "SELECT * FROM t WHERE a = ? AND b = ? AND c = ?",
  "SELECT * FROM t WHERE a = $1 AND b = $2 AND c = $3",
  3,
);
eq(
  "INSERT 多列",
  "INSERT INTO t (a, b, c) VALUES (?, ?, ?)",
  "INSERT INTO t (a, b, c) VALUES ($1, $2, $3)",
  3,
);
eq("无占位符", "SELECT 1", "SELECT 1", 0);
eq("占位符在末尾", "SELECT * FROM t WHERE a = ?", "SELECT * FROM t WHERE a = $1", 1);

console.log("\n[2] 单引号字符串");

eq("字符串里的问号不改", "SELECT * FROM t WHERE a = '?'", "SELECT * FROM t WHERE a = '?'", 0);
eq(
  "字符串 + 真实占位符",
  "SELECT * FROM t WHERE a = '?' AND b = ?",
  "SELECT * FROM t WHERE a = '?' AND b = $1",
  1,
);
eq(
  "双单引号转义",
  "SELECT * FROM t WHERE a = 'it''s ? here' AND b = ?",
  "SELECT * FROM t WHERE a = 'it''s ? here' AND b = $1",
  1,
);
eq(
  "多个连续转义引号",
  "SELECT 'a''''?''b', ?",
  "SELECT 'a''''?''b', $1",
  1,
);
eq("E'' 反斜杠转义", "SELECT E'it\\'s ?', ?", "SELECT E'it\\'s ?', $1", 1);
eq("小写 e''", "SELECT e'x\\'?', ?", "SELECT e'x\\'?', $1", 1);

console.log("\n[3] 双引号标识符");

eq('标识符里的问号', 'SELECT "we?ird" FROM t WHERE a = ?', 'SELECT "we?ird" FROM t WHERE a = $1', 1);
eq('双引号转义', 'SELECT "a""?b" FROM t WHERE c = ?', 'SELECT "a""?b" FROM t WHERE c = $1', 1);

console.log("\n[4] 注释");

eq(
  "行注释里的问号",
  "SELECT a FROM t -- 这里有个 ?\nWHERE a = ?",
  "SELECT a FROM t -- 这里有个 ?\nWHERE a = $1",
  1,
);
eq("块注释里的问号", "SELECT a /* ? */ FROM t WHERE a = ?", "SELECT a /* ? */ FROM t WHERE a = $1", 1);
eq(
  "嵌套块注释",
  "SELECT a /* outer /* inner ? */ still ? */ FROM t WHERE a = ?",
  "SELECT a /* outer /* inner ? */ still ? */ FROM t WHERE a = $1",
  1,
);
eq(
  "注释中的引号不干扰后续解析",
  "SELECT a -- it's fine ?\nFROM t WHERE a = ?",
  "SELECT a -- it's fine ?\nFROM t WHERE a = $1",
  1,
);

console.log("\n[5] dollar-quoted 字符串");

eq("$$ 包裹", "SELECT $$ ? $$, ?", "SELECT $$ ? $$, $1", 1);
eq("带 tag", "SELECT $tag$ ? $tag$, ?", "SELECT $tag$ ? $tag$, $1", 1);
eq(
  "dollar-quote 内含引号与注释符",
  "SELECT $fn$ 'x' /* y */ ? $fn$, ?",
  "SELECT $fn$ 'x' /* y */ ? $fn$, $1",
  1,
);
eq("$$ 内出现 $1 也不改", "SELECT $$ $1 $$", "SELECT $$ $1 $$", 0);

console.log("\n[6] JSON / JSONPath 运算符不误转换");

eq("?| 运算符", "SELECT * FROM t WHERE data ?| array['a']", "SELECT * FROM t WHERE data ?| array['a']", 0);
eq("?& 运算符", "SELECT * FROM t WHERE data ?& array['a']", "SELECT * FROM t WHERE data ?& array['a']", 0);
eq("?| 与占位符共存", "SELECT * FROM t WHERE data ?| ? AND id = ?", "SELECT * FROM t WHERE data ?| $1 AND id = $2", 2);
eq("?& 与占位符共存", "SELECT * FROM t WHERE data ?& ?", "SELECT * FROM t WHERE data ?& $1", 1);
eq("?? 转义为字面 ?", "SELECT a ?? b FROM t", "SELECT a ? b FROM t", 0);
eq(
  "?? 转义后仍能正确编号",
  "SELECT * FROM t WHERE data ?? 'k' AND id = ?",
  "SELECT * FROM t WHERE data ? 'k' AND id = $1",
  1,
);
eq(
  "?? 转义 + ?| 运算符共存",
  "SELECT * FROM t WHERE data ?| array[?] AND meta ?? 'k'",
  "SELECT * FROM t WHERE data ?| array[$1] AND meta ? 'k'",
  1,
);
eq("@? jsonpath 运算符", "SELECT * FROM t WHERE data @? '$.a'", "SELECT * FROM t WHERE data @? '$.a'", 0);
eq("@? 与占位符共存", "SELECT * FROM t WHERE data @? ? AND id = ?", "SELECT * FROM t WHERE data @? $1 AND id = $2", 2);
eq("@ 与 ? 分开写仍是占位符", "SELECT * FROM t WHERE col @ ?", "SELECT * FROM t WHERE col @ $1", 1);

console.log("\n[7] 已有 $n 占位符");

eq("已有 $1 原样保留", "SELECT * FROM t WHERE a = $1", "SELECT * FROM t WHERE a = $1", undefined);
eq("已有 $1/$2 原样保留", "SELECT $1, $2", "SELECT $1, $2", undefined);
eq("纯 $n 与参数个数一致时通过", "SELECT $1, $2, $3", "SELECT $1, $2, $3", 3);
throws("纯 $n 参数少于编号", "SELECT $1, $2", 1, "不一致");
throws("纯 $n 参数多于编号", "SELECT $1, $2", 3, "不一致");
throws("纯 $n 编号跳号", "SELECT $1, $3", 2, "不连续");
throws("纯 $n 从 $2 开始（缺少 $1）", "SELECT $2", 1, "不连续");
throws("$0 非法", "SELECT $0", 1, "$0");
throws("? 与 $n 混用直接报错", "SELECT ? , $2", 2, "两种占位符");
throws("未转义的原生 ? 运算符报错", "SELECT * FROM t WHERE data ? 'k'", 0, "原生 ? 运算符");
throws("未转义的原生 ? 运算符（双引号字面量）", 'SELECT * FROM t WHERE data ? "k"', 0, "原生 ? 运算符");
throws("未转义的原生 ? 运算符（右操作数是参数）", "SELECT * FROM t WHERE data ? ?", 2, "原生 ? 运算符");

console.log("\n[7b] effectivePlaceholders");

const seeEffective = (sql, paramCount) => {
  try {
    return convertPlaceholders(sql, paramCount);
  } catch {
    return null;
  }
};
check(
  "? 写法 effective = 转换个数",
  seeEffective("SELECT ? , ?", 2)?.effectivePlaceholders === 2,
  JSON.stringify(seeEffective("SELECT ? , ?", 2)),
);
check(
  "纯 $n 写法 effective = 最大编号",
  seeEffective("SELECT $1 , $2", 2)?.effectivePlaceholders === 2,
  JSON.stringify(seeEffective("SELECT $1 , $2", 2)),
);
check(
  "无占位符 effective = 0",
  seeEffective("SELECT 1", 0)?.effectivePlaceholders === 0,
  JSON.stringify(seeEffective("SELECT 1", 0)),
);

console.log("\n[8] 参数数量校验");

throws("占位符多于参数", "SELECT * FROM t WHERE a = ? AND b = ?", 1, "不一致");
throws("参数多于占位符", "SELECT * FROM t WHERE a = ?", 2, "不一致");
throws("无占位符却传了参数", "SELECT 1", 1, "不一致");

console.log("\n[9] 未闭合结构");

throws("未闭合单引号", "SELECT 'abc", 0, "未闭合");
throws("未闭合双引号", 'SELECT "abc', 0, "未闭合");
throws("未闭合块注释", "SELECT 1 /* abc", 0, "未闭合");
throws("未闭合 dollar-quote", "SELECT $$ abc", 0, "未闭合");

console.log("\n[10] 边界与真实业务 SQL");

eq(
  "ON CONFLICT DO UPDATE",
  "INSERT INTO model_prices (model, in_cents_per_1k) VALUES (?, ?) ON CONFLICT(model) DO UPDATE SET in_cents_per_1k = excluded.in_cents_per_1k",
  "INSERT INTO model_prices (model, in_cents_per_1k) VALUES ($1, $2) ON CONFLICT(model) DO UPDATE SET in_cents_per_1k = excluded.in_cents_per_1k",
  2,
);
eq(
  "类型转换 ::text",
  "SELECT a::text FROM t WHERE b = ?::int",
  "SELECT a::text FROM t WHERE b = $1::int",
  1,
);
eq(
  "多行 SQL 与缩进",
  "SELECT *\n  FROM t\n WHERE a = ?\n   AND b = ?",
  "SELECT *\n  FROM t\n WHERE a = $1\n   AND b = $2",
  2,
);
eq(
  "算术问号不存在",
  "SELECT a + b * c FROM t WHERE d = ?",
  "SELECT a + b * c FROM t WHERE d = $1",
  1,
);
eq("空字符串", "", "", 0);
eq("只有注释", "-- ?\n", "-- ?\n", 0);
eq(
  "字符串紧贴占位符",
  "SELECT 'a'||? FROM t",
  "SELECT 'a'||$1 FROM t",
  1,
);
eq(
  "IN 列表",
  "SELECT * FROM t WHERE id IN (?, ?, ?)",
  "SELECT * FROM t WHERE id IN ($1, $2, $3)",
  3,
);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
