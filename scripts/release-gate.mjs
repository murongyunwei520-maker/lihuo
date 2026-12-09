import { readFileSync, statSync } from "node:fs";

const root = new URL("../", import.meta.url);
const audit = readFileSync(new URL("SECURITY_AUDIT.md", root), "utf8");
const closures = JSON.parse(readFileSync(new URL("docs/audit/release-closures.json", root), "utf8"));
const rows = [...audit.matchAll(/^\|(A\d+) ([^|]+)\|/gm)];
const discovered = new Set(rows.map(row => row[1]));
const historical = Array.from({ length: 22 }, (_, index) => "A" + String(index + 1).padStart(2, "0"));
if (historical.some(id => !discovered.has(id)) || new Set(rows.map(row => row[1])).size !== rows.length) {
    throw new Error("审计发现表缺失或编号冲突");
}
const blockers = [];
for (const [, id, rating] of rows) {
    if (!/^(严重|高|中|低)/.test(rating)) throw new Error("无法识别审计评级 " + id);
    // 独立 Bridge 身份与防重放须单独通过协议评审。
    if (id !== "A17" && !/严重|高/.test(rating.split("·")[0])) continue;
    const proof = closures[id];
    if (typeof proof !== "string" || !/^docs\/audit\/[\w-]+\/[\w.-]+$/.test(proof)
        || !statSync(new URL(proof, root), { throwIfNoEntry: false })?.isFile()) {
        blockers.push(id);
        continue;
    }
    const evidence = JSON.parse(readFileSync(new URL(proof, root), "utf8"));
    const closure = evidence.closures?.[id];
    if (closure?.status !== "verified" || !Array.isArray(closure.checks) || !closure.checks.length
        || !closure.checks.every(check => check?.result === "pass" && typeof check.name === "string" && check.name.trim())) {
        blockers.push(id);
    }
}
if (blockers.length) {
    console.error("以下发现缺少已验收的关闭证据，发布已阻断：" + blockers.join("、"));
    process.exitCode = 1;
}
