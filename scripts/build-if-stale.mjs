// 启动前的构建闸门：dist 不存在，或 web/src 比 dist 新，才跑 vite build。
// 目的：start-canvas.bat 跑的是构建产物（稳定、不会白屏），但改完代码直接点 bat 也能生效。
import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "web");
const DIST_ENTRY = path.join(WEB, "dist", "index.html");

function newestMtime(target, newest = 0) {
    let stat;
    try {
        stat = statSync(target);
    } catch {
        return newest;
    }
    if (stat.isFile()) return Math.max(newest, stat.mtimeMs);
    if (!stat.isDirectory()) return newest;
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
        newest = newestMtime(path.join(target, entry.name), newest);
    }
    return newest;
}

const sources = [path.join(WEB, "src"), path.join(WEB, "public"), path.join(WEB, "index.html"), path.join(WEB, "vite.config.ts"), path.join(WEB, "package.json")];
const newestSource = sources.reduce((newest, item) => newestMtime(item, newest), 0);

let distTime = 0;
try {
    distTime = statSync(DIST_ENTRY).mtimeMs;
} catch {
    distTime = 0;
}

if (distTime && distTime >= newestSource) {
    console.log("[Lihuo] dist 已是最新，跳过构建");
    process.exit(0);
}

console.log("[Lihuo] 源码有更新，开始构建（大约 1 分钟）…");
const child = spawn(process.execPath, [path.join(WEB, "node_modules", "vite", "bin", "vite.js"), "build"], {
    cwd: WEB,
    stdio: "inherit",
});
child.on("exit", (code) => {
    if (code === 0) console.log("[Lihuo] 构建完成");
    else console.error(`[Lihuo] 构建失败（exit ${code}），请把上面的报错发给我`);
    process.exit(code ?? 1);
});
