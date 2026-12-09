const fs = require("node:fs");
const path = require("node:path");

exports.default = async function verifyBridgeResources(context) {
    const browser = path.join(__dirname, "build", "bridge-browser");
    const manifest = path.join(browser, "manifest.json");
    if (!fs.existsSync(manifest)) throw new Error("缺少内置 Chromium 清单，请先执行桌面构建准备。");
    const browserConfig = JSON.parse(fs.readFileSync(manifest, "utf8"));
    const required = [
        ...(browserConfig.systemBrowser ? [] : [path.join(browser, browserConfig.executable)]),
        path.join(__dirname, "node_modules/playwright-core/index.js"),
        path.join(__dirname, "../vendor/ffmpeg/ffmpeg.exe"),
        path.join(__dirname, "../vendor/doubao-brain/dbb/cli.mjs"),
        path.join(__dirname, "../doubao-bridge/server.mjs"),
        path.join(__dirname, "build/bridge-web/index.html"),
        path.join(__dirname, "build/bridge-web/official-plugins/official-plugins.json"),
    ];
    for (const file of required) {
        if (!fs.existsSync(file)) throw new Error(`桌面桥接打包资源缺失：${file}`);
    }
    const { buildResourceManifest } = await import("./resource-integrity.mjs");
    const files = await buildResourceManifest(__dirname, require("./package.json").build.extraResources);
    const url = process.env.LIHUO_UPDATE_URL;
    const publisher = process.env.LIHUO_UPDATE_PUBLISHER?.trim();
    const installer = context.targets.some(target => target.name === "nsis");
    if (installer) {
        const config = context.packager.config;
        const sandbox = config.appId === "cn.lihuo.desktop.signaturetest" && config.productName === "Movra Signature Test"
            && new URL(url).hostname === "127.0.0.1";
        if (!sandbox) require("node:child_process").execFileSync(process.execPath, [path.join(__dirname, "../scripts/release-gate.mjs")]);
        if (!context.packager.config.forceCodeSigning) throw new Error("正式安装包要求强制签名");
    }
    if (installer || url || publisher) {
        const feed = new URL(url);
        if (feed.protocol !== "https:" || feed.username || feed.password || feed.search || feed.hash || !publisher) throw new Error("需要可信的 HTTPS 更新源及发布者");
    }
    fs.writeFileSync(path.join(__dirname, "desktop-policy.json"), JSON.stringify({ files, provider: "generic", url, publisherName: publisher ? [publisher] : [] }));
};
