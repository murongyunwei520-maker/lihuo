#!/usr/bin/env node
/**
 * 插件完整性 / 发布清单校验单元测试（不启动浏览器、不联网）。
 *
 * 关键点：摘要本身用 node:crypto 独立算一遍做交叉验证——只测"两次调用相等"是自证，
 * 测不出 WebCrypto 与发布方口径不一致这类真实问题。
 *
 * 运行：node --experimental-strip-types scripts/plugin-integrity-test.mjs（在 web/ 下）
 */

import { createHash } from "node:crypto";

import {
    checkPluginIntegrity,
    canMoveOfficialPlugin,
    computePluginIntegrity,
    identityMismatch,
    integrityEquals,
    isPluginIntegrity,
    PluginIntegrityError,
} from "../src/lib/canvas/plugin-integrity.ts";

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

function nodeIntegrity(text) {
    return `sha512-${createHash("sha512").update(Buffer.from(text, "utf8")).digest("base64")}`;
}

const sample = 'export default { id: "demo", version: "1.2.3", nodes: [] };\n';

check("摘要与 node:crypto 口径一致", (await computePluginIntegrity(sample)) === nodeIntegrity(sample));
check("同一内容两次摘要相同", (await computePluginIntegrity(sample)) === (await computePluginIntegrity(sample)));
check("内容改动后摘要变化", (await computePluginIntegrity(sample)) !== (await computePluginIntegrity(`${sample}// x`)));
check("UTF-8 中文内容口径一致", (await computePluginIntegrity("导出：插件")) === nodeIntegrity("导出：插件"));

const good = nodeIntegrity(sample);
check("SRI 格式识别通过", isPluginIntegrity(good));
check("拒绝 sha256 前缀", !isPluginIntegrity(good.replace("sha512-", "sha256-")));
check("拒绝空串前缀", !isPluginIntegrity("sha512-"));
check("拒绝非法 base64", !isPluginIntegrity("sha512-%%%%"));
check("拒绝长度不足的摘要", !isPluginIntegrity(`sha512-${Buffer.alloc(32).toString("base64")}`));

check("命中时校验通过", (await checkPluginIntegrity(sample, good)) === null);
check("内容被篡改时报 mismatch", (await checkPluginIntegrity(`${sample}alert(1)`, good)) === "mismatch");
check("未声明摘要时报 missing", (await checkPluginIntegrity(sample, undefined)) === "missing");
check("摘要格式非法时报 malformed", (await checkPluginIntegrity(sample, "sha256-abc")) === "malformed");

check("定长比较相等", integrityEquals(good, good));
check("定长比较不等", !integrityEquals(good, nodeIntegrity("other")));
check("长度不同直接不等", !integrityEquals(good, "sha512-"));

check("清单 id 不符被识别", identityMismatch({ id: "a", version: "1.0.0" }, { id: "b" })?.field === "id");
check("清单版本不符被识别", identityMismatch({ id: "a", version: "1.0.0" }, { id: "a", version: "2.0.0" })?.field === "version");
check("清单一致时通过", identityMismatch({ id: "a", version: "1.0.0" }, { id: "a", version: "1.0.0" }) === null);
check("无声明时不拦截", identityMismatch({ id: "a" }, undefined) === null);
check("插件未声明版本时不误判", identityMismatch({ id: "a" }, { id: "a", version: "1.0.0" }) === null);

const err = new PluginIntegrityError("changed", good, nodeIntegrity("old"));
check("错误对象带 code 与摘要", err.code === "changed" && err.actual === good && err.expected === nodeIntegrity("old"));

{
    const origin = "https://movra.invalid";
    const old = "https://cdn.jsdelivr.net/gh/basketikun/infinite-canvas@plugins-dist/svg.js";
    const move = (source, dest) => canMoveOfficialPlugin("svg", source, dest, "/repo/official-plugins/", origin);
    check("legacy official module migrates under the deployment base", move(old, "/repo/official-plugins/svg.js"));
    check("custom source stays bound", !move("https://example.invalid/svg.js", "/repo/official-plugins/svg.js"));
    check("different module stays bound", !move(old, "/repo/official-plugins/html.js"));
    check("cross-origin target stays bound", !move(old, "https://example.invalid/repo/official-plugins/svg.js"));
}
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
