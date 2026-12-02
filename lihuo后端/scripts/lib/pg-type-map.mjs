#!/usr/bin/env node
/**
 * SQLite → PostgreSQL 类型映射的**唯一事实源**。
 *
 * 为什么单独抽出来：baseline 生成器（gen-pg-baseline）和结构比对（schema-diff）
 * 必须用同一套规则，否则「生成时按 A 规则、比对时按 B 规则」，差异检查就失去意义。
 *
 * 规则（与 src/dal/schema/postgres/0001_baseline.sql 头部声明一致）：
 *   INTEGER           → BIGINT（id / 时间 / 计数 / 金额）
 *   0/1 布尔列        → SMALLINT + CHECK (col IN (0,1))
 *   TEXT              → TEXT（JSON 也保持 TEXT，不用 JSONB）
 *   REAL              → DOUBLE PRECISION
 */

/** 0/1 布尔列：映射为 SMALLINT + CHECK */
export const BOOLEAN_COLUMNS = new Set([
  "login_attempts.ok",
  "point_packages.recommended",
  "point_packages.enabled",
  "models.streaming",
  "models.supports_vision",
  "models.supports_tools",
  "models.supports_video",
  "models.enabled",
  "model_prices.enabled",
  "generation_prices.enabled",
  "channel_models.enabled",
  "channel_models.supports_streaming",
  "channel_models.supports_vision",
  "channel_models.supports_tools",
  "channel_models.supports_video",
  "channel_health_checks.ok",
  "user_api_keys.is_default",
  "user_api_keys.last_test_ok",
  "user_key_models.enabled",
  "user_models.supports_streaming",
  "user_models.supports_vision",
  "user_models.supports_tools",
  "byok_quota_plans.enabled",
  "byok_quota_plans.is_default",
  "byok_quota_admissions.counted",
]);

/** 金额列（整数分）与成本列（整数微分）——仅用于注释标注，类型仍是 BIGINT */
export const MONEY_COLUMNS = new Set([
  "users.quota_cents",
  "credit_transactions.amount_cents",
  "credit_transactions.balance_after",
  "point_packages.price_cents",
  "point_orders.price_cents",
  "usage_records.reserved_cents",
  "usage_records.cost_cents",
  "model_prices.in_cents_per_1k",
  "model_prices.out_cents_per_1k",
  "generation_prices.cents_per_call",
  "channel_model_usage_daily.sales_cents",
  "channel_model_usage_daily.upstream_cost_micros",
  "channel_models.upstream_in_micros_per_1k",
  "channel_models.upstream_out_micros_per_1k",
  "channel_models.upstream_call_micros",
  "usage_records.upstream_cost_micros",
]);

/**
 * SQLite 声明类型 → 期望的 PostgreSQL 类型（baseline DDL 里的写法）
 * @param {string} columnType SQLite 的 type（PRAGMA table_info.type）
 * @param {string} key `${table}.${column}`，用于识别布尔列
 */
export function expectedPgType(columnType, key) {
  if (BOOLEAN_COLUMNS.has(key)) return "SMALLINT";
  const t = String(columnType || "").toUpperCase();
  if (t.includes("INT")) return "BIGINT";
  if (t.includes("CHAR") || t.includes("CLOB") || t.includes("TEXT") || t.includes("JSON")) return "TEXT";
  if (t.includes("REAL") || t.includes("FLOA") || t.includes("DOUB")) return "DOUBLE PRECISION";
  if (t.includes("NUM") || t.includes("DEC")) return "NUMERIC";
  if (t.includes("BLOB") || t === "") return "BYTEA";
  return `UNKNOWN(${t})`;
}

/** 期望的 PostgreSQL 内部类型名（information_schema.columns.udt_name） */
export function expectedPgUdt(columnType, key) {
  const mapped = expectedPgType(columnType, key);
  switch (mapped) {
    case "SMALLINT":
      return "int2";
    case "BIGINT":
      return "int8";
    case "TEXT":
      return "text";
    case "DOUBLE PRECISION":
      return "float8";
    case "NUMERIC":
      return "numeric";
    case "BYTEA":
      return "bytea";
    default:
      return mapped;
  }
}

/** 该表是否声明了布尔列 */
export function booleanColumnsOf(table) {
  return [...BOOLEAN_COLUMNS]
    .filter((key) => key.startsWith(`${table}.`))
    .map((key) => key.slice(table.length + 1));
}
