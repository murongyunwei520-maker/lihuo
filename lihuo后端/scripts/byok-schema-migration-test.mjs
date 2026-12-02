#!/usr/bin/env node
/**
 * P1-4 旧库迁移：user_key_models 缺少 model_source 时补列，存量映射保持可用。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dir = mkdtempSync(join(tmpdir(), "lihuo-byok-migrate-"));
process.env.LIHUO_DATA_DIR = dir;
process.env.LIHUO_DB_FILE = "old-byok.db";
process.env.LIHUO_BYOK_KEY_SECRET = process.env.LIHUO_BYOK_KEY_SECRET || "byok-migrate-test-secret-0123456789abcdef";

const dbPath = join(dir, "old-byok.db");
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
  CREATE TABLE user_api_keys (
    id               TEXT PRIMARY KEY,
    user_id          INTEGER NOT NULL,
    name             TEXT NOT NULL,
    provider_type    TEXT NOT NULL,
    base_url         TEXT NOT NULL DEFAULT '',
    api_key_cipher   TEXT,
    api_key_hint     TEXT NOT NULL DEFAULT '',
    api_key_version  INTEGER NOT NULL DEFAULT 1,
    is_default       INTEGER NOT NULL DEFAULT 0,
    last_test_at     INTEGER,
    last_test_ok     INTEGER,
    last_error       TEXT,
    last_used_at     INTEGER,
    last_call_status TEXT,
    call_count       INTEGER NOT NULL DEFAULT 0,
    fail_count       INTEGER NOT NULL DEFAULT 0,
    models_migrated_at INTEGER,
    deleted_at       INTEGER,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL
  );
  CREATE TABLE user_key_models (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    key_id         TEXT NOT NULL,
    model_id       TEXT NOT NULL,
    provider_model TEXT NOT NULL,
    enabled        INTEGER NOT NULL DEFAULT 1,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    UNIQUE (key_id, model_id)
  );
`);
old.prepare(`INSERT INTO users (username, password_hash, created_at, updated_at) VALUES ('legacy-byok', 'x', 1, 1)`).run();
old.prepare(
  `INSERT INTO user_api_keys (id, user_id, name, provider_type, base_url, created_at, updated_at)
   VALUES ('uk_legacy', 1, '旧渠道', 'mock', 'mock://upstream', 1, 1)`,
).run();
old.prepare(
  `INSERT INTO user_key_models (key_id, model_id, provider_model, enabled, created_at, updated_at)
   VALUES ('uk_legacy', 'demo-text', 'legacy-upstream', 1, 1, 1)`,
).run();
old.close();

const { rawDb, closeDb } = await import("../src/db.ts");
// 测试脚本专用同步句柄（业务代码不允许这样用）
const getAll = (sql, ...params) => rawDb().prepare(sql).all(...params);
rawDb();

const after = new DatabaseSync(dbPath);
const columns = after.prepare(`PRAGMA table_info(user_key_models)`).all().map((row) => row.name);
const row = after.prepare(`SELECT model_id, provider_model, model_source FROM user_key_models WHERE key_id = 'uk_legacy'`).get();
const userModels = after.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_models'`).get();

const results = [
  ["补上 model_source 列", columns.includes("model_source")],
  ["存量映射保留", row?.model_id === "demo-text" && row?.provider_model === "legacy-upstream"],
  ["存量映射默认归为 catalog", row?.model_source === "catalog"],
  ["创建 user_models 表", Boolean(userModels)],
  ["旧 Key 表保留", Boolean(after.prepare(`SELECT id FROM user_api_keys WHERE id = 'uk_legacy'`).get())],
];

let failed = 0;
for (const [name, ok] of results) {
  console.log(`  ${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failed += 1;
}

after.close();
closeDb();
try {
  rmSync(dir, { recursive: true, force: true });
} catch {
  // Windows 句柄延迟释放不影响结论
}

console.log(`\n结果：${results.length - failed} 通过 / ${failed} 失败`);
if (failed) process.exit(1);
