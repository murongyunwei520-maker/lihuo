const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { build, Platform, Arch } = require("electron-builder");
const { verifyPublisherBeforeInstall } = require("./publisher.cjs");

async function buildInstaller() {
    const publisher = process.env.LIHUO_UPDATE_PUBLISHER?.trim();
    const url = new URL(process.env.LIHUO_UPDATE_URL);
    if (!publisher || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
        throw new Error("需要 HTTPS 更新地址以及证书的完整 Subject");
    }
    const sandbox = process.argv.includes("--sandbox");
    if (sandbox && url.hostname !== "127.0.0.1") throw new Error("验收包要求 HTTPS 回环更新源");
    if (!sandbox) execFileSync(process.execPath, [join(__dirname, "../scripts/release-gate.mjs")], { stdio: "inherit" });
    const artifacts = await build({
        targets: Platform.WINDOWS.createTarget("nsis", Arch.x64),
        publish: "never",
        config: {
            forceCodeSigning: true, publish: [{ provider: "generic", url: url.href }],
            ...(sandbox && {
                appId: "cn.lihuo.desktop.signaturetest", productName: "Movra Signature Test",
                extraMetadata: { productName: "Movra Signature Test", signatureTest: true },
                directories: { output: mkdtempSync(join(tmpdir(), "movra-signed-test-")) },
                nsis: { shortcutName: "Movra Signature Test", uninstallDisplayName: "Movra Signature Test" },
            }),
        },
    });
    const installers = artifacts.filter(file => file.endsWith(".exe"));
    if (!installers.length) throw new Error("未找到 Windows 安装包");
    for (const file of installers) {
        const error = verifyPublisherBeforeInstall([publisher], file, require("./package.json").version);
        if (error) throw new Error(error);
    }
}
buildInstaller().catch(error => { console.error(error.message); process.exitCode = 1; });
