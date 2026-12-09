import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bridgeDevice } from "../lib/task-authority.mjs";
import { mediaDigest, withVerifiedMedia } from "../lib/receipt-media.mjs";

test("restored receipts bind task, owner, project, binding, device, lease and file bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "movra-receipt-test-"));
    try {
        const key = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" });
        await writeFile(join(dir, "device.pem"), key);
        const binding = join(dir, "binding.json");
        await writeFile(binding, JSON.stringify({issuer:"http://127.0.0.1",secret:"fixture",userId:1,bindingId:"binding",deviceId:"device"}));
        const task = {taskId:"task",userId:1,projectId:"project",bindingId:"binding",deviceId:"device",leaseToken:1};
        const path = join(dir, "frame");
        await writeFile(path, "first");
        const files = [{path, sha256:await mediaDigest(path)}];
        const receipt = bridgeDevice(binding).sealFiles(task, files);
        const reader = bridgeDevice(binding);
        assert.deepEqual(reader.verifiedFiles(task, files), []);
        for (const key of Object.keys(task)) assert.deepEqual(reader.verifiedFiles({...task,[key]:"changed"},receipt),[]);
        assert.deepEqual(reader.verifiedFiles(task,{...receipt,files:[]}),[]);
        const [file] = reader.verifiedFiles(task, receipt);
        await withVerifiedMedia(file, async snapshot => {
            await writeFile(path, "second");
            assert.equal(await readFile(snapshot.path, "utf8"), "first");
        });
        await withVerifiedMedia(file, async snapshot => assert.equal(snapshot, undefined));
    } finally {
        await rm(dir, {recursive:true, force:true});
    }
});