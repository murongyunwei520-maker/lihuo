import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createVideoUpgradeService } from '../lib/video-upgrade.mjs';
import { bridgeDevice } from '../lib/task-authority.mjs';

test('restart resumes only signed submission checkpoints of the currently authorized parent', async t => {
    const root = await mkdtemp(join(tmpdir(), 'movra-upgrade-checkpoint-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const binding = join(root, 'binding.json');
    const authority = { taskId: 'task', userId: 1, bindingId: 'binding', deviceId: 'device', projectId: 'project', leaseToken: 2, childLeaseToken: 2 };
    await writeFile(binding, JSON.stringify({ ...authority, issuer: 'http://127.0.0.1', secret: 'fixture' }));
    await writeFile(join(root, 'device.pem'), generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const reader = bridgeDevice(binding);
    const id = createHash('sha256').update('asset:1080p').digest('hex');
    const op = { version: 1, id, quality: '1080p', phase: 'submitting', status: 'running', source: { jobId: 'task', assetId: 'asset' }, baseline: [] };
    const calls = [];
    const service = createVideoUpgradeService({
        root, sealCheckpoint: reader.sealUpgrade, verifyCheckpoint: reader.verifyUpgrade,
        findAccount() { calls.push('account'); return null; },
        async authorizeExecution(_op, action, lease) {
            assert.equal(lease.childLeaseToken, 2);
            calls.push(action);
        },
    });
    const filename = join(root, '_video-upgrades', id + '.json');
    await writeFile(filename, JSON.stringify(op));
    assert.throws(() => service.resume(id, authority), /归属待核实/);

    await writeFile(filename, JSON.stringify(reader.sealUpgrade(authority, { ...op, phase: 'prepared' })));
    assert.throws(() => service.resume(id, authority), /禁止恢复提交/);

    const receipt = reader.sealUpgrade(authority, op);
    await writeFile(filename, JSON.stringify({ ...receipt, checkpoint: { ...op, quality: '4k' } }));
    assert.throws(() => service.resume(id, authority), /归属待核实/);

    await writeFile(filename, JSON.stringify(receipt));
    assert.throws(() => service.resume(id, { ...authority, leaseToken: 3 }), /归属待核实/);
    assert.deepEqual(calls, []);
    assert.equal(service.get(id, authority).status, 'paused');
    assert.equal(service.resume(id, authority).phase, 'submitting');
    await setImmediate();
    assert.deepEqual(calls, ['upgrade-heartbeat', 'account', 'upgrade-fail']);
    const saved = JSON.parse(await readFile(filename, 'utf8'));
    assert.equal(reader.verifyUpgrade(authority, saved).phase, 'submitting');
});
