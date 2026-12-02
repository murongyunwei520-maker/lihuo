#!/usr/bin/env node
/** 审计日志筛选：真实执行与路由相同的 SQL（buildAuditWhere），验证过滤、total 一致与通配符转义。 */
const { useMemoryDb, rawDb, closeDb } = await import("../src/db.ts");
useMemoryDb();
const db = rawDb();
const { buildAuditWhere } = await import("../src/modules/admin.ts");
let pass = 0, fail = 0;
const check = (n, ok, extra = "") => { if (ok) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${extra ? ` — ${extra}` : ""}`); } };

db.prepare(`INSERT INTO users (username,password_hash,role,status,quota_cents,points,created_at,updated_at) VALUES ('a','x','admin','active',0,0,1,1)`).run();
const ins = db.prepare(`INSERT INTO audit_logs (user_id,username,action,target,detail,ip,created_at) VALUES (?,?,?,?,?,?,?)`);
ins.run(1, 'alice', 'model.create', 'model:gpt-4', '{"name":"gpt4"}', '1.1.1.1', 1);
ins.run(1, 'bob', 'user.update', 'user:2', '{"role":"admin"}', '1.1.1.2', 2);
ins.run(1, 'carol', 'model.create', 'model:sd', '{"note":"50% off"}', '1.1.1.3', 3);

function query(q) {
  const { whereSql, params } = buildAuditWhere(q);
  const items = db.prepare(`SELECT username FROM audit_logs ${whereSql} ORDER BY id DESC`).all(...params);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM audit_logs ${whereSql}`).get(...params).n;
  return { names: items.map((r) => r.username), total };
}

check("无筛选返回全部", query({}).names.length === 3);
check("action 精确匹配", JSON.stringify(query({ action: 'user.update' }).names) === '["bob"]');
check("keyword 命中操作者", JSON.stringify(query({ keyword: 'ali' }).names) === '["alice"]');
check("keyword 命中目标", JSON.stringify(query({ keyword: 'sd' }).names) === '["carol"]');
check("keyword 命中详情", JSON.stringify(query({ keyword: 'role' }).names) === '["bob"]');
check("action+keyword 组合", query({ action: 'model.create', keyword: 'sd' }).names.length === 1);
check("total 与列表一致（不是全表数）", query({ action: 'model.create' }).total === 2);
check("% 被转义为字面量（不当作通配符）", query({ keyword: '50%' }).names.length === 1 && query({ keyword: '%' }).names.length === 1);
check("无命中返回空", query({ keyword: 'zzz' }).names.length === 0);
console.log(`\n${pass} passed, ${fail} failed`);
closeDb();
if (fail) process.exit(1);
