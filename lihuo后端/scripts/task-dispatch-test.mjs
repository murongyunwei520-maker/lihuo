#!/usr/bin/env node
/** 任务类型分派 + 成功回填产物：不启 worker、不调上游。 */

const { useMemoryDb, rawDb, closeDb } = await import("../src/db.ts");
useMemoryDb();
const db = rawDb();
const { POLL_ROUTES, assetIdOfResult, markTaskSucceeded } = await import("../src/modules/tasks.ts");

let pass = 0, fail = 0;
const check = (n, ok, extra = "") => { if (ok) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${extra ? ` — ${extra}` : ""}`); } };

check("video 有轮询端点", POLL_ROUTES.video?.("abc") === "/v1/videos/abc");
check("路径对 id 编码", POLL_ROUTES.video?.("a/b") === "/v1/videos/a%2Fb");
check("image 未注册（不会被当成视频查）", POLL_ROUTES.image === undefined);
check("audio 未注册", POLL_ROUTES.audio === undefined);

check("解析 assetId", assetIdOfResult(JSON.stringify({ assetId: "asset_9" })) === "asset_9");
check("兼容 asset_id 命名", assetIdOfResult(JSON.stringify({ asset_id: "asset_8" })) === "asset_8");
check("无产物返回 null", assetIdOfResult(JSON.stringify({ url: "x" })) === null);
check("坏 JSON 不抛错", assetIdOfResult("{oops") === null);
check("超长 id 丢弃", assetIdOfResult(JSON.stringify({ assetId: "a".repeat(80) })) === null);

db.prepare(`INSERT INTO users (username,password_hash,role,status,quota_cents,points,created_at,updated_at) VALUES ('u','x','user','active',0,0,1,1)`).run();
const insert = db.prepare(`INSERT INTO tasks (id,user_id,type,model,status,request,created_at,lease_owner,lease_token) VALUES (?,?,?,?,?,?,?,?,?)`);
insert.run('t1', 1, 'video', 'm', 'running', '{}', 1, 'w1', 1);
insert.run('t2', 1, 'video', 'm', 'running', '{}', 2, 'w1', 1);

const ok1 = await markTaskSucceeded({ id: 't1', lease_owner: 'w1', lease_token: 1 }, JSON.stringify({ assetId: 'asset_1' }));
check("成功落库返回 true", ok1 === true);
check("结果里的 assetId 回填到列", db.prepare(`SELECT asset_id, status FROM tasks WHERE id='t1'`).get().asset_id === 'asset_1');

db.prepare(`UPDATE tasks SET asset_id='asset_pre' WHERE id='t2'`).run();
await markTaskSucceeded({ id: 't2', lease_owner: 'w1', lease_token: 1 }, JSON.stringify({ assetId: 'asset_new' }));
check("已有 asset_id 不被覆盖", db.prepare(`SELECT asset_id FROM tasks WHERE id='t2'`).get().asset_id === 'asset_pre');

const wrongOwner = await markTaskSucceeded({ id: 't1', lease_owner: 'w9', lease_token: 9 }, JSON.stringify({ assetId: 'asset_x' }));
check("fencing 不匹配时不落库", wrongOwner === false && db.prepare(`SELECT asset_id FROM tasks WHERE id='t1'`).get().asset_id === 'asset_1');

console.log(`\n${pass} passed, ${fail} failed`);
closeDb();
if (fail) process.exit(1);
