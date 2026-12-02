import assert from 'node:assert/strict';

process.env.LIHUO_MOCK_GATEWAY = 'true';
const { useMemoryDb, rawDb, closeDb } = await import('../src/db.ts');
const { createSession } = await import('../src/core/session.ts');
const { buildApp } = await import('../src/app.ts');
useMemoryDb();
const db = rawDb();
db.prepare("INSERT INTO users (username, password_hash, created_at, updated_at) VALUES ('buyer', 'x', 1, 1)").run();
db.prepare("INSERT INTO point_packages (id, name, price_cents, points, credit_cents, created_at, updated_at) VALUES ('package', 'test', 100, 3, 500, 1, 1)").run();
db.prepare("INSERT INTO generation_prices (model, cents_per_call, enabled, updated_at) VALUES ('test', 12, 1, 1)").run();
const token = await createSession(1, null, null);
const app = await buildApp();
const headers = { cookie: `lihuo_session=${token}; lihuo_csrf=test`, 'x-csrf-token': 'test' };
try {
  const order = await app.inject({ method: 'POST', url: '/api/point-orders', headers, payload: { packageId: 'package' } });
  assert.equal(order.statusCode, 201, order.body);
  assert.equal(order.json().data.order.creditCents, 500);
  const prices = await app.inject({ method: 'GET', url: '/api/generation-prices', headers });
  assert.equal(prices.statusCode, 200, prices.body);
  assert.ok(Array.isArray(prices.json().data.items));
  assert.equal(prices.json().data.items[0].centsPerCall, 12);
  console.log('订单创建和价格列表 HTTP 回归通过');
} finally {
  await app.close();
  closeDb();
}
