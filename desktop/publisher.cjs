const { execFile, execFileSync } = require("node:child_process");
const { join } = require("node:path");
const { promisify } = require("node:util");

function signatureCommand(file) {
    const shell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const script = [
        "$ErrorActionPreference = 'Stop'",
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
        "$sig = Get-AuthenticodeSignature -LiteralPath $env:MOVRA_SIGNATURE_FILE",
        "if ($sig.Status -ne 'Valid') { exit 1 }",
        "$version = (Get-Item -LiteralPath $env:MOVRA_SIGNATURE_FILE).VersionInfo.ProductVersion",
        "@{ publisher = $sig.SignerCertificate.Subject; version = $version } | ConvertTo-Json -Compress",
    ].join("\n");
    return [shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true,
        encoding: "utf8",
        env: { ...process.env, MOVRA_SIGNATURE_FILE: file, PSModulePath: "" },
    }];
}

function checkPublisher(stdout, publishers, version) {
    const signature = JSON.parse(stdout);
    if (!publishers.includes(signature.publisher)) return "更新文件发布者与安装包内的信任配置不符";
    if (version !== undefined && version !== signature.version) return "更新文件签名版本与更新清单不符";
    return null;
}

exports.verifyPublisher = async function verifyPublisher(publishers, file) {
    const { stdout } = await promisify(execFile)(...signatureCommand(file));
    return checkPublisher(stdout, publishers);
};

exports.verifyPublisherBeforeInstall = function verifyPublisherBeforeInstall(publishers, file, version) {
    if (!file || typeof version !== "string" || !version) return "缺少更新文件或版本";
    return checkPublisher(execFileSync(...signatureCommand(file)), publishers, version);
};
