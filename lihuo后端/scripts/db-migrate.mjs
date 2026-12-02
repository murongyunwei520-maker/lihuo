#!/usr/bin/env node
/**
 * PostgreSQL 迁移 CLI。
 *
 * 用法：
 *   node --experimental-strip-types scripts/db-migrate.mjs status
 *   node --experimental-strip-types scripts/db-migrate.mjs up
 *   node --experimental-strip-types scripts/db-migrate.mjs check
 *
 * 只对 PostgreSQL 生效；连接参数来自 PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD。
 * 密码只从环境变量读，输出里不会打印。
 */

import { env } from "../src/env.ts";
import { closePostgresPool } from "../src/dal/postgres.ts";
import { checkMigrations, listMigrations, migrateUp, migrationStatus } from "../src/dal/migration-runner.ts";

const command = (process.argv[2] || "status").toLowerCase();

function target() {
  const pg = env.db.postgres;
  return `${pg.user}@${pg.host}:${pg.port}/${pg.database}`;
}

function printStatus(status) {
  console.log(`目标：${target()}`);
  console.log(`当前版本：${status.currentVersion ?? "(未初始化)"}`);
  console.log(`已应用：${status.applied.length}`);
  for (const row of status.applied) {
    console.log(`  ✓ ${row.version}  ${row.name}  ${row.duration_ms}ms`);
  }
  console.log(`待执行：${status.pending.length}`);
  for (const file of status.pending) {
    console.log(`  · ${file.version}  ${file.name}`);
  }
  if (status.drifted.length) {
    console.log(`⚠ checksum 漂移：${status.drifted.map((item) => item.version).join(", ")}`);
  }
  if (status.missingFiles.length) {
    console.log(`⚠ 已应用但源文件缺失：${status.missingFiles.join(", ")}`);
  }
}

async function main() {
  if (!process.env.PGPASSWORD) {
    console.error("缺少 PGPASSWORD，拒绝连接（不提供默认密码）");
    process.exit(2);
  }

  if (command === "status") {
    printStatus(await migrationStatus());
    return;
  }

  if (command === "up") {
    const files = listMigrations();
    console.log(`发现 ${files.length} 个迁移，目标：${target()}`);
    const result = await migrateUp({ log: (msg) => console.log(msg) });
    console.log(`完成：新应用 ${result.applied.length} 个，已是最新 ${result.skipped.length} 个`);
    printStatus(await migrationStatus());
    return;
  }

  if (command === "check") {
    const result = await checkMigrations();
    printStatus(result.status);
    if (result.ok) {
      console.log("完整性检查通过");
      return;
    }
    console.error("完整性检查未通过：");
    for (const problem of result.problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }

  console.error(`未知命令：${command}（可用：status / up / check）`);
  process.exitCode = 2;
}

try {
  await main();
} catch (error) {
  console.error(`迁移命令失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await closePostgresPool();
}
