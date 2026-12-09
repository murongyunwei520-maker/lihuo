import assert from "node:assert/strict";
import { getQuotaStore } from "../src/core/byok/quota/store.ts";

const phase = process.argv[2];
assert.ok(["write", "recover"].includes(phase));
assert.equal(process.env.LIHUO_REDIS_URL, "redis://127.0.0.1:6379");
const store = getQuotaStore();
const limits = { qps: 10, burst: 10, maxConcurrent: 3, dailyRequests: 10, imageDaily: 10,
  imageConcurrent: 3, audioDaily: 10, audioConcurrent: 3, streamConcurrent: 3, requestTimeoutMs: 60000 };
const input = { userId: 1, category: "image", day: Number(process.env.QUOTA_TEST_DAY), limits,
  global: limits, requestId: "recovery-request", idempotencyHash: "recovery-fixture", leaseId: "recovery-lease", leaseTtlMs: 600000 };
assert.ok(Number.isInteger(input.day) && input.day > 0);
try {
  assert.equal(store.driver, "redis");
  await store.health();
  if (phase === "write") {
    assert.equal((await store.admit(input)).allowed, true);
  } else {
    assert.equal((await store.admit(input)).duplicate, true);
  }
  const usage = await store.usage(input.userId, input.day);
  assert.equal(usage.requests, 1);
  assert.equal(usage.image, 1);
  assert.equal(usage.concurrent, 1);
  if (phase === "recover") {
    await store.release(input);
    assert.equal((await store.usage(input.userId, input.day)).concurrent, 0);
  }
} finally {
  await store.close();
}
