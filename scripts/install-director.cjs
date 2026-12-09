// 安装「导演台 DirectorDesk」：拉源码 → 构建网页版 → 装进 web/public/director-app。
// 用法：node scripts/install-director.cjs
// 说明：导演台是 mangfufu/director-desk（MIT）。这里只构建它的网页产物，不改它的源码。
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const repoRoot = path.resolve(__dirname, "..");
const workDir = path.join(repoRoot, ".director-build");
const targetDir = path.join(repoRoot, "web", "public", "director-app");
const commit = "efb875f387db1a088d68b51d3ad8282ac3d94ff8";
const repository = "https://github.com/mangfufu/director-desk.git";

function run(command, args, options = {}) {
    console.log(`\n$ ${command} ${args.join(" ")}`);
    const result = spawnSync(command, args, { stdio: "inherit", cwd: options.cwd, env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(path|pathext|home|userprofile|systemroot|comspec|temp|tmp|localappdata|appdata)$/i.test(name))), ...options.env } });
    if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`);
}

(async () => {
    fs.mkdirSync(workDir, { recursive: true });
    const projectDir = fs.mkdtempSync(path.join(workDir, "source-"));
    run("git", ["init", "--quiet"], { cwd: projectDir });
    run("git", ["fetch", "--depth=1", repository, commit], { cwd: projectDir });
    run("git", ["checkout", "--detach", commit], { cwd: projectDir });
    const windows = process.platform === "win32";
    run(windows ? "cmd.exe" : "npm", windows ? ["/d", "/c", "npm ci"] : ["ci"], {
        cwd: projectDir, env: { ELECTRON_SKIP_BINARY_DOWNLOAD: "1" },
    });
    run(process.execPath, ["scripts/build-builtin-skill.mjs"], { cwd: projectDir });
    // --base=/director-app/ 让产物里的资源指向自己的子路径，否则会串到离火的 assets。
    run(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--base=/director-app/"], { cwd: projectDir });

    const builtDist = path.join(projectDir, "dist");
    if (!fs.existsSync(path.join(builtDist, "index.html"))) throw new Error("构建产物缺少 index.html");
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.cpSync(builtDist, targetDir, { recursive: true });

    let size = 0;
    for (const file of fs.readdirSync(targetDir, { recursive: true })) {
        const full = path.join(targetDir, String(file));
        if (fs.statSync(full).isFile()) size += fs.statSync(full).size;
    }
    console.log(`\n✓ 导演台已安装到 web/public/director-app（${(size / 1024 / 1024).toFixed(1)} MB）`);
    console.log("  重新构建后打开「导演台」即可使用。");
})().catch((error) => {
    console.error("\n✗ 安装失败：", error.message);
    process.exit(1);
});
