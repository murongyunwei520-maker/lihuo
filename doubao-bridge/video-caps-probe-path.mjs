// 测试故障注入入口的路径守卫：生产默认走真实 probe；只有显式测试模式 + 测试根目录内的
// .mjs 文件才允许覆盖。非法覆盖只记录安全日志并回退真实 probe，不影响正常能力刷新。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function reject(reason, warn) {
    warn?.(`[bridge][security] 拒绝 DOUBAO_VIDEO_CAPS_PROBE：${reason}；已回退真实 probe`);
    return false;
}

/**
 * @param {{ env?: NodeJS.ProcessEnv; here: string; warn?: (message: string) => void }} input
 * @returns {{ path: string; source: "default" | "test-override"; reason?: string }}
 */
export function resolveVideoCapsProbe(input) {
    const env = input.env ?? process.env;
    const here = path.resolve(input.here);
    const fallback = path.join(here, "probe-video-caps.mjs");
    const rawOverride = String(env.DOUBAO_VIDEO_CAPS_PROBE || "").trim();
    if (!rawOverride) return { path: fallback, source: "default" };
    if (env.DOUBAO_BRIDGE_TEST_MODE !== "1") {
        reject("未启用 DOUBAO_BRIDGE_TEST_MODE=1", input.warn);
        return { path: fallback, source: "default", reason: "non-test-mode" };
    }
    const rawRoot = String(env.DOUBAO_BRIDGE_TEST_ROOT || "").trim();
    if (!rawRoot || !path.isAbsolute(rawRoot)) {
        reject("测试根目录缺失或不是绝对路径", input.warn);
        return { path: fallback, source: "default", reason: "invalid-test-root" };
    }
    let root;
    let probe;
    try {
        root = fs.realpathSync(rawRoot);
        probe = fs.realpathSync(rawOverride);
    } catch {
        reject("测试根目录或 probe 文件不存在", input.warn);
        return { path: fallback, source: "default", reason: "missing-path" };
    }
    if (!path.isAbsolute(rawOverride)) {
        reject("probe 必须是绝对路径", input.warn);
        return { path: fallback, source: "default", reason: "relative-path" };
    }
    const tempRoot = fs.realpathSync(os.tmpdir());
    if (root === tempRoot || !root.startsWith(`${tempRoot}${path.sep}`)) {
        reject("测试根必须位于系统临时目录的专用子目录内", input.warn);
        return { path: fallback, source: "default", reason: "test-root-outside-temp" };
    }
    if (probe !== root && !probe.startsWith(`${root}${path.sep}`)) {
        reject("probe 越出测试根目录（路径穿越）", input.warn);
        return { path: fallback, source: "default", reason: "escape-test-root" };
    }
    if (path.extname(probe).toLowerCase() !== ".mjs") {
        reject("probe 必须是 .mjs 脚本", input.warn);
        return { path: fallback, source: "default", reason: "non-mjs" };
    }
    let stat;
    try {
        stat = fs.statSync(probe);
    } catch {
        reject("probe 文件不可读", input.warn);
        return { path: fallback, source: "default", reason: "unreadable" };
    }
    if (!stat.isFile()) {
        reject("probe 不是普通文件", input.warn);
        return { path: fallback, source: "default", reason: "not-file" };
    }
    // 测试根必须是系统临时目录的专用子目录；不能把临时目录根直接当测试根。
    return { path: probe, source: "test-override" };
}
