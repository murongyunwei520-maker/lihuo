#!/usr/bin/env node
/** 任务媒体关联扩展：只验证 schema 与查询语义，不启动 worker、不调上游。 */

const { useMemoryDb, rawDb, closeDb } = await import("../src/db.ts");
useMemoryDb();
const db = rawDb();
let pass = 0, fail = 0;
const check = (n, ok, extra = "") => { if (ok) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${extra ? ` — ${extra}` : ""}`); } };

db.prepare(`INSERT INTO users (username,password_hash,role,status,quota_cents,points,created_at,updated_at) VALUES ('t','x','user','active',0,0,1,1)`).run();
const insert = db.prepare(`INSERT INTO tasks (id,user_id,type,model,status,request,created_at) VALUES (?,?,?,?,?,?,?)`);
insert.run('t_img', 1, 'image', 'm', 'succeeded', '{}', 10);
insert.run('t_vid', 1, 'video', 'm', 'succeeded', '{}', 20);
insert.run('t_aud', 1, 'audio', 'm', 'failed', '{}', 30);

const cols = db.prepare(`PRAGMA table_info(tasks)`).all().map((c) => c.name);
check('tasks 新增 asset_id 列', cols.includes('asset_id'));
check('tasks 新增 membership_grant_id 列', cols.includes('membership_grant_id'));
const legacy = db.prepare(`SELECT asset_id, membership_grant_id FROM tasks WHERE id='t_img'`).get();
check('旧任务关联字段为 NULL（不改变原语义）', legacy.asset_id === null && legacy.membership_grant_id === null);

db.prepare(`UPDATE tasks SET asset_id='asset_1', membership_grant_id='grant_1' WHERE id='t_img'`).run();
const linked = db.prepare(`SELECT asset_id, membership_grant_id FROM tasks WHERE id='t_img'`).get();
check('可按资产回填关联', linked.asset_id === 'asset_1' && linked.membership_grant_id === 'grant_1');

const byType = db.prepare(`SELECT id FROM tasks WHERE user_id=? AND type=? ORDER BY created_at DESC`).all(1, 'video');
check('按类型过滤只返回该类型', byType.length === 1 && byType[0].id === 't_vid');
const byTypeStatus = db.prepare(`SELECT id FROM tasks WHERE user_id=? AND status=? AND type=?`).all(1, 'failed', 'audio');
check('类型+状态组合过滤生效', byTypeStatus.length === 1 && byTypeStatus[0].id === 't_aud');

const leaseCols = db.prepare(`PRAGMA table_info(tasks)`).all().map((c) => c.name).filter((n) => n.startsWith('lease_'));
check('租约字段未被改动', leaseCols.join(',') === 'lease_until,lease_owner,lease_token,lease_heartbeat_at');

console.log(`\n${pass} passed, ${fail} failed`);
closeDb();
if (fail) process.exit(1);
