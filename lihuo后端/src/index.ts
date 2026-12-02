import { assertConfig, assertCriticalConfig, env, prepareDirs } from "./env.ts";
import { closeDb, rawDb } from "./db.ts";
import { closeDatabase, dbDriver, pingDatabase } from "./dal/index.ts";
import { migrateUp, migrationStatus } from "./dal/migration-runner.ts";
import { initStorage } from "./core/storage.ts";
import { seed } from "./seed.ts";
import { buildApp } from "./app.ts";
import { startTaskWorker, stopTaskWorker } from "./modules/tasks.ts";
import { startChannelHealthWorker, stopChannelHealthWorker } from "./modules/channel-health.ts";
import { startQuotaMirrorWorker, stopQuotaMirrorWorker, warmupQuotaStore } from "./core/byok/quota/service.ts";
import { startBillingReconcileWorker, stopBillingReconcileWorker } from "./modules/billing-reconcile.ts";
import { startTaskCompensationWorker, stopTaskCompensationWorker } from "./modules/task-compensation.ts";
import { reclaimExpired } from "./modules/membership.ts";

/**
 * 数据库初始化。
 *
 * - SQLite：沿用启动期同步建表（唯一合法使用 rawDb 的启动路径）；
 * - PostgreSQL：先 ping（连不上直接失败，不回退 SQLite），
 *   迁移只有在 LIHUO_DB_AUTO_MIGRATE=true 时才自动执行；
 *   默认只检查版本，发现待执行迁移就拒绝启动并提示手工执行 `npm run db:migrate`。
 */
async function initDatabase(log: { info: (obj: unknown, msg?: string) => void; warn: (obj: unknown, msg?: string) => void }): Promise<void> {
  if (dbDriver() === "sqlite") {
    rawDb();
    return;
  }

  const info = await pingDatabase();
  log.info({ driver: info.driver, target: info.detail }, "PostgreSQL 已连接");

  // 完整性门禁：无论是否自动迁移，漂移/文件丢失都必须阻止启动。
  // 这两种状态下应用代码与库结构已经对不上，继续跑只会写坏数据。
  const status = await migrationStatus();
  if (status.drifted.length > 0) {
    throw new Error(
      `数据库迁移 checksum 漂移（${status.drifted.map((item) => item.version).join(", ")}）：` +
        `已执行的迁移文件被改动过。请新增迁移而不是修改历史文件；启动已中止。`,
    );
  }
  if (status.missingFiles.length > 0) {
    throw new Error(
      `数据库已应用迁移的源文件缺失（${status.missingFiles.join(", ")}）：` +
        `无法判断当前结构的完整定义。请从版本库恢复对应 .sql；启动已中止。`,
    );
  }

  if (env.db.autoMigrate) {
    const result = await migrateUp({ log: (msg) => log.info({ migration: msg }, "migration") });
    log.info({ applied: result.applied, skipped: result.skipped.length }, "数据库迁移已完成");
    return;
  }

  if (status.pending.length > 0) {
    throw new Error(
      `数据库有 ${status.pending.length} 个未执行迁移（${status.pending.map((item) => item.version).join(", ")}）。` +
        `请先执行 npm run db:migrate，或显式设置 LIHUO_DB_AUTO_MIGRATE=true。启动已中止，不会自动改结构。`,
    );
  }
  log.info({ currentVersion: status.currentVersion }, "数据库结构已是最新");
}

async function main(): Promise<void> {
  prepareDirs();

  // 致命配置（数据库驱动 / PGSSL / PG 必填项）没有任何环境可以放行：
  // 开发环境降级同样危险，所以这里不区分 NODE_ENV。
  const critical = assertCriticalConfig();
  if (critical.length) {
    console.error("[config] 数据库配置错误，拒绝启动：\n  - " + critical.join("\n  - "));
    process.exit(1);
  }

  const problems = assertConfig();
  if (problems.length) {
    // 生产环境：配置不合规直接拒绝启动，避免带着漏洞上线
    if (env.nodeEnv === "production") {
      console.error("[config] 生产配置不合规，拒绝启动：\n  - " + problems.join("\n  - "));
      process.exit(1);
    }
    console.warn("[config] 配置提醒：\n  - " + problems.join("\n  - "));
  }

  const app = await buildApp();
  await initDatabase(app.log);
  await seed(app.log);
  await initStorage();

  await warmupQuotaStore(app.log);
  startTaskWorker(app.log);
  startChannelHealthWorker(app.log);
  startQuotaMirrorWorker(app.log);
  // 全局唯一（数据库租约）的孤儿预扣回收
  startBillingReconcileWorker(app.log);
  // 全局唯一的上游补偿核对：只产出结论，不动账
  startTaskCompensationWorker(app.log);
  // 会员到期回收：每小时跑一次，unref 保证 CLI/测试不会被定时器挂住。
  const membershipTimer = setInterval(() => {
    void reclaimExpired().catch((err) => app.log.error({ err }, "会员到期回收失败"));
  }, 60 * 60 * 1000);
  membershipTimer.unref();
  await app.listen({ port: env.port, host: env.host });
  app.log.info(
    {
      port: env.port,
      gateway: env.gateway.mock ? "mock" : "live",
      storage: env.storage.driver,
      dbDriver: dbDriver(),
      db: dbDriver() === "sqlite" ? env.dbPath : `${env.db.postgres.host}:${env.db.postgres.port}/${env.db.postgres.database}`,
    },
    "lihuo-backend 已启动",
  );

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "正在关闭");
    stopTaskWorker();
    stopChannelHealthWorker();
    stopQuotaMirrorWorker();
    stopBillingReconcileWorker();
    stopTaskCompensationWorker();
    await app.close();
    await closeDatabase();
    closeDb();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[boot] 启动失败：", err);
  process.exit(1);
});
