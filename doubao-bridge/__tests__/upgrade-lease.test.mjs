import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createVideoUpgradeService } from '../lib/video-upgrade.mjs';

test('a retired upgrade lease pauses before account access and an explicit resume uses its new lease', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'movra-upgrade-lease-'));
    const source = { version: 1, assetId: 'test-asset', upgradeSupported: true, accountId: 'test-account',
        conversationId: '123', messageId: '456', mediaUrl: 'https://media.invalid/video/tos/original/' };
    const retired = { leaseToken: 'synthetic-old', childLeaseToken: 'synthetic-child-old' };
    const current = { leaseToken: 'synthetic-current', childLeaseToken: 'synthetic-child-current' };
    const calls = [];
    let accountLookups = 0;
    const service = createVideoUpgradeService({
        root, getSource: () => source,
        findAccount() { accountLookups++; return null; },
        async authorizeExecution(op, operation, lease) {
            calls.push({ id: op.id, operation, lease });
            if (lease !== current) throw new Error('retired lease');
        },
    });
    const { id } = service.create({ jobId: 'test-job', index: 0, quality: '1080p' }, retired);
    await setImmediate();
    assert.equal(service.get(id).status, 'paused');
    assert.equal(service.get(id).error, 'retired lease');
    assert.equal(accountLookups, 0);
    service.resume(id, current);
    await setImmediate();
    assert.equal(accountLookups, 1);
    assert.equal(service.get(id).status, 'paused');
    assert.equal(service.get(id).result, undefined);
    assert.deepEqual(calls, [retired, current].flatMap(lease =>
        ['upgrade-heartbeat', 'upgrade-fail'].map(operation => ({ id, operation, lease }))));
    assert.equal((await readdir(path.join(root, '_video-upgrades'))).some(name => /\.mp4(?:\.part)?$/.test(name)), false);
});
