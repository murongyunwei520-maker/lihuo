import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.LIHUO_DATA_DIR = mkdtempSync(join(tmpdir(), 'lihuo-media-security-'));
process.env.MEDIA_USER_QUOTA_BYTES = '10';
process.env.LIHUO_MOCK_GATEWAY = 'true';
const { useMemoryDb, rawDb, closeDb } = await import('../src/db.ts');
const { createSession } = await import('../src/core/session.ts');
const { buildApp } = await import('../src/app.ts');
useMemoryDb();
rawDb().prepare("INSERT INTO users (username, password_hash, created_at, updated_at) VALUES ('buyer', 'x', 1, 1)").run();
const token = await createSession(1, null, null);
const app = await buildApp();
const headers = { cookie: `lihuo_session=${token}; lihuo_csrf=test`, 'x-csrf-token': 'test' };
try {
  const sign = () => app.inject({ method: 'POST', url: '/api/media/sign', headers, payload: { mime: 'image/png', bytes: 6 } });
  const replies = await Promise.all([sign(), sign()]);
  assert.deepEqual(replies.map((r) => r.statusCode).sort(), [200, 413]);
  const upload = replies.find((r) => r.statusCode === 200).json().data;
  const url = new URL(upload.uploadUrl);
  const put = (payload) => app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': 'image/png' }, payload: Buffer.from(payload) });
  assert.equal((await put('first!')).statusCode, 200);
  assert.equal((await put('second')).statusCode, 409);
  console.log('并发配额与本地上传地址重复使用回归通过（SQLite）');
} finally {
  await app.close();
  closeDb();
}
