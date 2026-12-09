#!/usr/bin/env node
/**
 * PostgreSQL 测试环境。
 *
 * 两条路径，优先级：外部实例 > 内置二进制。
 *
 * 1) 外部实例（CI / 有 Docker 的环境）：
 *      docker compose -f docker-compose.pg-test.yml up -d
 *      然后设置 TEST_PG_HOST / TEST_PG_PORT / TEST_PG_USER / TEST_PG_PASSWORD / TEST_PG_DATABASE
 *
 * 2) 内置二进制（本机没有 Docker 时）：
 *      用 PostgreSQL 官方二进制（通过 scripts/pg-fetch-binaries.mjs 从 npm 包
 *      `@embedded-postgres/windows-x64` 解包得到）在临时目录里初始化一个独立实例。
 *      注意：**是真实的 PostgreSQL 进程，不是 mock、不是内存模拟**。
 *      Windows 上因为仓库路径可能含中文，二进制会先被复制到纯 ASCII 的临时目录再执行
 *      （initdb 的 -L 参数对非 ASCII 路径处理有问题）。
 *
 * 无论哪条路径，测试库都与任何生产库无关，端口默认 55432 / 独立 data 目录。
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_PORT = Number(process.env.TEST_PG_PORT || 55432);
const PG_USER = process.env.TEST_PG_USER || "lihuo";
const PG_PASSWORD = process.env.TEST_PG_PASSWORD || "lihuo_test_pw";
const PG_DATABASE = process.env.TEST_PG_DATABASE || "lihuo_test";

function binRoot() {
  // 纯 ASCII 缓存目录：Windows 下 initdb 对非 ASCII 路径不安全
  return join(tmpdir(), "lihuo-pg-bin");
}

/**
 * 找到可用的 PG 二进制目录（必须是纯 ASCII 路径：Windows 版 initdb 用 ANSI 代码页解析路径，
 * 仓库路径含中文时会把 `share/...` 读成乱码）。
 *
 * 优先级：
 *  1. LIHUO_PG_BIN 显式指定
 *  2. %TEMP%/lihuo-pg-dist/package/native（由 scripts/pg-fetch-binaries.mjs 解包）
 *  3. node_modules 里的完整副本 → 建 junction 到 ASCII 临时路径
 */
export function ensureBinaries() {
  const explicit = process.env.LIHUO_PG_BIN;
  if (explicit && existsSync(join(explicit, "bin", "pg_ctl.exe"))) return explicit;

  const packed = join(tmpdir(), "lihuo-pg-dist", "package", "native");
  if (existsSync(join(packed, "bin", "pg_ctl.exe")) && existsSync(join(packed, "share", "pg_hba.conf.sample"))) {
    return packed;
  }

  const source = join(ROOT, "node_modules", "@embedded-postgres", "windows-x64", "native");
  if (existsSync(join(source, "share", "pg_hba.conf.sample"))) {
    const link = join(tmpdir(), "lihuo-pg-bin");
    if (!existsSync(join(link, "bin", "pg_ctl.exe"))) {
      rmSync(link, { recursive: true, force: true });
      symlinkSync(source, link, "junction");
    }
    return link;
  }

  throw new Error(
    "找不到可用的 PostgreSQL 二进制。二选一：\n" +
      "  A) 用外部实例：docker compose -f docker-compose.pg-test.yml up -d\n" +
      "     并设置 TEST_PG_EXTERNAL=true TEST_PG_HOST=127.0.0.1 TEST_PG_PORT=55432\n" +
      "         TEST_PG_USER=lihuo_test TEST_PG_PASSWORD=lihuo_test_pw TEST_PG_DATABASE=lihuo_test\n" +
      "  B) 下载内置二进制到 ASCII 目录：node scripts/pg-fetch-binaries.mjs",
  );
}

function runExe(exe, args, options = {}) {
  const result = spawnSync(exe, args, { encoding: "utf8", ...options });
  if (result.status !== 0) {
    throw new Error(`${exe} 失败（code=${result.status}）：${(result.stderr || result.stdout || "").slice(0, 800)}`);
  }
  return result;
}

export class PostgresTestEnv {
  constructor(options = {}) {
    this.port = options.port ?? DEFAULT_PORT;
    // 每次都用全新的 data 目录：避免删除上万个文件（Windows 上大目录递归删除很慢且可能被安全策略拦下）
    this.dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "lihuo-pg-data-"));
    this.logFile = join(tmpdir(), `lihuo-pg-${this.port}.log`);
    this.user = PG_USER;
    this.password = PG_PASSWORD;
    this.database = PG_DATABASE;
    this.external = false;
    this.started = false;
  }

  /** 外部实例模式：只负责拼连接信息 */
  static external() {
    const env = new PostgresTestEnv({ port: Number(process.env.TEST_PG_PORT || 5432) });
    env.user = process.env.TEST_PG_USER || "postgres";
    env.password = process.env.TEST_PG_PASSWORD || "postgres";
    env.database = process.env.TEST_PG_DATABASE || "lihuo_test";
    env.external = true;
    env.host = process.env.TEST_PG_HOST || "127.0.0.1";
    return env;
  }

  get env() {
    return {
      LIHUO_DB_DRIVER: "postgres",
      PGHOST: this.host ?? "127.0.0.1",
      PGPORT: String(this.port),
      PGDATABASE: this.database,
      PGUSER: this.user,
      PGPASSWORD: this.password,
      PGPOOL_MAX: process.env.PGPOOL_MAX || "10",
      PGSSL: "false",
      // 托管实例（本脚本 initdb 出来的临时集群）允许破坏性操作；
      // 外部实例必须由使用者显式确认（见 pg-test-guard.mjs）。
      TEST_PG_MANAGED_INSTANCE: this.external ? "0" : "1",
    };
  }

  async start() {
    if (process.env.TEST_PG_EXTERNAL === "true") {
      this.external = true;
      this.host = process.env.TEST_PG_HOST || "127.0.0.1";
      return this;
    }
    const root = ensureBinaries();
    const bin = join(root, "bin");
    if (!existsSync(this.dataDir)) mkdirSync(this.dataDir, { recursive: true });

    const pwdir = mkdtempSync(join(tmpdir(), "lihuo-pg-pw-"));
    const pwfile = join(pwdir, "password");
    try {
      writeFileSync(pwfile, this.password, { flag: "wx", mode: 0o600 });
      runExe(join(bin, "initdb.exe"), [
        "-D",
        this.dataDir,
        "-U",
        this.user,
        `--pwfile=${pwfile}`,
        "--auth-host=scram-sha-256",
        "--auth-local=trust",
        "--encoding=UTF8",
        "--locale=C",
      ]);
    } finally {
      rmSync(pwdir, { recursive: true, force: true });
    }

    const pgCtl = join(bin, "pg_ctl.exe");
    this.pgCtl = pgCtl;
    // 关键：stdio 必须 ignore。pg_ctl 会把自己启动的 postgres 挂在同一个 stdout/stderr 上，
    // 若用管道捕获，spawnSync 会一直等到 postgres 退出（=永远），表现为“卡住”。
    const startArgs = [
      "-D",
      this.dataDir,
      "-l",
      this.logFile,
      "-o",
      `-p ${this.port} -c listen_addresses=127.0.0.1 -c fsync=off -c full_page_writes=off`,
      "-w",
      "-t",
      "120",
      "start",
    ];

    // Windows 上上一个实例刚停时端口可能还没完全释放：重试几次，避免套件之间互相误伤
    let lastStatus = -1;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const started = spawnSync(pgCtl, startArgs, { stdio: "ignore" });
      lastStatus = started.status ?? -1;
      if (lastStatus === 0) break;
      const log = existsSync(this.logFile) ? readFileSync(this.logFile, "utf8") : "";
      if (!/could not bind|address already in use|another postmaster/i.test(log) || attempt === 5) {
        const tail = log.split("\n").slice(-8).join("\n");
        throw new Error(`pg_ctl start 失败（code=${lastStatus}）\n${tail}`);
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 500 * attempt));
    }
    if (lastStatus !== 0) throw new Error("pg_ctl start 失败：端口被占用且重试耗尽");
    this.started = true;
    this.host = "127.0.0.1";
    await this.createDatabaseIfMissing();
    return this;
  }

  async createDatabaseIfMissing() {
    const pg = await import("pg");
    const client = new pg.default.Client({
      host: this.host,
      port: this.port,
      user: this.user,
      password: this.password,
      database: "postgres",
    });
    await client.connect();
    try {
      const exists = await client.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [this.database]);
      if (exists.rowCount === 0) {
        await client.query(`CREATE DATABASE ${this.database} TEMPLATE template0 ENCODING 'UTF8'`);
      }
    } finally {
      await client.end();
    }
  }

  /** 清空业务表，用于测试间隔离（只删 public schema，不碰系统库） */
  async resetDatabase() {
    const pg = await import("pg");
    const client = new pg.default.Client({
      host: this.host,
      port: this.port,
      user: this.user,
      password: this.password,
      database: this.database,
    });
    await client.connect();
    try {
      // 破坏性操作前先确认真实目标：DROP SCHEMA 一旦指错库不可逆
      const { assertSafeTestDatabase } = await import("./pg-test-guard.mjs");
      await assertSafeTestDatabase(client, { destructive: true, context: "pg-test-env.resetDatabase" });
      await client.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    } finally {
      await client.end();
    }
  }

  async stop() {
    if (this.external || !this.started) return;
    runExe(this.pgCtl, ["-D", this.dataDir, "-m", "fast", "-w", "-t", "30", "stop"]);
    this.started = false;
    // 不主动递归删除 data 目录：临时目录交给系统清理，避免大目录删除被安全策略拦截
  }
}

/** 便捷入口：起库 → 执行 → 关库 */
export async function withPostgres(fn) {
  const env = new PostgresTestEnv();
  await env.start();
  try {
    return await fn(env);
  } finally {
    await env.stop();
  }
}

if (process.argv[1] && process.argv[1].endsWith("pg-test-env.mjs")) {
  const action = process.argv[2] || "start";
  const env = new PostgresTestEnv();
  if (action === "start") {
    await env.start();
    console.log(`PostgreSQL 已启动：${env.host}:${env.port}/${env.database}（data=${env.dataDir}）`);
    console.log("用 PG_TEST_KEEP=1 可保留实例；否则请执行 stop");
    if (process.env.PG_TEST_KEEP !== "1") {
      await env.stop();
      console.log("已停止");
    }
  } else if (action === "stop") {
    await env.stop();
    console.log("已停止");
  } else {
    console.error("用法：node scripts/pg-test-env.mjs [start|stop]");
    process.exit(2);
  }
}
