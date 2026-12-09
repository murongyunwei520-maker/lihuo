// From the repository root, build plugins/canvas/registry and install web and desktop dependencies.
// MOVRA_PLUGIN_REGISTRY_DIR can point to an isolated build of that package.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";

const root = process.cwd();
const web = path.join(root, "web");
const registryDir = path.resolve(process.env.MOVRA_PLUGIN_REGISTRY_DIR || "plugins/canvas/registry");
const esbuild = createRequire(path.join(registryDir, "package.json"))("esbuild");
const { chromium } = createRequire(path.join(root, "desktop/package.json"))("playwright-core");
const manifest = JSON.parse(await readFile(path.join(registryDir, "dist/official-plugins.json"), "utf8"));
const svg = manifest.plugins.find(entry => entry.id === "svg");
assert.ok(svg?.entry && svg.version, "Missing built SVG plugin entry or version");
const original = await readFile(path.join(registryDir, "dist", svg.entry));
const changed = Buffer.concat([original, Buffer.from("\n// Updated regression fixture\n")]);
const digest = bytes => createHash("sha512").update(bytes).digest("base64");
const bare = digest(original);
const sri = "sha512-" + bare;
const catalog = [
    ["absent", {}, true],
    ["sri", { integrity: sri }, true],
    ["bare", { sha512: bare }, true],
    ["matching", { integrity: sri, sha512: bare }, true],
    ["empty", { integrity: "" }, false],
    ["malformed", { integrity: "invalid" }, false],
    ["null", { integrity: null }, false],
    ["non-string", { sha512: 12 }, false],
    ["conflicting", { integrity: sri, sha512: digest(changed) }, false],
];
const releases = [original, changed].map(bytes => ({
    bytes,
    integrity: "sha512-" + digest(bytes),
    url: "/official-plugins/" + createHash("sha512").update(bytes).digest("base64url") + ".js",
}));
const build = await esbuild.build({
    stdin: {
        resolveDir: web,
        contents: `
            import {fetchOfficialPlugins} from "@/lib/canvas/plugin-registry";
            import {installPluginFromUrl, updatePlugin} from "@/lib/canvas/plugin-loader";
            import {usePluginStore} from "@/stores/canvas/use-plugin-store";
            window.pluginTest = {fetchOfficialPlugins, installPluginFromUrl, updatePlugin,
                put: record => usePluginStore.getState().upsert(record),
                installed: () => usePluginStore.getState().plugins.find(plugin => plugin.id === "svg")};
        `,
    },
    tsconfig: path.join(web, "tsconfig.json"),
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    loader: { ".svg": "dataurl", ".css": "empty" },
    define: {
        "import.meta.env": '{"BASE_URL":"/","MODE":"production","DEV":false}',
        "process.env.NODE_ENV": '"production"',
        __APP_VERSION__: '"regression"',
    },
});
let current = original;
let sourceRequests = 0;
const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    const send = (type, body) => response.writeHead(200, {
        "content-type": type, "cache-control": "no-store",
        "content-security-policy": "default-src 'self'; script-src 'self'; object-src 'none'",
    }).end(body);
    if (pathname === "/") return send("text/html", '<script type="module" src="/app.js"></script>');
    if (pathname === "/app.js") return send("text/javascript", build.outputFiles[0].contents);
    if (pathname === "/source.js") {
        sourceRequests++;
        return send("text/javascript", current);
    }
    if (pathname === "/official-plugins/svg.js") return send("text/javascript", current);
    if (pathname === "/registry.json") {
        const plugins = catalog.map(([name, fields]) => ({
            id: svg.id, version: svg.version, name, entry: "/source.js", ...fields,
        }));
        return send("application/json", JSON.stringify({ plugins }));
    }
    if (pathname === "/official-plugins/official-plugins.json") {
        return send("application/json", JSON.stringify({ plugins: releases.map(({ integrity }) => ({ integrity })) }));
    }
    const release = releases.find(item => pathname === item.url);
    if (release) return send("text/javascript", release.bytes);
    response.writeHead(404).end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
let browser;
try {
    browser = await chromium.launch({ channel: process.env.MOVRA_BROWSER_CHANNEL || "msedge", headless: true });
    const page = await browser.newPage();
    const origin = "http://127.0.0.1:" + server.address().port;
    await page.route(/^https?:/, route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin);
    await page.waitForFunction(() => Boolean(window.pluginTest));
    for (const [name, , accepted] of catalog) {
        for (const operation of ["install", "update"]) {
            const previous = sourceRequests;
            const actual = await page.evaluate(async ({ name, operation }) => {
                const api = window.pluginTest;
                const entries = await api.fetchOfficialPlugins("/registry.json");
                const entry = entries.find(item => item.name === name);
                const opts = { official: true, integrity: entry.integrity, expect: { id: entry.id, version: entry.version } };
                try {
                    const plugin = operation === "install"
                        ? await api.installPluginFromUrl(entry.url, opts)
                        : await api.updatePlugin(api.installed(), opts);
                    return plugin.version;
                } catch (error) {
                    return { rejected: true, reason: error.message };
                }
            }, { name, operation });
            if (accepted) assert.equal(actual, svg.version, name + "/" + operation);
            else assert.equal(actual.rejected, true, name + "/" + operation);
            assert.equal(sourceRequests - previous, accepted ? 1 : 0, name + "/" + operation + " downloads");
        }
    }
    const steps = [
        ["verified install", "install", false, releases[0], true],
        ["identical update", "update", false, undefined, true],
        ["confirmed change", "update", true, undefined, false],
        ["verified again", "update", false, releases[1], true],
        ["identical after verification", "update", false, undefined, true],
    ];
    for (const [label, operation, confirm, release, verified] of steps) {
        if (confirm) current = changed;
        const actual = await page.evaluate(async ({ operation, confirm, integrity }) => {
            const api = window.pluginTest;
            if (operation === "install") await api.installPluginFromUrl("/source.js", { integrity });
            else {
                const record = api.installed();
                await api.updatePlugin(record, { integrity, acceptIntegrityChange: confirm, verified: record.verified });
            }
            const { integrity: stored, verified } = api.installed();
            return { stored, verified };
        }, { operation, confirm, integrity: release?.integrity });
        assert.deepEqual(actual, { stored: "sha512-" + digest(current), verified }, label);
    }
    const legacy = "https://cdn.jsdelivr.net/gh/basketikun/infinite-canvas@plugins-dist/svg.js";
    const target = origin + "/official-plugins/svg.js";
    const migration = await page.evaluate(async ({ legacy, target, sri, integrity }) => {
        const api = window.pluginTest;
        api.put({ ...api.installed(), url: legacy, official: true, integrity: sri });
        const opts = { officialUrl: target, integrity };
        const requiredConfirmation = await api.updatePlugin(api.installed(), opts).then(() => false, error => error.code === "changed");
        const stillLegacy = api.installed().url === legacy;
        await api.updatePlugin(api.installed(), { ...opts, acceptIntegrityChange: true });
        return { requiredConfirmation, stillLegacy, url: api.installed().url, verified: api.installed().verified };
    }, { legacy, target, sri, integrity: releases[1].integrity });
    assert.deepEqual(migration, { requiredConfirmation: true, stillLegacy: true, url: target, verified: true });
    console.log("Legacy CDN installation migrated to its release after checksum confirmation.");
    console.log("Plugin browser integrity regression passed: 18 registry checks and 5 update-state checks.");
} finally {
    try {
        if (browser) await browser.close();
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

