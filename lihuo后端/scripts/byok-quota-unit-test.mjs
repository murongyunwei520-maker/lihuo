#!/usr/bin/env node
/**
 * P1-5 BYOK 配额单元测试（不启动 HTTP）
 * 覆盖：内存令牌桶/并发/幂等、日账本聚合镜像的幂等与绝对计数。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "lihuo-quota-unit-"));
process.env.LIHUO_DATA_DIR = dir;
process.env.LIHUO_DB_FILE = "quota.db";
process.env.LIHUO_BYOK_QUOTA_DRIVER = "memory";
process.env.LIHUO_BYOK_QUOTA_ENFORCE = "true";

let pass = 0;
let fail = 0;
function check(name, ok, extra = "") {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const { rawDb, closeDb } = await import("../src/db.ts");
// 测试脚本专用同步句柄（业务代码不允许这样用）
const run = (sql, ...params) => rawDb().prepare(sql).run(...params);
const getAll = (sql, ...params) => rawDb().prepare(sql).all(...params);
const { getQuotaStore, resetMemoryQuotaStore, quotaDay } = await import("../src/core/byok/quota/store.ts");
const { flushQuotaMirror, loadDailyCounts, pruneQuotaLedger } = await import("../src/core/byok/quota/service.ts");
const { createQuotaPlan, toStoreLimits } = await import("../src/core/byok/quota/plans.ts");

rawDb();
const store = getQuotaStore();
const day = quotaDay();
const limits = {
  qps: 2,
  burst: 2,
  maxConcurrent: 2,
  dailyRequests: 10,
  imageDaily: 2,
  imageConcurrent: 1,
  audioDaily: 2,
  audioConcurrent: 1,
  streamConcurrent: 1,
  streamIdleTimeoutMs: 60000,
  streamMaxDurationMs: 300000,
  requestTimeoutMs: 120000,
  maxChatRequestBytes: 1048576,
  maxImageRequestBytes: 209715200,
  maxAudioRequestBytes: 10485760,
  maxResponseBytes: 33554432,
};
const global = {
  qps: 100,
  burst: 100,
  maxConcurrent: 100,
  dailyRequests: 10000,
  imageDaily: 100,
  imageConcurrent: 100,
  audioDaily: 100,
  audioConcurrent: 100,
  streamConcurrent: 100,
};

async function main() {
  console.log("\n[1] 内存令牌桶与并发");
  resetMemoryQuotaStore();
  const first = await store.admit({
    userId: 1,
    day,
    category: "chat",
    limits,
    global,
    leaseId: "l1",
    requestId: "r1",
    idempotencyHash: null,
  });
  const second = await store.admit({
    userId: 1,
    day,
    category: "chat",
    limits,
    global,
    leaseId: "l2",
    requestId: "r2",
    idempotencyHash: null,
  });
  const third = await store.admit({
    userId: 1,
    day,
    category: "chat",
    limits,
    global,
    leaseId: "l3",
    requestId: "r3",
    idempotencyHash: null,
  });
  check("Burst 2 前两次准入", first.allowed && second.allowed);
  check("第三次被 QPS/并发拒绝", !third.allowed && ["qps", "concurrent"].includes(third.dimension), JSON.stringify(third));

  resetMemoryQuotaStore();
  const lease = await store.admit({
    userId: 2,
    day,
    category: "chat",
    limits: { ...limits, qps: 10, burst: 10, maxConcurrent: 1 },
    global,
    leaseId: "hold",
    requestId: "hold-request",
    idempotencyHash: null,
  });
  check("首条并发准入成功", lease.allowed);
  const blocked = await store.admit({
    userId: 2,
    day,
    category: "chat",
    limits: { ...limits, qps: 10, burst: 10, maxConcurrent: 1 },
    global,
    leaseId: "blocked",
    requestId: "blocked-request",
    idempotencyHash: null,
  });
  check("超过总并发被拒绝", !blocked.allowed && blocked.dimension === "concurrent", JSON.stringify(blocked));
  await store.release({ userId: 2, category: "chat", leaseId: "hold" });
  const afterRelease = await store.admit({
    userId: 2,
    day,
    category: "chat",
    limits: { ...limits, qps: 10, burst: 10, maxConcurrent: 1 },
    global,
    leaseId: "after",
    requestId: "after-request",
    idempotencyHash: null,
  });
  check("释放后并发恢复", afterRelease.allowed);

  console.log("\n[2] 幂等");
  resetMemoryQuotaStore();
  const idem1 = await store.admit({
    userId: 3,
    day,
    category: "chat",
    limits: { ...limits, qps: 10, burst: 10 },
    global,
    leaseId: "idem1",
    requestId: "idem-r1",
    idempotencyHash: "abc",
  });
  const idem2 = await store.admit({
    userId: 3,
    day,
    category: "chat",
    limits: { ...limits, qps: 10, burst: 10 },
    global,
    leaseId: "idem2",
    requestId: "idem-r2",
    idempotencyHash: "abc",
  });
  check("首次幂等准入", idem1.allowed);
  check("重复幂等被拒绝", !idem2.allowed && idem2.duplicate === true);
  await store.release({ userId: 3, category: "chat", leaseId: "idem1" });

  console.log("\n[3] 日账本镜像幂等");
  run(
    `INSERT INTO byok_quota_admissions (request_id, user_id, day, category, counted, created_at)
     VALUES ('u1', 10, ?, 'chat', 1, 1), ('u2', 10, ?, 'chat', 1, 1), ('u3', 10, ?, 'image', 1, 1)`,
    day,
    day,
    day,
  );
  const counts = await loadDailyCounts(10, day);
  check("账本聚合正确", counts.requests === 3 && counts.chat === 2 && counts.image === 1, JSON.stringify(counts));
  const firstMirror = await flushQuotaMirror();
  const secondMirror = await flushQuotaMirror();
  check("首次镜像写入", firstMirror === 3, String(firstMirror));
  check("重复镜像无副作用", secondMirror === 0, String(secondMirror));
  const daily = getAll(`SELECT * FROM byok_quota_usage_daily WHERE user_id = 10 AND day = ?`, day)[0];
  check("镜像总量未重复", daily?.requests === 3 && daily?.chat_requests === 2 && daily?.image_requests === 1, JSON.stringify(daily));

  run(
    `INSERT INTO byok_quota_admissions (request_id, user_id, day, category, counted, created_at)
     VALUES ('u4', 10, ?, 'audio', 1, 1)`,
    day,
  );
  await flushQuotaMirror();
  const daily2 = getAll(`SELECT * FROM byok_quota_usage_daily WHERE user_id = 10 AND day = ?`, day)[0];
  check("新增账本后绝对值更新", daily2?.requests === 4 && daily2?.audio_requests === 1, JSON.stringify(daily2));

  console.log("\n[4] 不限制配额与配置校验");
  {
    const unlimited = toStoreLimits({ qps: -1, burst: -1, maxConcurrent: -1, dailyRequests: -1, requestTimeoutMs: -1 });
    check(
      "-1 被归一化为有限大数",
      unlimited.qps === Number.MAX_SAFE_INTEGER &&
        unlimited.burst === Number.MAX_SAFE_INTEGER &&
        unlimited.maxConcurrent === Number.MAX_SAFE_INTEGER &&
        unlimited.dailyRequests === Number.MAX_SAFE_INTEGER,
      JSON.stringify(unlimited),
    );
    check("时间字段保持原值（-1 由校验拒绝）", unlimited.requestTimeoutMs === -1);

    resetMemoryQuotaStore();
    let allowed = 0;
    for (let i = 0; i < 20; i += 1) {
      const res = await store.admit({
        userId: 4,
        day,
        category: "chat",
        limits: toStoreLimits({ ...limits, qps: -1, burst: -1, maxConcurrent: -1, dailyRequests: -1 }),
        global,
        leaseId: `u4-${i}`,
        requestId: `u4-r${i}`,
        idempotencyHash: null,
      });
      if (res.allowed) allowed += 1;
    }
    check("不限制配额下 20 次全部准入", allowed === 20, String(allowed));

    // createQuotaPlan 现在是异步接口：必须 await 才能捕获 reject
    const zeroQps = await (async () => {
      try {
        await createQuotaPlan({ id: "unit-zero-qps", name: "zero", ...limits, qps: 0 });
        return null;
      } catch (err) {
        return err;
      }
    })();
    check("qps=0 被拒绝", zeroQps?.code === "invalid_quota_value" || zeroQps?.statusCode === 400, String(zeroQps?.message ?? "no error"));

    // createQuotaPlan 现在是异步接口：必须 await 才能捕获 reject
    const badTimeout = await (async () => {
      try {
        await createQuotaPlan({ id: "unit-bad-timeout", name: "bad", ...limits, requestTimeoutMs: -1 });
        return null;
      } catch (err) {
        return err;
      }
    })();
    check("超时 -1 被拒绝", badTimeout?.code === "invalid_quota_value" || badTimeout?.statusCode === 400, String(badTimeout?.message ?? "no error"));

    // createQuotaPlan 现在是异步接口：必须 await 才能捕获 reject
    const tooBig = await (async () => {
      try {
        await createQuotaPlan({ id: "unit-too-big", name: "big", ...limits, qps: 100000 });
        return null;
      } catch (err) {
        return err;
      }
    })();
    check("超过全局硬上限被拒绝", tooBig?.code === "quota_exceeds_global", String(tooBig?.message ?? "no error"));
  }

  console.log("\n[5] 账本保留策略");
  {
    run(
      `INSERT INTO byok_quota_admissions (request_id, user_id, day, category, counted, created_at)
       VALUES ('old-1', 11, ?, 'chat', 1, 1)`,
      day - 10000,
    );
    run(
      `INSERT INTO byok_quota_events (request_id, user_id, dimension, outcome, endpoint, created_at)
       VALUES ('old-evt', 11, 'qps', 'rejected', 'chat', 1)`,
    );
    const before = getAll(`SELECT COUNT(*) AS n FROM byok_quota_admissions WHERE user_id = 11`)[0]?.n;
    const pruned = await pruneQuotaLedger(true);
    const oldLeft = getAll(`SELECT COUNT(*) AS n FROM byok_quota_admissions WHERE user_id = 11 AND day = ?`, day - 10000)[0]?.n;
    const todayLeft = getAll(`SELECT COUNT(*) AS n FROM byok_quota_admissions WHERE user_id = 10 AND day = ?`, day)[0]?.n;
    const eventsLeft = getAll(`SELECT COUNT(*) AS n FROM byok_quota_events WHERE request_id = 'old-evt'`)[0]?.n;
    check("旧账本已清理", Number(oldLeft) === 0, `before=${before} pruned=${pruned}`);
    check("当日账本保留", Number(todayLeft) > 0, String(todayLeft));
    check("旧事件已清理", Number(eventsLeft) === 0, String(eventsLeft));
  }

  closeDb();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 句柄延迟释放
  }
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("单元测试异常：", error);
  process.exit(1);
});
