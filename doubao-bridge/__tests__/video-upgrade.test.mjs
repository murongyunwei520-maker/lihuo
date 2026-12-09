import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { selectUpgradeReply, videoIdentity, createVideoUpgradeService } from '../lib/video-upgrade.mjs';
import { doubaoConversationId } from '../lib/video-source.mjs';

const op = { baseline: ['old'], requestText: '变清晰，1080p 高清', original: { coverKey: 'cover-original' } };
const reference = { id: 'ref', user: true, text: '00:05', covers: ['cover-original'] };
const request = { id: 'request', user: true, text: op.requestText };
const result = { id: 'hd', user: false, blocks: 1, text: '你的视频生成好了。' };
test('signed URL refresh retains video identity; another video differs', () => {
    assert.equal(videoIdentity('https://v1.doubao.com/sign/one/video/tos/cn/original/?a=1'), videoIdentity('https://v2.doubao.com/other/two/video/tos/cn/original/?a=2'));
    assert.notEqual(videoIdentity('https://v1.doubao.com/video/tos/cn/original/'), videoIdentity('https://v1.doubao.com/video/tos/cn/hd/'));
});
test('historical player preview can verify its original video without a matching source element', async () => {
    const source = fs.readFileSync(new URL('../lib/video-upgrade.mjs', import.meta.url), 'utf8');
    const target = source.slice(source.indexOf('    function videoDimensions('), source.indexOf('    async function options('));
    const bytes = Buffer.from('saved original');
    const mediaUrl = 'https://cdn.doubao.com/video/tos/cn/original/';
    const previewUrl = 'https://cdn.doubao.com/video/tos/cn/watermarked/';
    const record = { messageId: '123', mediaUrl, conversationId: '456', sessionUrl: 'https://www.doubao.com/chat/456/?from=history', sha256: createHash('sha256').update(bytes).digest('hex') };
    const calls = [];
    let cards = 0;
    let renderedCards = 1;
    let coverSrc = '/cover~preview.jpg';
    const card = {
        first: () => ({ waitFor: async () => {
            if (!renderedCards) throw Object.assign(new Error("waiting"), { name: "TimeoutError" });
            cards = renderedCards;
        } }),
        count: async () => cards,
        scrollIntoViewIfNeeded: async () => {},
        click: async () => { calls.push("open"); },
    };
    const message = {
        count: async () => 1,
        locator(selector) {
            if (selector === 'video') return {
                waitFor: async () => {},
                evaluate: fn => fn({ currentSrc: previewUrl, pause: () => calls.push('pause') }),
            };
            assert.equal(selector, 'block:has(> img)');
            return card;
        },
    };
    const sandbox = {
        MESSAGE: 'message', CARD: 'block:has(> img)', URL, ffmpeg: 'ffmpeg', doubaoConversationId,
        location: new URL(record.sessionUrl),
        document: {
            baseURI: 'https://cdn.doubao.com/chat/456',
            querySelectorAll: () => [{ currentSrc: "", getAttribute: () => coverSrc }],
        },
        getOriginalFile: () => 'saved.mp4',
        fs: { existsSync: () => true, readFileSync: () => bytes },
        hash: value => createHash('sha256').update(value).digest('hex'),
        spawnSync: () => ({ stderr: 'Video: h264, yuv420p, 1280x720' }),
    };
    const probe = vm.runInNewContext(target + '\ntarget', sandbox);
    const page = {
        locator: () => message, url: () => record.sessionUrl, getByTestId: () => ({ waitFor: async () => {} }),
        waitForFunction: async (fn, selector) => {
            const value = vm.runInNewContext(`(${fn.toString()})`, sandbox)(selector);
            if (!value) throw Object.assign(new Error('waiting'), { name: 'TimeoutError' });
            return { jsonValue: async () => value, dispose: async () => {} };
        },
    };
    const media = await probe(page, record);
    assert.deepEqual({ ...media }, { url: previewUrl, width: 1280, height: 720, coverKey: 'cover' });
    assert.deepEqual(calls, ['open', 'pause']);
    await assert.rejects(probe(page, { ...record, sha256: "mismatch" }), /无法核验/);
    calls.length = 0;
    coverSrc = '';
    await assert.rejects(probe(page, record), /原视频封面还未加载/);
    coverSrc = 'data:image/svg+xml,placeholder';
    await assert.rejects(probe(page, record), /原视频封面还未加载/);
    coverSrc = 'http://[';
    await assert.rejects(probe(page, record), /原视频封面还未加载/);
    coverSrc = '/cover~preview.jpg';
    renderedCards = 2;
    await assert.rejects(probe(page, record), /多个消息或视频卡片/);
    renderedCards = 0;
    await assert.rejects(probe(page, record), /未加载出视频卡片/);
    assert.deepEqual(calls, []);
});
test('original video before request cannot be returned as upgraded result', () => {
    assert.deepEqual(selectUpgradeReply([{ ...result, id: 'old' }, reference, request], op), { requestMessageId: 'request', resultMessageId: undefined });
    assert.equal(selectUpgradeReply([reference, request, result], op).resultMessageId, 'hd');
});
test('ambiguous requests, changed parameters and foreign references fail closed', () => {
    assert.equal(selectUpgradeReply([reference, request, { ...request, id: 'second' }], op), null);
    assert.throws(() => selectUpgradeReply([{ ...reference, covers: ['other'] }, request, result], op), /引用/);
    assert.throws(() => selectUpgradeReply([reference, { ...request, text: '变清晰，4K 极清' }], { ...op, requestMessageId: 'request' }), /参数/);
});
test('quota refusal, intervening user request and multiple outputs pause', () => {
    assert.throws(() => selectUpgradeReply([reference, request, { id: 'quota', text: '近 7 天免费额度已用完', user: false }], op), /原账号升级暂停/);
    assert.throws(() => selectUpgradeReply([reference, request, { id: 'other', user: true, text: '新视频' }, result], op), /其他请求/);
    assert.throws(() => selectUpgradeReply([reference, request, result, { ...result, id: 'hd2' }], op), /不唯一/);
});
test('restart quarantines historical records without submitting; corrupt record stays intact', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-test-'));
    const service = createVideoUpgradeService({ root });
    const id = 'a'.repeat(64);
    const file = path.join(root, '_video-upgrades', `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...op, version: 1, id, source: { assetId: 'test' }, status: 'running', phase: 'submitting' }));
    const preserved = fs.readFileSync(file);
    assert.throws(() => service.get(id), /归属待核实/);
    assert.throws(() => service.resume(id), /归属待核实/);
    assert.deepEqual(fs.readFileSync(file), preserved);
    fs.writeFileSync(file, '{broken');
    assert.throws(() => service.get(id));
    assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});

test('duplicate tasks are idempotent; session lock survives login failure and restart', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-lock-test-'));
    const source = { version: 1, assetId: 'asset', upgradeSupported: true, accountId: 'account', conversationId: '123', messageId: '456', mediaUrl: 'https://v.doubao.com/video/tos/original/' };
    let lookups = 0;
    const deps = { root, authorizeExecution: async (_op, action) => assert.ok(["upgrade-heartbeat","upgrade-fail"].includes(action)), getSource: () => source, findAccount: () => { lookups++; return null; } };
    const service = createVideoUpgradeService(deps);
    const first = service.create({ jobId: 'job', index: 0, quality: '1080p' });
    assert.equal(service.create({ jobId: 'job', index: 0, quality: '1080p' }).id, first.id);
    assert.throws(() => service.create({ jobId: 'job', index: 0, quality: '2k' }), /占用/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(lookups, 1);
    assert.equal(service.get(first.id).status, 'paused');
    const restarted = createVideoUpgradeService(deps);
    assert.throws(() => restarted.create({ jobId: 'job', index: 0, quality: '4k' }), /占用/);
    assert.throws(() => restarted.resume(first.id), /归属待核实/);
    assert.throws(() => restarted.get(first.id), /归属待核实/);
    assert.equal(lookups, 1);
});
