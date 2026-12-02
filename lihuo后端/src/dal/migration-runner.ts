/**
 * PostgreSQL 迁移系统。
 *
 * 设计要点：
 * - 版本不可变：已执行迁移的 checksum 与文件不一致时直接报错，不静默重跑；
 * - 互斥：整个执行过程持有 PostgreSQL advisory lock（session 级），
 *   两个进程同时迁移时第二个会等待，超时后明确失败，而不是并发改结构；
 * - 原子：每个迁移在自己的事务里执行（PostgreSQL 的 DDL 是事务性的），
 *   失败即整体回滚，不会留下半张表；
 * - 留痕：`schema_migrations` 记录已应用版本，`schema_migration_log` 记录每次尝试
 *   （含失败），便于排查；
 * - 不删数据：runner 只执行 SQL 文件，不含任何 DROP/DELETE 逻辑；
 * - 不自动跑：启动时是否迁移由 `LIHUO_DB_AUTO_MIGRATE` 显式控制，默认关闭。
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import pg from "pg";
import type { PoolClient } from "pg";

import { closePostgresPool, pgPoolForMigrations } from "./postgres.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_DIR = join(HERE, "schema", "postgres");
const MIGRATIONS_DIR = join(HERE, "migrations", "postgres");
/** baseline 是全新数据库的起点，缺失时不能静默当成「没有迁移」 */
const BASELINE_FILE = "0001_baseline.sql";

/** advisory lock 的固定 key（库内唯一即可；advisory lock 是 database 级别隔离） */
const LOCK_KEY = "862341001";
const DEFAULT_LOCK_WAIT_MS = 30_000;

export interface MigrationFile {
  version: string;
  name: string;
  path: string;
  sql: string;
  checksum: string;
}

export interface AppliedMigration {
  version: string;
  name: string;
  checksum: string;
  applied_at: number;
  duration_ms: number;
}

export interface MigrationStatus {
  currentVersion: string | null;
  applied: AppliedMigration[];
  pending: MigrationFile[];
  /** 已应用但文件被改动过的版本 */
  drifted: Array<{ version: string; appliedChecksum: string; fileChecksum: string }>;
  /** 已应用但迁移文件已不存在的版本（历史文件被删） */
  missingFiles: string[];
}

/** 便于测试定位真实目录（只读） */
export const MIGRATION_PATHS = { schemaDir: SCHEMA_DIR, migrationsDir: MIGRATIONS_DIR, baselineFile: BASELINE_FILE };

export class MigrationError extends Error {
  readonly code = "migration_error";
  /** 原始异常（诊断用，不参与面向用户的输出） */
  readonly detail: unknown;

  constructor(message: string, detail?: unknown) {
    super(message);
    this.name = "MigrationError";
    this.detail = detail;
  }
}

function checksumOf(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32);
}

/**
 * 读取迁移目录。
 *
 * 这里刻意不 `catch { return [] }`：目录不存在或不可读都是**部署错误**，
 * 静默当成「没有迁移」会让 runner 报告 "已是最新"，掩盖 baseline 丢失这类事故。
 */
function readSqlDir(dir: string, label: string): MigrationFile[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const detail = error instanceof Error ? error.message : String(error);
    if (code === "ENOENT") {
      throw new MigrationError(`${label}目录不存在：${dir}。请检查发布包是否完整。`, error);
    }
    throw new MigrationError(`${label}目录无法读取：${dir}（${code ?? "unknown"}：${detail}）`, error);
  }
  const files: MigrationFile[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".sql")) continue;
    const match = entry.match(/^(\d{4})[_-](.+)\.sql$/);
    if (!match) {
      throw new MigrationError(`迁移文件名必须形如 0002_add_column.sql：${entry}`);
    }
    const path = join(dir, entry);
    const sql = readFileSync(path, "utf8");
    files.push({ version: match[1], name: match[2], path, sql, checksum: checksumOf(sql) });
  }
  return files;
}

export interface MigrationDirs {
  /** 覆盖 baseline 目录（测试用；生产不传） */
  schemaDir?: string;
  /** 覆盖增量迁移目录（测试用；生产不传） */
  migrationsDir?: string;
}

/** baseline 必须存在：没有它就无法初始化全新数据库，也不能判定结构是否完整 */
function assertBaselinePresent(schemaDir: string): void {
  const path = join(schemaDir, BASELINE_FILE);
  if (!existsSync(path)) {
    throw new MigrationError(
      `PostgreSQL baseline 缺失：${path}。` +
        `全新数据库无法初始化，结构性变更也无从校验；请从仓库恢复 ${BASELINE_FILE} 后重试。`,
    );
  }
}

/**
 * 按版本号升序返回全部迁移（baseline 在 schema/，增量在 migrations/）。
 *
 * `dirs` 只给测试用：让它能在临时目录上验证「baseline 缺失」「目录不可读」，
 * 而不必真的去动仓库里的文件。
 */
export function listMigrations(dirs: MigrationDirs = {}): MigrationFile[] {
  const schemaDir = dirs.schemaDir ?? SCHEMA_DIR;
  const migrationsDir = dirs.migrationsDir ?? MIGRATIONS_DIR;
  assertBaselinePresent(schemaDir);
  const all = [
    ...readSqlDir(schemaDir, "PostgreSQL baseline "),
    ...readSqlDir(migrationsDir, "PostgreSQL 增量迁移"),
  ].sort((a, b) => a.version.localeCompare(b.version));
  const seen = new Map<string, string>();
  for (const file of all) {
    const existing = seen.get(file.version);
    if (existing) {
      throw new MigrationError(`迁移版本重复：${file.version}（${existing} 与 ${file.path}）`);
    }
    seen.set(file.version, file.path);
  }
  return all;
}

async function ensureTables(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      checksum    TEXT NOT NULL,
      applied_at  BIGINT NOT NULL,
      duration_ms BIGINT NOT NULL
    );
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migration_log (
      id          BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      version     TEXT NOT NULL,
      name        TEXT NOT NULL,
      started_at  BIGINT NOT NULL,
      duration_ms BIGINT NOT NULL,
      success     SMALLINT NOT NULL CHECK (success IN (0, 1)),
      error       TEXT
    );
  `);
}

/** 在同一个会话上拿 advisory lock；拿不到就等，超时明确失败 */
async function acquireLock(client: PoolClient, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const res = await client.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock($1::bigint) AS locked`, [LOCK_KEY]);
    if (res.rows[0]?.locked) return;
    if (Date.now() >= deadline) {
      throw new MigrationError(`等待迁移锁超时（${waitMs}ms）：另一个进程正在执行迁移`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function releaseLock(client: PoolClient): Promise<void> {
  try {
    await client.query(`SELECT pg_advisory_unlock($1::bigint)`, [LOCK_KEY]);
  } catch {
    // 连接已断开时锁会随会话结束自动释放
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

async function readApplied(client: PoolClient): Promise<AppliedMigration[]> {
  const res = await client.query<AppliedMigration>(
    `SELECT version, name, checksum, applied_at, duration_ms FROM schema_migrations ORDER BY version`,
  );
  return res.rows;
}

/** 只读查询当前状态（会顺带确保记录表存在） */
export async function migrationStatus(): Promise<MigrationStatus> {
  const client = await pgPoolForMigrations().connect();
  try {
    await acquireLock(client, DEFAULT_LOCK_WAIT_MS);
    await ensureTables(client);
    const applied = await readApplied(client);
    const migrations = listMigrations();
    const appliedMap = new Map(applied.map((row) => [row.version, row]));

    const fileVersions = new Set(migrations.map((file) => file.version));
    const pending = migrations.filter((file) => !appliedMap.has(file.version));
    const missingFiles = applied.map((row) => row.version).filter((version) => !fileVersions.has(version));
    const drifted: MigrationStatus["drifted"] = [];
    for (const file of migrations) {
      const row = appliedMap.get(file.version);
      if (row && row.checksum !== file.checksum) {
        drifted.push({ version: file.version, appliedChecksum: row.checksum, fileChecksum: file.checksum });
      }
    }
    return {
      currentVersion: applied.length ? applied[applied.length - 1]!.version : null,
      applied,
      pending,
      drifted,
      missingFiles,
    };
  } finally {
    await releaseLock(client);
    client.release();
  }
}

/**
 * 执行所有待执行迁移。
 * 已应用版本的 checksum 不一致时报错并停止（不静默覆盖）。
 */
export async function migrateUp(options: { lockWaitMs?: number; log?: (msg: string) => void } = {}): Promise<{
  applied: string[];
  skipped: string[];
}> {
  const log = options.log ?? (() => undefined);
  const client = await pgPoolForMigrations().connect();
  const appliedNow: string[] = [];
  const skipped: string[] = [];
  try {
    await acquireLock(client, options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS);
    await ensureTables(client);

    const applied = await readApplied(client);
    const appliedMap = new Map(applied.map((row) => [row.version, row]));
    const migrations = listMigrations();

    // 已应用版本必须有对应文件：否则无从判断当前库结构对应哪份 DDL，继续迁移等于盲改
    const fileVersions = new Set(migrations.map((file) => file.version));
    const missing = applied.filter((row) => !fileVersions.has(row.version));
    if (missing.length) {
      throw new MigrationError(
        `以下已应用迁移的源文件已丢失：${missing.map((row) => `${row.version}_${row.name}`).join(", ")}。` +
          `请从版本库恢复对应 .sql 文件；runner 不会在缺少历史定义的情况下继续迁移。`,
      );
    }

    for (const file of migrations) {
      const record = appliedMap.get(file.version);
      if (record) {
        if (record.checksum !== file.checksum) {
          throw new MigrationError(
            `迁移 ${file.version}_${file.name} 已执行过，但文件内容已改变` +
              `（库内 ${record.checksum} / 文件 ${file.checksum}）。请新增一个迁移，不要修改历史迁移。`,
          );
        }
        skipped.push(file.version);
        continue;
      }

      const startedAt = nowSeconds();
      const started = Date.now();
      log(`应用迁移 ${file.version}_${file.name} ...`);
      try {
        await client.query("BEGIN");
        await client.query(file.sql);
        const duration = Date.now() - started;
        await client.query(
          `INSERT INTO schema_migrations (version, name, checksum, applied_at, duration_ms) VALUES ($1, $2, $3, $4, $5)`,
          [file.version, file.name, file.checksum, startedAt, duration],
        );
        await client.query(
          `INSERT INTO schema_migration_log (version, name, started_at, duration_ms, success, error) VALUES ($1, $2, $3, $4, 1, NULL)`,
          [file.version, file.name, startedAt, duration],
        );
        await client.query("COMMIT");
        appliedNow.push(file.version);
        log(`  ✓ ${file.version} 完成（${duration}ms）`);
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          /* 保留原始异常 */
        }
        const duration = Date.now() - started;
        const message = error instanceof Error ? error.message : String(error);
        await client.query(
          `INSERT INTO schema_migration_log (version, name, started_at, duration_ms, success, error) VALUES ($1, $2, $3, $4, 0, $5)`,
          [file.version, file.name, startedAt, duration, message.slice(0, 1000)],
        );
        throw new MigrationError(`迁移 ${file.version}_${file.name} 执行失败：${message}`, error);
      }
    }

    return { applied: appliedNow, skipped };
  } finally {
    await releaseLock(client);
    client.release();
  }
}

const EMPTY_STATUS: MigrationStatus = {
  currentVersion: null,
  applied: [],
  pending: [],
  drifted: [],
  missingFiles: [],
};

/**
 * 完整性检查：版本重复 / baseline 缺失 / 目录不可读 / checksum 漂移 /
 * 已应用文件丢失 / 待执行迁移 / 未解决的失败记录。
 *
 * 关于失败记录：`schema_migration_log` 是**尝试**日志，一次失败后修好重跑成功
 * 是正常流程。历史上「只要出现过 success=0 就永久判定失败」会让 db:check
 * 永远无法恢复通过。这里改为只看每个版本的最后一次尝试，并且已被成功应用
 * 的版本不再计入。
 */
export async function checkMigrations(): Promise<{ ok: boolean; problems: string[]; status: MigrationStatus }> {
  const problems: string[] = [];

  let status: MigrationStatus;
  try {
    // migrationStatus 内部会 listMigrations：版本重复、baseline 缺失、目录不可读都会在这里暴露
    status = await migrationStatus();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, problems: [message], status: EMPTY_STATUS };
  }

  for (const item of status.drifted) {
    problems.push(`迁移 ${item.version} 的 checksum 与库内不一致（库内 ${item.appliedChecksum} / 文件 ${item.fileChecksum}）`);
  }
  for (const version of status.missingFiles) {
    problems.push(`已应用迁移 ${version} 的源文件已丢失`);
  }
  if (status.pending.length) {
    problems.push(`仍有 ${status.pending.length} 个待执行迁移：${status.pending.map((p) => p.version).join(", ")}`);
  }

  const client = await pgPoolForMigrations().connect();
  try {
    await ensureTables(client);
    const failed = await client.query<{ version: string; success: number; error: string | null }>(
      `SELECT DISTINCT ON (version) version, success, error
         FROM schema_migration_log
        ORDER BY version, id DESC`,
    );
    const appliedVersions = new Set(status.applied.map((row) => row.version));
    for (const row of failed.rows) {
      if (Number(row.success) === 1) continue;
      if (appliedVersions.has(row.version)) continue; // 后来重跑成功了，属于已解决的失败
      problems.push(`迁移 ${row.version} 最近一次尝试失败且尚未成功：${row.error ?? ""}`);
    }
  } finally {
    client.release();
  }

  return { ok: problems.length === 0, problems, status };
}

/** 命令行入口用：跑完关闭连接池 */
export async function migrateAndClose(): Promise<void> {
  await migrateUp({ log: (msg) => console.log(msg) });
  await closePostgresPool();
}

/** 供脚本使用：底层 pool（仅基础设施，业务代码不得使用） */
export function migrationPool(): pg.Pool {
  return pgPoolForMigrations();
}
