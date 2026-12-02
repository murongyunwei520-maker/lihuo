#!/usr/bin/env node
/**
 * 配置探针：在独立进程里 import env.ts，输出判定结果（不启服务、不连库）。
 * 供 scripts/db-config-test.mjs 使用。
 */

const { env, assertConfig, assertCriticalConfig } = await import("../../src/env.ts");

console.log(
  JSON.stringify({
    driver: env.db.driver,
    driverRaw: env.db.driverRaw,
    driverInvalid: env.db.driverInvalid,
    ssl: env.db.postgres.ssl,
    autoMigrate: env.db.autoMigrate,
    critical: assertCriticalConfig(),
    problems: assertConfig(),
  }),
);
