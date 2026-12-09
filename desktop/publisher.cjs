const { execFile } = require("node:child_process");
const { join } = require("node:path");
const { promisify } = require("node:util");

exports.verifyPublisher = async function verifyPublisher(publishers, file) {
    const shell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const script = [
        "$ErrorActionPreference = 'Stop'",
        "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
        "$sig = Get-AuthenticodeSignature -LiteralPath $env:MOVRA_SIGNATURE_FILE",
        "if ($sig.Status -ne 'Valid') { exit 1 }",
        "$sig.SignerCertificate.Subject",
    ].join("\n");
    const { stdout } = await promisify(execFile)(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true,
        env: { ...process.env, MOVRA_SIGNATURE_FILE: file, PSModulePath: "" },
    });
    return publishers.includes(stdout.trim()) ? null : "更新文件发布者与安装包内的信任配置不符";
};
