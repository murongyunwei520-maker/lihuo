#!/usr/bin/env node
/**
 * 测试数据库安全护栏。
 *
 * 为什么需要它：
 * 测试脚本里有 `DROP SCHEMA public CASCADE` 和批量 `DELETE`，一旦环境变量指错
 * （比如把 PGDATABASE 指到线上库），后果不可逆。这里在**执行破坏性语句之前**
 * 校验真实连接目标，而不是相信调用方传进来的配置。
 *
 * 判定顺序（任何一项不通过都抛 UnsafeTestDatabaseError，不做“尽力而为”）：
 *   1. 库名黑名单：postgres / templateN / 含 prod / production / live / master / primary
 *   2. 库名白名单：必须形如 *_test / test_* / 含 _test_ 段，或在 TEST_PG_ALLOWED_DATABASES 里
 *   3. 来源授权：内置托管实例（TEST_PG_MANAGED_INSTANCE=1）或外部实例已显式确认
 *      （TEST_PG_EXTERNAL_ACK=1）
 *   4. 主机：回环地址，或显式 TEST_PG_ALLOW_REMOTE=1
 *   5. 破坏性操作：托管实例可直接执行；外部实例需 TEST_PG_ALLOW_DESTRUCTIVE=1
 *
 * 所有检查都基于 `SELECT current_database() / inet_server_addr()` 的真实返回值，
 * 不读 PGDATABASE 之类的配置——配置可以写错，服务端回答不会。
 */

export class UnsafeTestDatabaseError extends Error {
  constructor(message) {
    super(message);
    this.name = "UnsafeTestDatabaseError";
    this.code = "unsafe_test_database";
  }
}

/** 绝不允许作为测试目标（即使显式授权也不放行） */
const FORBIDDEN_DATABASE = [
  { pattern: /^postgres$/i, reason: "postgres 是实例维护库" },
  { pattern: /^template\d+$/i, reason: "template 库是建库模板" },
  { pattern: /(^|[_\-.])prod([_\-.]|$)/i, reason: "库名包含 prod" },
  { pattern: /(^|[_\-.])production([_\-.]|$)/i, reason: "库名包含 production" },
  { pattern: /(^|[_\-.])staging([_\-.]|$)/i, reason: "库名包含 staging" },
  { pattern: /(^|[_\-.])live([_\-.]|$)/i, reason: "库名包含 live" },
  { pattern: /^master$/i, reason: "master 是主库保留名" },
  { pattern: /^primary$/i, reason: "primary 是主库保留名" },
];

/** 测试库命名约定：lihuo_test / test_lihuo / lihuo_test_a / lihuotest 均可 */
const TEST_DATABASE_HINT = /(^|[_\-.])test([_\-.]|$)|test$/i;

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", "local", ""]);

/** inet_server_addr() 返回 inet 类型，会带掩码（127.0.0.1/32、::1/128）→ 去掉再比较 */
function bareHost(host) {
  return String(host ?? "").trim().toLowerCase().replace(/\/\d+$/, "");
}

function flag(name) {
  return process.env[name] === "1";
}

function allowList() {
  return (process.env.TEST_PG_ALLOWED_DATABASES || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * 纯函数校验（不连库），便于单测。
 * @param {{database: string, host?: string, user?: string}} target
 * @param {{destructive?: boolean, managed?: boolean, externalAck?: boolean, allowRemote?: boolean, allowDestructive?: boolean, allowed?: string[]}} options
 */
export function evaluateTarget(target, options = {}) {
  const database = String(target.database ?? "").trim();
  const host = bareHost(target.host);
  const managed = options.managed ?? flag("TEST_PG_MANAGED_INSTANCE");
  const externalAck = options.externalAck ?? flag("TEST_PG_EXTERNAL_ACK");
  const allowRemote = options.allowRemote ?? flag("TEST_PG_ALLOW_REMOTE");
  const allowDestructive = options.allowDestructive ?? flag("TEST_PG_ALLOW_DESTRUCTIVE");
  const allowed = options.allowed ?? allowList();
  const destructive = Boolean(options.destructive);
  const failures = [];

  if (!database) failures.push("无法确定目标数据库名（current_database() 为空）");

  for (const rule of FORBIDDEN_DATABASE) {
    if (rule.pattern.test(database)) failures.push(`目标库 ${database} 被禁止：${rule.reason}`);
  }

  if (database && !TEST_DATABASE_HINT.test(database) && !allowed.includes(database)) {
    failures.push(
      `目标库 ${database} 不像测试库：需要形如 *_test / test_*，或把它加入 TEST_PG_ALLOWED_DATABASES`,
    );
  }

  if (!managed && !externalAck) {
    failures.push("连接外部数据库必须先显式确认：设置 TEST_PG_EXTERNAL_ACK=1");
  }

  if (host && !LOOPBACK.has(host.toLowerCase()) && !allowRemote) {
    failures.push(`目标主机 ${host} 不是回环地址：远程测试需显式设置 TEST_PG_ALLOW_REMOTE=1`);
  }

  if (destructive && !managed && !allowDestructive) {
    failures.push("在外部数据库执行破坏性操作需显式授权：设置 TEST_PG_ALLOW_DESTRUCTIVE=1");
  }

  return { ok: failures.length === 0, failures, target: { database, host } };
}

/** 纯函数版断言：不通过直接抛错 */
export function assertSafeTarget(target, options = {}) {
  const verdict = evaluateTarget(target, options);
  if (!verdict.ok) {
    throw new UnsafeTestDatabaseError(
      `拒绝在 ${target.database || "?"}@${target.host || "?"} 上执行测试操作：\n  - ${verdict.failures.join("\n  - ")}`,
    );
  }
}

/**
 * 读取真实连接目标并校验。
 *
 * @param {{query: Function}} client pg.Pool 或 PoolClient（只要有 query 方法）
 * @param {{destructive?: boolean, context?: string}} options
 */
export async function assertSafeTestDatabase(client, options = {}) {
  const res = await client.query(
    `SELECT current_database() AS db,
            current_user AS usr,
            COALESCE(inet_server_addr()::text, 'local') AS addr,
            inet_server_port() AS port`,
  );
  const row = res.rows[0] ?? {};
  const target = {
    database: String(row.db ?? ""),
    // 对外暴露归一化后的主机（去掉 inet 掩码），调用方拿去日志/断言都干净
    host: bareHost(row.addr),
    user: String(row.usr ?? ""),
    port: row.port ?? null,
    context: options.context ?? "",
  };
  assertSafeTarget(target, { destructive: options.destructive });
  return target;
}

/** 人类可读的目标描述（不含密码） */
export function describeTarget(target) {
  return `${target.database}@${target.host}${target.port ? `:${target.port}` : ""}`;
}

export default { assertSafeTestDatabase, assertSafeTarget, evaluateTarget, describeTarget, UnsafeTestDatabaseError };
