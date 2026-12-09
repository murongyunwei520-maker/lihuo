const { spawnSync } = require("node:child_process");
const { cpSync } = require("node:fs");
const { join } = require("node:path");

const args = ["--dir", "../web", "build", "--outDir", "../desktop/build/bridge-web", "--emptyOutDir"];
const result = process.platform === "win32"
    ? spawnSync("cmd.exe", ["/d", "/s", "/c", "pnpm " + args.join(" ")], options())
    : spawnSync("pnpm", args, options());
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
cpSync(join(__dirname, "../plugins/canvas/registry/dist"), join(__dirname, "build/bridge-web/official-plugins"), {
    recursive: true, force: false, errorOnExist: true,
});

function options() {
    return {
        cwd: __dirname,
        stdio: "inherit",
        env: { ...process.env, VITE_PLUGIN_REGISTRY_URL: "/official-plugins/official-plugins.json" },
    };
}
