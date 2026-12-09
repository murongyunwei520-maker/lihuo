import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const origin = new URL(process.argv[2]);
assert.equal(origin.protocol, "http:");
assert.equal(origin.hostname, "127.0.0.1");
const directory = new URL("/official-plugins/", origin);
async function get(name) {
    const response = await fetch(new URL(name, directory), { redirect: "error" });
    assert.equal(response.status, 200, name);
    return response;
}
const manifestResponse = await get("official-plugins.json");
assert.match(manifestResponse.headers.get("content-type") ?? "", /application\/json/i);
const { plugins } = await manifestResponse.json();
assert.deepEqual(plugins.map(p => p.id).sort(), ["html", "markdown", "panorama", "sticky-note", "svg"]);
for (const plugin of plugins) {
    assert.equal(plugin.entry, plugin.id + ".js");

    const pkg = JSON.parse(await readFile(new URL("../plugins/canvas/" + plugin.id + "/package.json", import.meta.url)));
    assert.equal(plugin.version, pkg.version);
    const response = await get(plugin.entry);
    assert.match(response.headers.get("content-type") ?? "", /javascript/i);
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = createHash("sha512").update(bytes).digest();
    assert.equal(plugin.integrity, "sha512-" + digest.toString("base64"));
    const immutable = await get(digest.toString("base64url") + ".js");
    assert.match(immutable.headers.get("content-type") ?? "", /javascript/i);
    assert.deepEqual(Buffer.from(await immutable.arrayBuffer()), bytes);
    console.log(plugin.id, plugin.version, plugin.integrity);
}
