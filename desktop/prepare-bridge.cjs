const { spawnSync } = require("node:child_process");
const { existsSync, mkdirSync, writeFileSync } = require("node:fs");
const { join, relative } = require("node:path");

const browserRoot = join(__dirname, "build", "bridge-browser");
const ffmpeg = join(__dirname, "..", "vendor", "ffmpeg", "ffmpeg.exe");
if (!existsSync(ffmpeg)) throw new Error("缺少 Windows FFmpeg 运行文件，请按 DEVELOPMENT.md 准备后再打包。");
mkdirSync(browserRoot, { recursive: true });
const manifest = join(browserRoot, "manifest.json");
if (process.env.LIHUO_DESKTOP_USE_SYSTEM_BROWSER === "1") {
    writeFileSync(manifest, JSON.stringify({ systemBrowser: true }));
    process.exit(0);
}
process.env.PLAYWRIGHT_BROWSERS_PATH = browserRoot;
const { chromium } = require("playwright-core");
const executable = chromium.executablePath();
if (!existsSync(executable)) {
    const cli = join(__dirname, "node_modules", "playwright-core", "cli.js");
    const result = spawnSync(process.execPath, [cli, "install", "chromium", "--no-shell"], { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0 || !existsSync(executable)) throw new Error("内置 Chromium 下载失败，未生成桌面安装包。");
}
writeFileSync(manifest, JSON.stringify({ executable: relative(browserRoot, executable) }));
