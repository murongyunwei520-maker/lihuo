import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("发布前必须提供逐项通过的证据，独立 Bridge 须经协议评审", async t => {
    const root = await mkdtemp(join(tmpdir(), "movra-release-gate-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "scripts"));
    await mkdir(join(root, "docs/audit/evidence"), { recursive: true });
    const gate = join(root, "scripts/release-gate.mjs");
    await copyFile(new URL("./release-gate.mjs", import.meta.url), gate);

    const ids = Array.from({ length: 22 }, (_, i) => "A" + String(i + 1).padStart(2, "0"));
    const rows = ids.map(id => `|${id} ${id === "A01" ? "高" : "中"} · 测试|隔离数据|`);
    const audit = join(root, "SECURITY_AUDIT.md");
    await writeFile(audit, rows.join("\n"));
    const path = "docs/audit/evidence/test.json";
    await writeFile(join(root, "docs/audit/release-closures.json"), JSON.stringify({ A01: path, A17: path }));

    function run(status, pattern) {
        const result = spawnSync(process.execPath, [gate], { encoding: "utf8" });
        assert.equal(result.status, status, result.stderr);
        if (pattern) assert.match(result.stderr, pattern);
    }
    const good = { status: "verified", checks: [{ name: "隔离契约数据", result: "pass" }] };
    const save = closures => writeFile(join(root, path), JSON.stringify({ closures }));
    run(1, /A01、A17/);
    await save({});
    run(1, /A01、A17/);
    await save({ A01: good, A17: { ...good, checks: [{ name: "隔离契约数据", result: "fail" }] } });
    run(1, /A17/);
    await save({ A01: good, A17: good });
    run(0);
    await writeFile(audit, rows.slice(1).join("\n"));
    run(1, /审计发现表缺失/);
});
