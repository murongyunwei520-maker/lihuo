import assert from "node:assert/strict";
import test from "node:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import publisher from "./publisher.cjs";
import { hardenSession } from "./session-permissions.mjs";
import { buildResourceManifest, verifyResources } from "./resource-integrity.mjs";
import { createWindowsUpdater } from "./windows-update.mjs";

class FakeNsisUpdater {
    installed = [];
    setFeedURL(feed) { this.feed = feed; }
    install(...args) {
        this.installed.push(args);
        return true;
    }
}

const trust = { provider: "generic", url: "https://update.invalid/releases/", publisherName: ["CN=Movra Fixture"] };

test("Windows updater requires a sealed publisher list and a plain HTTPS feed", () => {
    assert.equal(createWindowsUpdater(FakeNsisUpdater, { ...trust, publisherName: [] }, "policy.json"), null);
    for (const url of ["http://update.invalid", "https://example@update.invalid", "https://update.invalid/?token=x"]) {
        assert.throws(() => createWindowsUpdater(FakeNsisUpdater, { ...trust, url }, "policy.json"));
    }
    const updater = createWindowsUpdater(FakeNsisUpdater, trust, "policy.json");
    assert.deepEqual(updater.feed, { provider: "generic", url: trust.url });
    assert.equal(updater.updateConfigPath, "policy.json");
    assert.equal(updater.allowDowngrade, false);
    assert.equal(updater.disableWebInstaller, true);
});

test("fresh, cached and replaced installers are checked independently", async () => {
    const calls = [];
    let result = null;
    const updater = createWindowsUpdater(FakeNsisUpdater, trust, "policy.json", {
        verifyPublisher(publishers, file) {
            calls.push(["download", publishers, file]);
            return null;
        },
        verifyPublisherBeforeInstall(publishers, file, version) {
            calls.push(["install", publishers, file, version]);
            if (result instanceof Error) throw result;
            return result;
        },
    });
    assert.equal(await updater.verifySignature("download.exe"), null);
    updater.installerPath = "cached.exe";
    updater.downloadedUpdateHelper = { versionInfo: { version: "1.2.3" } };
    assert.equal(updater.install(false, true), true);
    result = "signed downgrade does not match the target version";
    assert.equal(updater.install(true, false), false);
    result = new Error("signature unavailable");
    assert.equal(updater.install(true, false), false);
    assert.deepEqual(updater.installed, [[false, true]]);
    assert.deepEqual(calls, [
        ["download", trust.publisherName, "download.exe"],
        ...Array.from({ length: 3 }, () => ["install", trust.publisherName, "cached.exe", "1.2.3"]),
    ]);
});

test("real Windows signature verification rejects a local unsigned placeholder", { skip: process.platform !== "win32" }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "movra-unsigned-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "fixture.exe");
    await writeFile(file, "local unsigned fixture");
    await assert.rejects(publisher.verifyPublisher(trust.publisherName, file));
    assert.throws(() => publisher.verifyPublisherBeforeInstall(trust.publisherName, file, "1.2.3"));
});

test("clipboard read requires the focused main window and same-origin main frame", () => {
    const handlers = {
        setPermissionRequestHandler(fn) { this.request = fn; },
        setPermissionCheckHandler(fn) { this.check = fn; },
    };
    const origin = "http://127.0.0.1:3000";
    let focused = true;
    const main = { isDestroyed: () => false, isFocused: () => focused, mainFrame: { origin } };
    const details = { requestingUrl: origin + "/canvas", isMainFrame: true };
    hardenSession(handlers, () => main, origin);
    assert.equal(handlers.check(main, "clipboard-read", origin, details), true);
    focused = false;
    assert.equal(handlers.check(main, "clipboard-read", origin, details), false);
    assert.equal(handlers.check(main, "clipboard-sanitized-write", origin, details), true);
    focused = true;
    assert.equal(handlers.check(main, "clipboard-read", origin, { ...details, isMainFrame: false }), false);
    assert.equal(handlers.check(main, "clipboard-read", "https://external.invalid", details), false);
    handlers.request({ ...main }, "clipboard-read", allowed => assert.equal(allowed, false), details);
});

test("desktop resource verification checks bytes and exact tree inventory", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "movra-resources-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "fixture.txt");
    const entry = join(dir, "extra.txt");
    await writeFile(file, "tracked");
    const expected = await buildResourceManifest(dir, [{ from: ".", to: "assets" }]);
    const all = await import("node:fs/promises");
    await mkdir(join(dir, "assets"));
    const copied = join(dir, "assets", "fixture.txt");
    await copyFile(file, copied);
    await verifyResources(dir, expected);
    await writeFile(copied, "changed");
    await assert.rejects(verifyResources(dir, expected), /fixture.txt/);
    await copyFile(file, copied);
    await copyFile(file, join(dir, "assets", "extra.txt"));
    await assert.rejects(verifyResources(dir, expected), /数量不符/);
});
