import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const reports = readdirSync(dir).filter(name => name.endsWith(".sarif"));
if (!reports.length) throw new Error("CodeQL 缺少 SARIF 报告");
for (const name of reports) {
    const { runs } = JSON.parse(readFileSync(join(dir, name), "utf8"));
    if (!runs?.length) throw new Error("CodeQL 没有分析记录");
    for (const run of runs) {
        const rules = new Map([run.tool.driver, ...(run.tool.extensions ?? [])]
            .flatMap(tool => tool.rules ?? []).map(rule => [rule.id, rule]));
        for (const finding of run.results) {
            const rule = rules.get(finding.ruleId);
            const severity = Number(rule?.properties?.["security-severity"] ?? 10);
            if (!Number.isFinite(severity) || severity >= 7) {
                throw new Error("CodeQL 发现需要审查的问题 " + finding.ruleId);
            }
        }
    }
}
