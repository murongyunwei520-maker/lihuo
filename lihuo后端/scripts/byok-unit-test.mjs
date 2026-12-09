#!/usr/bin/env node
/**
 * P1-2 BYOK 单元测试（不启动 HTTP 服务）
 * 用法：node --experimental-strip-types --experimental-sqlite scripts/byok-unit-test.mjs
 *
 * 覆盖：用户密钥加密（AAD/版本/随机 IV）、Provider 白名单与默认端点。
 */

process.env.LIHUO_BYOK_KEY_SECRET = process.env.LIHUO_BYOK_KEY_SECRET || "byok-unit-test-secret-0123456789abcdef";
process.env.LIHUO_CHANNEL_KEY_SECRET = process.env.LIHUO_CHANNEL_KEY_SECRET || "channel-unit-test-secret-0123456789abc";

let pass = 0;
let fail = 0;
const failures = [];

function check(name, condition, extra = "") {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

const { encryptByokSecret, decryptByokSecret, byokAad, byokHint } = await import("../src/core/byok/key-box.ts");
const { encryptChannelSecret, channelAad } = await import("../src/core/channel/secret-box.ts");
const { parseByokProvider, defaultBaseUrl, baseUrlRequired, providerCatalog } = await import(
  "../src/core/byok/providers.ts"
);

async function main() {
  console.log("\n[1] 用户密钥加密");
  {
    const aad = byokAad("uk_1", 1);
    const cipher = encryptByokSecret("sk-user-secret-1234", aad);
    check("密文格式为 v1.iv.tag.ct", cipher.startsWith("v1.") && cipher.split(".").length === 4);
    check("密文不含明文", !cipher.includes("sk-user-secret"));
    check("可解密回明文", decryptByokSecret(cipher, aad) === "sk-user-secret-1234");
    check("hint 只留末 4 位", byokHint("sk-user-secret-1234") === "••••1234");

    let wrongId = false;
    try {
      decryptByokSecret(cipher, byokAad("uk_2", 1));
    } catch {
      wrongId = true;
    }
    check("换密钥 ID 解密失败（AAD 绑定）", wrongId);

    let wrongVersion = false;
    try {
      decryptByokSecret(cipher, byokAad("uk_1", 2));
    } catch {
      wrongVersion = true;
    }
    check("换密钥版本解密失败", wrongVersion);

    const cipher2 = encryptByokSecret("sk-user-secret-1234", aad);
    check("同一明文两次加密结果不同（随机 IV）", cipher !== cipher2);
  }

  console.log("\n[2] 与平台渠道密钥隔离");
  {
    const byokCipher = encryptByokSecret("sk-shared-value-1234", byokAad("uk_1", 1));
    const channelCipher = encryptChannelSecret("sk-shared-value-1234", channelAad("ch_1", 1));
    check("两种密钥密文不同", byokCipher !== channelCipher);

    let crossFailed = false;
    try {
      // 用平台的 AAD 去解用户密文：必须失败
      decryptByokSecret(byokCipher, channelAad("ch_1", 1));
    } catch {
      crossFailed = true;
    }
    check("用户密文不能用渠道 AAD 解开", crossFailed);
  }

  console.log("\n[3] Provider 白名单");
  {
    check("解析合法 Provider", parseByokProvider("openai") === "openai");
    check("解析 Anthropic/Gemini", parseByokProvider("anthropic") === "anthropic" && parseByokProvider("gemini") === "gemini");

    let invalid = false;
    try {
      parseByokProvider("openai'; DROP TABLE users;--");
    } catch {
      invalid = true;
    }
    check("伪造 Provider 被拒", invalid);

    let unknown = false;
    try {
      parseByokProvider("my-custom-thing");
    } catch {
      unknown = true;
    }
    check("未实现的 Provider 被拒", unknown);

    check("OpenAI 有官方默认端点", new URL(defaultBaseUrl("openai")).origin === "https://api.openai.com");
    check("Anthropic 默认端点正确", new URL(defaultBaseUrl("anthropic")).origin === "https://api.anthropic.com");
    check("Gemini 默认端点正确", new URL(defaultBaseUrl("gemini")).origin === "https://generativelanguage.googleapis.com");
    check("newapi/custom 必须填 Base URL", baseUrlRequired("newapi") && baseUrlRequired("custom"));
    check("官方 Provider 不强制填 Base URL", !baseUrlRequired("openai") && !baseUrlRequired("gemini"));

    const catalog = providerCatalog();
    check("目录里没有未知 Provider", catalog.every((item) => ["openai", "anthropic", "gemini", "newapi", "custom", "mock"].includes(item.value)));
    check("目录标注了默认端点", catalog.find((item) => item.value === "openai")?.defaultBaseUrl.length > 0);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (failures.length) console.log("失败项：\n  - " + failures.join("\n  - "));
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("单元测试异常：", err);
  process.exit(1);
});
