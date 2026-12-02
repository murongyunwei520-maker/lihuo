import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { env } from "./env.ts";
import { now } from "./db.ts";
import { execute, queryOne } from "./dal/index.ts";
import { hashPassword, validatePassword } from "./core/password.ts";
import { createModel, setGenerationPrice, setModelEnabled, getModel, setTokenPrice } from "./core/registry.ts";
import { ensureDefaultChannel } from "./core/channel/migrate.ts";
import { seedDefaultQuotaPlan } from "./core/byok/quota/plans.ts";

/**
 * 首次启动引导：
 * - 没有管理员就创建一个（密码来自环境变量，或随机并落盘提示一次）
 * - 演示模型只在 LIHUO_SEED_DEMO=true 时写入，生产请自行上架
 *
 * 顺序必须保持：模型先落库，再把 P0 的全局网关配置迁移成默认渠道。
 */

interface SeedLog {
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
}

export async function seed(log: SeedLog): Promise<void> {
  await bootstrapAdmin(log);
  await seedPointPackages(log);
  await seedDefaultQuotaPlan(log);
  if (env.seedDemo) await seedDemoModels(log);
  // 模型先落库，再把 P0 的全局网关配置迁移成默认渠道（只在 channels 为空时执行）
  await ensureDefaultChannel(log);
}

/**
 * 默认积分套餐：只在没有任何套餐时写入，管理员改过之后不会被重启覆盖。
 * 定价与赠量都是本项目的初始值，按运营需要直接在管理后台改。
 */
async function seedPointPackages(log: SeedLog): Promise<void> {
  const existing = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM point_packages`);
  if (Number(existing?.n ?? 0) > 0) return;

  const ts = now();
  const packs = [
    {
      id: "pk_starter",
      name: "启程包",
      subtitle: "先试试手",
      price: 1900,
      points: 190,
      bonus: 0,
      badge: null as string | null,
      recommended: 0,
      highlights: ["适合零星试用", "积分永久有效", "到账后立即可用"],
    },
    {
      id: "pk_creator",
      name: "创作包",
      subtitle: "日常创作够用",
      price: 9900,
      points: 1000,
      bonus: 100,
      badge: null as string | null,
      recommended: 0,
      highlights: ["适合每周稳定产出", "额外赠送 100 积分", "积分永久有效"],
    },
    {
      id: "pk_studio",
      name: "工作室包",
      subtitle: "持续创作首选",
      price: 29900,
      points: 3000,
      bonus: 600,
      badge: "推荐" as string | null,
      recommended: 1,
      highlights: ["适合高频创作", "额外赠送 600 积分", "优先体验新模型"],
    },
    {
      id: "pk_team",
      name: "团队包",
      subtitle: "多人协作",
      price: 89900,
      points: 9000,
      bonus: 2700,
      badge: "最划算" as string | null,
      recommended: 0,
      highlights: ["适合团队集中采购", "额外赠送 2,700 积分", "可申请开具发票"],
    },
  ];

  let sort = 0;
  for (const pack of packs) {
    await execute(
      `INSERT INTO point_packages (id, name, subtitle, price_cents, points, bonus_points, badge, highlights, recommended, enabled, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      [
        pack.id,
        pack.name,
        pack.subtitle,
        pack.price,
        pack.points,
        pack.bonus,
        pack.badge,
        JSON.stringify(pack.highlights),
        pack.recommended,
        sort++,
        ts,
        ts,
      ],
    );
  }
  log.info({ count: packs.length }, "已写入默认积分套餐");
}

async function bootstrapAdmin(log: SeedLog): Promise<void> {
  const existing = await queryOne<{ id: number }>(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`);
  if (existing) return;

  let password = env.adminPassword;
  let generated = false;
  if (!password || validatePassword(password)) {
    password = `Lihuo-${randomBytes(9).toString("base64url")}`;
    generated = true;
  }

  const ts = now();
  await execute(
    `INSERT INTO users (username, password_hash, role, status, quota_cents, created_at, updated_at)
     VALUES (?, ?, 'admin', 'active', ?, ?, ?)`,
    [env.adminUsername, hashPassword(password), env.adminInitialQuotaCents, ts, ts],
  );
  if (env.adminInitialPoints > 0) {
    await execute(`UPDATE users SET points = ? WHERE username = ?`, [env.adminInitialPoints, env.adminUsername]);
  }

  if (generated) {
    const file = join(env.dataDir, ".bootstrap-admin.txt");
    writeFileSync(file, `username: ${env.adminUsername}\npassword: ${password}\n`, "utf8");
    log.warn({ file, username: env.adminUsername }, "已生成管理员密码，请登录后立即修改并删除该文件");
  } else {
    log.info({ username: env.adminUsername }, "已创建管理员账号");
  }
}

async function seedDemoModels(log: SeedLog): Promise<void> {
  const demos = [
    { modelId: "demo-image", displayName: "演示·生图", capability: "image" as const, cents: 5 },
    { modelId: "demo-video", displayName: "演示·视频", capability: "video" as const, cents: 30 },
    { modelId: "demo-audio", displayName: "演示·语音", capability: "audio" as const, cents: 3 },
    { modelId: "demo-embedding", displayName: "演示·向量", capability: "embedding" as const, cents: 1 },
  ];

  let created = 0;
  for (const demo of demos) {
    if (await getModel(demo.modelId)) continue;
    await createModel({
      modelId: demo.modelId,
      displayName: demo.displayName,
      provider: "demo",
      description: "本地验收用模型，LIHUO_SEED_DEMO=false 可关闭",
      capability: demo.capability,
      centsPerCall: demo.cents,
      enabled: false,
    });
    await setGenerationPrice(demo.modelId, demo.cents, true);
    await setModelEnabled(demo.modelId, true);
    created += 1;
  }
  if (!(await getModel("demo-text"))) {
    await createModel({
      modelId: "demo-text",
      displayName: "演示·文本",
      provider: "demo",
      description: "本地验收用对话模型，按 token 计费",
      capability: "text",
    });
    await setTokenPrice("demo-text", 1, 2);
    await setModelEnabled("demo-text", true);
    created += 1;
  }
  if (created) log.info({ created }, "已写入演示模型");
}
