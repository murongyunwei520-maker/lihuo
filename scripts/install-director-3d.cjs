// 安装「3D 导演台节点」：拉 xiaozangao/3d-director-desk 源码 → 构建 → 装进 web/public/director-3d。
// 用法：node scripts/install-director-3d.cjs
// 说明：该项目为 MIT，本脚本只构建它的网页产物，不改源码。
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const repoRoot = path.resolve(__dirname, "..");
const workDir = path.join(repoRoot, ".director-3d-build");
const targetDir = path.join(repoRoot, "web", "public", "director-3d");
const commit = "a6c931cd36d8263d986706f74ab4efe9d5151959";
const repository = "https://github.com/xiaozangao/3d-director-desk.git";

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
    // --base=/director-3d/ 让产物资源指向自己的子路径。
    run(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--base=/director-3d/"], { cwd: projectDir });

    const builtDist = path.join(projectDir, "dist");
    const entry = path.join(builtDist, "index.html");
    const fd = fs.openSync(entry, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const stat = fs.fstatSync(fd);
        const named = fs.lstatSync(entry);
        if (!named.isFile() || named.dev !== stat.dev || named.ino !== stat.ino) throw new Error("构建入口不是普通文件");
        const html = fs.readFileSync(fd, "utf8").replace(/<title>[^<]*<\/title>/i, "<title>导演预演</title>");
        const bytes = Buffer.from(html);
        let written = 0;
        while (written < bytes.length) written += fs.writeSync(fd, bytes, written, bytes.length - written, written);
        fs.ftruncateSync(fd, bytes.length);
    } finally {
        fs.closeSync(fd);
    }
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.cpSync(builtDist, targetDir, { recursive: true });

    let size = 0;
    for (const file of fs.readdirSync(targetDir, { recursive: true })) {
        const full = path.join(targetDir, String(file));
        if (fs.statSync(full).isFile()) size += fs.statSync(full).size;
    }
    console.log(`\n✓ 导演预演已安装到 web/public/director-3d（${(size / 1024 / 1024).toFixed(1)} MB，主要是角色素材）`);
    console.log("  重新构建后，画布新建菜单里的「导演预演」节点即可使用。");
})().catch((error) => {
    console.error("\n✗ 安装失败：", error.message);
    process.exit(1);
});
