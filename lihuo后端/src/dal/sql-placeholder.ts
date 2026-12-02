/**
 * SQL 占位符转换：SQLite 风格 `?` → PostgreSQL 风格 `$1..$n`。
 *
 * 为什么不是正则替换：`?` 可能合法地出现在
 *   - 单引号字符串（含 `''` 转义、`E'...'` 反斜杠转义）
 *   - 双引号标识符（含 `""` 转义）
 *   - 行注释 `--`、块注释 `/* *\/`（含嵌套）
 *   - PostgreSQL dollar-quoted 字符串 `$$ ... $$` / `$tag$ ... $tag$`
 *   - JSON / JSONPath 运算符 `?|`、`?&`、`@?`
 *   - 已经写好的 `$1` 占位符
 * 这些位置一律不能改写，因此这里用单次扫描的状态机，而不是正则。
 *
 * 约定：
 * - 只替换真正的占位符，按出现顺序编号；
 * - `??` 是**转义**，输出单个字面 `?`（用于 PostgreSQL 原生 jsonb `?` 运算符）；
 * - 原生 `?` 运算符若未转义（形如 `col ? 'key'`），直接报错而不是猜——猜错会静默错位参数；
 * - 已存在的 `$n` 原样保留（不重新编号）；纯 `$n` 写法会校验编号连续且与参数个数一致；
 * - 占位符个数与传入参数个数不一致时抛错，不做“尽力而为”的猜测；
 * - 字符串/注释内容逐字节保留，不做任何规范化。
 */

export class SqlPlaceholderError extends Error {
  readonly code = "sql_placeholder_error";

  constructor(message: string) {
    super(message);
    this.name = "SqlPlaceholderError";
  }
}

export interface ConvertedSql {
  /** 转换后的 SQL（可直接交给 pg） */
  text: string;
  /** 本次由 `?` 转换出的占位符个数 */
  placeholders: number;
  /** SQL 中已存在 `$n` 时记录其最大编号（用于混合写法校验） */
  existingNumbered: number;
  /** 生效的占位符总数：有 `?` 时等于 placeholders，纯 `$n` 时等于 existingNumbered */
  effectivePlaceholders: number;
}

/** 判断 `$` 后面是否是 dollar-quote 起始标记，返回完整标记（如 `$$`、`$tag$`）或 null */
function readDollarTag(sql: string, index: number): string | null {
  // index 指向 '$'
  let i = index + 1;
  if (sql[i] === "$") return "$$";
  const start = i;
  while (i < sql.length && /[A-Za-z0-9_]/.test(sql[i])) i += 1;
  if (i === start) return null;
  // PostgreSQL 要求 tag 首字符不能是数字
  if (/[0-9]/.test(sql[start])) return null;
  if (sql[i] !== "$") return null;
  return sql.slice(index, i + 1);
}

/** 判断 `$` 后面是否是 `$n` 形式的已有占位符，返回编号或 null */
function readNumberedPlaceholder(sql: string, index: number): number | null {
  let i = index + 1;
  const start = i;
  while (i < sql.length && sql[i] >= "0" && sql[i] <= "9") i += 1;
  if (i === start) return null;
  return Number(sql.slice(start, i));
}

/**
 * 把 `?` 占位符转换成 `$n`。
 *
 * @param sql 原始 SQL
 * @param paramCount 调用方准备传入的参数个数；用于严格校验，传 undefined 则跳过校验
 */
export function convertPlaceholders(sql: string, paramCount?: number): ConvertedSql {
  let out = "";
  let count = 0;
  let existingNumbered = 0;
  const numbered = new Set<number>();
  let i = 0;
  /** 上一个非空白字符是否为「表达式结尾」（标识符/右括号/右方括号） */
  let prevEndsExpression = false;

  const nextNonSpaceChar = (index: number): string => {
    let j = index + 1;
    while (j < sql.length && /\s/.test(sql[j]!)) j += 1;
    return j < sql.length ? sql[j]! : "";
  };

  while (i < sql.length) {
    const ch = sql[i];

    /* ---------------- 单引号字符串 ---------------- */
    if (ch === "'") {
      const start = i;
      i += 1;
      for (;;) {
        if (i >= sql.length) throw new SqlPlaceholderError("SQL 中存在未闭合的单引号字符串");
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += sql.slice(start, i);
      continue;
    }

    /* ---------------- E'...' 转义字符串 ---------------- */
    if ((ch === "E" || ch === "e") && sql[i + 1] === "'" && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? "")) {
      const start = i;
      i += 2;
      for (;;) {
        if (i >= sql.length) throw new SqlPlaceholderError("SQL 中存在未闭合的 E'' 字符串");
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += sql.slice(start, i);
      continue;
    }

    /* ---------------- 双引号标识符 ---------------- */
    if (ch === '"') {
      const start = i;
      i += 1;
      for (;;) {
        if (i >= sql.length) throw new SqlPlaceholderError("SQL 中存在未闭合的双引号标识符");
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += sql.slice(start, i);
      continue;
    }

    /* ---------------- 行注释 ---------------- */
    if (ch === "-" && sql[i + 1] === "-") {
      const start = i;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      out += sql.slice(start, i);
      continue;
    }

    /* ---------------- 块注释（支持嵌套） ---------------- */
    if (ch === "/" && sql[i + 1] === "*") {
      const start = i;
      let depth = 0;
      while (i < sql.length) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
          continue;
        }
        if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
          if (depth === 0) break;
          continue;
        }
        i += 1;
      }
      if (depth !== 0) throw new SqlPlaceholderError("SQL 中存在未闭合的块注释");
      out += sql.slice(start, i);
      continue;
    }

    /* ---------------- dollar-quoted 字符串 ---------------- */
    if (ch === "$") {
      const tag = readDollarTag(sql, i);
      if (tag) {
        const start = i;
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) throw new SqlPlaceholderError(`SQL 中存在未闭合的 dollar-quoted 字符串 ${tag}`);
        i = end + tag.length;
        out += sql.slice(start, i);
        continue;
      }
      const placeholderNo = readNumberedPlaceholder(sql, i);
      if (placeholderNo !== null) {
        if (placeholderNo === 0) {
          throw new SqlPlaceholderError("PostgreSQL 参数编号从 $1 开始，$0 不是合法占位符");
        }
        numbered.add(placeholderNo);
        existingNumbered = Math.max(existingNumbered, placeholderNo);
        out += `$${placeholderNo}`;
        i += 1 + String(placeholderNo).length;
        prevEndsExpression = false;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    /* ---------------- 问号：占位符 / 转义 / 运算符 ---------------- */
    if (ch === "?") {
      const next = sql[i + 1] ?? "";

      // `??` = 转义，输出一个字面 `?`（PostgreSQL jsonb 存在运算符）
      if (next === "?") {
        out += "?";
        i += 2;
        prevEndsExpression = false;
        continue;
      }
      // JSON / JSONPath 运算符：?|  ?&
      if (next === "|" || next === "&") {
        out += ch + next;
        i += 2;
        prevEndsExpression = false;
        continue;
      }
      // `@?` 必须紧邻：中间有空白就是 `@` 与占位符两个 token（`col @ ?` 里的 ? 仍是参数）
      if (sql[i - 1] === "@") {
        out += ch;
        i += 1;
        prevEndsExpression = false;
        continue;
      }

      // 原生 `?` 运算符未转义：`<表达式> ? <字面量>`。占位符不会长这样
      // （占位符前面一定是运算符/逗号/左括号），所以这里明确报错而不是猜。
      if (prevEndsExpression) {
        const following = nextNonSpaceChar(i);
        if (following === "'" || following === '"' || following === "$" || following === "?" || following === "(") {
          const snippet = sql.slice(Math.max(0, i - 24), Math.min(sql.length, i + 24)).replace(/\s+/g, " ");
          throw new SqlPlaceholderError(
            `疑似 PostgreSQL 原生 ? 运算符（…${snippet}…）。` +
              `如果要表达字面 ? 请写成 ??，否则请检查占位符前后的运算符。`,
          );
        }
      }

      count += 1;
      out += `$${count}`;
      i += 1;
      prevEndsExpression = false;
      continue;
    }

    // 普通字符：维护「是否表达式结尾」，用于识别未转义的原生 ? 运算符
    // 表达式结尾只认标识符字符与 ) ]；引号/点号等保守处理，宁可不报错也不误报
    if (/[A-Za-z0-9_$)\]]/.test(ch)) prevEndsExpression = true;
    else if (!/\s/.test(ch)) prevEndsExpression = false;
    out += ch;
    i += 1;
  }

  if (existingNumbered > 0 && count > 0) {
    throw new SqlPlaceholderError(
      `SQL 同时包含 ? 与 $n 两种占位符（?×${count}，已有 $${existingNumbered}），无法确定参数顺序；请统一成一种写法`,
    );
  }

  // 纯 $n 写法：编号必须从 1 连续到 max，否则 pg 会报「参数 $k 未使用」这类难懂的错
  if (existingNumbered > 0) {
    for (let n = 1; n <= existingNumbered; n += 1) {
      if (!numbered.has(n)) {
        throw new SqlPlaceholderError(
          `SQL 的参数编号不连续：缺少 $${n}（已出现 ${[...numbered].sort((a, b) => a - b).join(", ")}）`,
        );
      }
    }
    const extra = [...numbered].filter((n) => n > existingNumbered);
    if (extra.length) throw new SqlPlaceholderError(`SQL 中存在超出最大编号的参数：${extra.join(", ")}`);
  }

  const effective = count > 0 ? count : existingNumbered;

  if (paramCount !== undefined && effective !== paramCount) {
    const kind = count > 0 ? "? 占位符" : "$n 占位符";
    throw new SqlPlaceholderError(
      `SQL ${kind}数量(${effective})与参数数量(${paramCount})不一致：${sql.slice(0, 160).replace(/\s+/g, " ")}`,
    );
  }

  return { text: out, placeholders: count, existingNumbered, effectivePlaceholders: effective };
}
