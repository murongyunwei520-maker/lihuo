import { ApiError } from "../http/context.ts";
import type { ModelRecord, ParamConstraint } from "./registry.ts";

/**
 * 模型参数的运行期校验与归一化。
 *
 * 语义来源：AID Studio `ModelParameterValidator`（MIT，Copyright 2026 光子讯息(杭州)科技有限公司）的
 * 「能力声明即唯一真相、执行前按约束收窄并归一化」原则。AID 那套是通用 JSON-Schema 引擎（支持嵌套条件、
 * 三值逻辑、条件动作），离火的模型表用扁平的 `constraints: { enum | range }`，因此这里只移植与当前数据结构
 * 相关的那部分语义，不引入 AID 的规则引擎与表结构：
 *
 * - `supported: false`：该取值明确不支持，直接拒绝（对应 AID 的三值逻辑里「声明为不支持」）。
 * - `enum`：取值必须落在 options 内。
 * - `range`：按数值比较，字符串数字会被收敛成 number（multipart 表单天然只有字符串）。
 * - 声明了约束但缺省：不自动补值，交由 `defaultParameters` 处理，避免两处默认值互相覆盖。
 *
 * 校验发生在预扣积分之前：参数不合法就不应该扣费，也不应该把请求发给上游。
 */

export type ParamIssueCode = "not_supported" | "not_in_options" | "out_of_range" | "not_a_number";

export interface ParamIssue {
  field: string;
  code: ParamIssueCode;
  message: string;
}

const NUMERIC = /^-?\d+(?:\.\d+)?$/;

function toNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && NUMERIC.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function checkOne(field: string, value: unknown, constraint: ParamConstraint): { issue?: ParamIssue; value: unknown } {
  if (constraint.type === "enum") {
    if (constraint.supported === false) {
      return { issue: { field, code: "not_supported", message: `参数 ${field} 在当前模型上不支持` }, value };
    }
    const raw = typeof value === "string" || typeof value === "number" ? String(value) : "";
    if (!constraint.options.includes(raw)) {
      return {
        issue: { field, code: "not_in_options", message: `参数 ${field} 只能是：${constraint.options.join(" / ")}` },
        value,
      };
    }
    // 回写规范写法，避免 "2K" / "2k" 这类大小写差异被上游拒绝
    return { value: raw };
  }

  const numeric = toNumber(value);
  if (numeric === null) {
    return { issue: { field, code: "not_a_number", message: `参数 ${field} 必须是数字` }, value };
  }
  if (numeric < constraint.min || numeric > constraint.max) {
    return {
      issue: { field, code: "out_of_range", message: `参数 ${field} 需在 ${constraint.min}–${constraint.max} 之间` },
      value,
    };
  }
  return { value: numeric };
}

/**
 * 校验并归一化参数。返回新的参数对象，不修改入参。
 * @throws ApiError 400 invalid_parameter（只报第一条，避免把内部约束全量暴露）
 */
export function applyModelParams(model: ModelRecord, params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...params };
  for (const [field, constraint] of Object.entries(model.constraints ?? {})) {
    const value = out[field];
    if (value === undefined || value === null || value === "") continue;
    const result = checkOne(field, value, constraint);
    if (result.issue) throw new ApiError(400, "invalid_parameter", result.issue.message);
    out[field] = result.value;
  }
  return out;
}

/** 只收集问题、不抛错，供管理后台「校验当前配置」一类只读场景使用。 */
export function inspectModelParams(model: ModelRecord, params: Record<string, unknown>): ParamIssue[] {
  const issues: ParamIssue[] = [];
  for (const [field, constraint] of Object.entries(model.constraints ?? {})) {
    const value = params[field];
    if (value === undefined || value === null || value === "") continue;
    const result = checkOne(field, value, constraint);
    if (result.issue) issues.push(result.issue);
  }
  return issues;
}
