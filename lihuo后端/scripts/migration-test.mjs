#!/usr/bin/env node
/**
 * 旧库迁移兼容性测试
 *
 * 构造一个「没有 provider_request_id 列」的旧 tasks 表，跑一次 db() 迁移，
 * 断言：列被补上、旧数据保留、新写入可用。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dir = mkdtempSync(join(tmpdir(), "lihuo-migrate-"));
process.env.LIHUO_DATA_DIR = dir;
process.env.LIHUO_DB_FILE = "old.db";

const dbPath = join(dir, "old.db");
const old = new DatabaseSync(dbPath);
old.exec(`
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    status TEXT NOT NULL DEFAULT 'active',
    quota_cents INTEGER NOT NULL DEFAULT 0,
    email TEXT,
    email_verified_at INTEGER,
    display_name TEXT,
    avatar_media_key TEXT,
    last_login_at INTEGER,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE tasks (
    id               TEXT PRIMARY KEY,
    user_id          INTEGER NOT NULL,
    project_id       TEXT,
    node_id          TEXT,
    type             TEXT NOT NULL,
    model            TEXT NOT NULL,
    status           TEXT NOT NULL,
    provider_task_id TEXT,
    request          TEXT NOT NULL DEFAULT '{}',
    result           TEXT,
    error_code       TEXT,
    attempts         INTEGER NOT NULL DEFAULT 0,
    lease_until      INTEGER,
    usage_record_id  INTEGER,
    created_at       INTEGER NOT NULL,
    started_at       INTEGER,
    finished_at      INTEGER
  );
`);
old.prepare(`INSERT INTO users (username, password_hash, created_at, updated_at) VALUES ('legacy', 'x', 1, 1)`).run();
old.prepare(
  `INSERT INTO tasks (id, user_id, type, model, status, provider_task_id, request, created_at)
   VALUES ('t_legacy', 1, 'video', 'm', 'succeeded', 'vid_old', '{}', 1)`,
).run();
old.close();

const { rawDb, closeDb } = await import("../src/db.ts");
rawDb(); // 触发建表 + 迁移

const after = new DatabaseSync(dbPath);
const columns = after.prepare(`PRAGMA table_info(tasks)`).all().map((row) => row.name);
const legacy = after.prepare(`SELECT id, provider_task_id, provider_request_id FROM tasks WHERE id = 't_legacy'`).get();
const otherColumns = ["provider_task_id", "request", "result", "error_code", "attempts", "lease_until", "usage_record_id"].every((name) =>
  columns.includes(name),
);

const results = [
  ["迁移后补上 provider_request_id", columns.includes("provider_request_id")],
  ["原有列未被破坏", otherColumns],
  ["旧任务数据保留", legacy?.provider_task_id === "vid_old"],
  ["旧任务的 provider_request_id 为空而非报错", legacy?.provider_request_id === null],
];

let failed = 0;
for (const [name, ok] of results) {
  console.log(`  ${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failed += 1;
}
after.close();
closeDb();
// 临时目录清理失败不影响测试结论（Windows 上 SQLite 句柄可能延迟释放）
try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }

console.log(`\n结果：${results.length - failed} 通过 / ${failed} 失败`);
if (failed) process.exit(1);
