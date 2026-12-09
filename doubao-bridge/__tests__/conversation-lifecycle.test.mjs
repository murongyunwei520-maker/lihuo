import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { doubaoConversationId } from '../lib/video-source.mjs';

// 在隔离页面/文件系统上执行生产会话函数，不启动浏览器或调用模型。
const source = fs.readFileSync(new URL('../run-doubao.mjs', import.meta.url), 'utf8');
const section = source.slice(source.indexOf('function rawConversationIdOf('), source.indexOf('/** 心跳：'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lihuo-session-test-'));
const sandbox = { fs, path, URL, process, Date, setTimeout, doubaoConversationId, stateDir: dir, confirmationText: '确认，开始生成', countAnswers: async (page) => page.answers, progress() {} };
vm.createContext(sandbox);
const recovery = source.slice(source.indexOf('async function submittedUserMessages('), source.indexOf('async function prepareSubmission('));
vm.runInContext(section + recovery + '\nthis.api = {conversationIdOf, claimConversation, ensureOwnConversation, assertOwnConversation, openSubmittedConversation, confirmVideoIfRequested, completionStreamError};', sandbox);
const { api } = sandbox;
const page = (url = 'https://www.doubao.com/chat/', answers = 0) => ({ answers, url: () => url, evaluate: async () => null, keyboard: { press: async () => {} }, waitForTimeout: async () => {} });

test('首次发送前空白对话无需 ID', async () => {
    const p = page();
    await api.ensureOwnConversation(p);
    assert.equal(api.conversationIdOf(p), '');
});
test('有历史回答的页面不能直接提交', async () => {
    await assert.rejects(api.ensureOwnConversation(page(undefined, 1)), /没能建立独立会话/);
});
test('发送后解析数字与非数字会话 ID，并阻止跨任务重复领取', () => {
    assert.equal(api.conversationIdOf(page('https://www.doubao.com/chat/123')), '123');
    const id = api.conversationIdOf(page('https://www.doubao.com/chat/session-a?x=1'));
    assert.equal(id, 'session-a');
    assert.equal(api.claimConversation(id, 'job-a'), true);
    assert.equal(api.claimConversation(id, 'job-a'), true);
    assert.equal(api.claimConversation(id, 'job-b'), false);
    assert.equal(api.claimConversation('', 'job-b'), false);
});
test('读取产物前拒绝会话切换', async () => {
    await api.assertOwnConversation(page('https://www.doubao.com/chat/session-a'), 'session-a');
    await assert.rejects(api.assertOwnConversation(page('https://www.doubao.com/chat/session-b'), 'session-a'), /会话被切走/);
});
test('中断后只导航到原会话，拒绝临时 ID 和后续其他请求', async () => {
    const url = 'https://www.doubao.com/chat/456';
    sandbox.SITE_URL = 'https://www.doubao.com/chat/';
    let authorized = 0; sandbox.confirmTaskLease = async () => { authorized++; };
    sandbox.spec = { prompt: '原任务的完整提示词' };
    const navigated = [];
    let messages = ['原任务的完整提示词', '确认，开始生成'];
    sandbox.page = {
        ...page(url + '?from=history'),
        goto: async (value) => { navigated.push(value); },
        evaluate: (fn, prompt) => {
            sandbox.document = { querySelectorAll: () => messages.map(innerText => ({ innerText, closest: () => null, contains: () => false })) };
            return vm.runInContext('(' + fn.toString() + ')', sandbox)(prompt);
        },
    };
    await assert.rejects(api.openSubmittedConversation('job-recovery', 'local_456'), /未能记录会话/);
    assert.equal(await api.openSubmittedConversation('job-recovery', '456'), sandbox.spec.prompt);
    assert.deepEqual(navigated, [url]);
    messages.push('另一条请求');
    await assert.rejects(api.openSubmittedConversation('job-recovery', '456'), /无法核实原会话/);
});
test('截图回归：临时占位与正式会话标识分开', async () => {
    let url = 'https://www.doubao.com/chat/local_1251941801212434';
    const p = { ...page(), url: () => url };
    assert.equal(api.conversationIdOf(p), '');
    assert.equal(api.claimConversation('local_1251941801212434', 'job-transition'), true);
    url = 'https://www.doubao.com/chat/38457802337319170';
    const stableId = api.conversationIdOf(p);
    assert.equal(stableId, '38457802337319170');
    assert.equal(api.claimConversation(stableId, 'job-transition'), true);
    await api.assertOwnConversation(p, stableId);
    assert.equal(api.claimConversation(stableId, 'other-job'), false);
});
test('临时 ID 变化不应被登记为多个正式会话', () => {
    for (const id of ['local_1', 'local_2', 'LOCAL_3']) {
        assert.equal(api.conversationIdOf(page('https://www.doubao.com/chat/' + id)), '');
    }
});

test('HTTP 200 事件流中的拒绝立即成为任务错误', () => {
    const error = api.completionStreamError('event: SSE_HEARTBEAT\r\ndata: {}\r\n\r\nevent: STREAM_ERROR\r\ndata: {"error_code":710022002}\r\n\r\nevent: SSE_REPLY_END');
    assert.equal(error.code, 'DOUBAO_STREAM_ERROR');
    assert.equal(error.rejectedBeforeReply, true);
    assert.match(error.message, /当前服务访问频繁/);
    assert.equal(api.completionStreamError('event: SSE_REPLY_END\ndata: {}'), null);
    const interrupted = api.completionStreamError('event: MESSAGE_START\ndata: {}\n\nevent: STREAM_ERROR\ndata: {"error_code":710022004,"error_msg":"请求被拒绝"}');
    assert.equal(interrupted.rejectedBeforeReply, false);
    assert.match(interrupted.message, /请求被拒绝.*710022004/);
});

test('图片 CDN 地址保留完整模板路径和签名', () => {
    const start = source.indexOf('function originalImageUrl(');
    const end = source.indexOf('\n/**', start);
    const { originalImageUrl, capturedImageUrls } = vm.runInNewContext(
        source.slice(start, end) + '\n({ originalImageUrl, capturedImageUrls })', { URL },
    );
    const signed = 'https://p3-flow-imagex-sign.byteimg.com/tos/example.png~tplv-demo.png?sig=abc&expires=123';
    assert.equal(originalImageUrl(signed), '');
    assert.deepEqual(Array.from(capturedImageUrls(`{"url":"${signed.replaceAll('&', '\\u0026')}"}`)), [signed]);
    assert.equal(originalImageUrl('https://cdn.example/image.png~tplv-demo.png'), 'https://cdn.example/image.png');
});

test('原回答里的成图出现后，不再被保留的排队文案拦截', async () => {
    const start = source.indexOf('async function scanAnswers(');
    const end = source.indexOf('/** 发送后新出现的消息块文字', start);
    const signed = 'https://images.example/result.png?signature=original';
    const image = { complete: false, naturalWidth: 2048, naturalHeight: 1152, currentSrc: signed, getAttribute: () => null, closest: () => null };
    const element = {
        innerText: '我将为你生成一张图片',
        getClientRects: () => [1], matches: () => false, closest: () => null, getAttribute: () => null,
        querySelector: selector => selector === 'hint' ? {} : null,
        querySelectorAll: selector => selector.includes('img') ? [image] : [],
    };
    const environment = {
        ANSWER_SELECTOR: 'message', ANSWER_HINT: 'hint', baselineSigs: [], baselineCount: 0, MIN_IMAGE_WIDTH: 768,
        document: { querySelectorAll: () => [element] },
    };
    const scan = vm.runInNewContext(source.slice(start, end) + '\nscanAnswers', environment);
    const page = { evaluate: async (callback, args) => vm.runInNewContext(`(${callback.toString()})`, environment)(args) };
    const result = () => scan(page, { fresh: true, pending: '我将为你生成' });
    assert.equal((await result()).pending, 1);
    image.complete = true;
    assert.deepEqual(Array.from((await result()).images), [signed]);
});

test('点击豆包创作入口时出现弹窗会返回明确错误', async () => {
    const start = source.indexOf('async function clickCapability(');
    const end = source.indexOf('\n/**', start);
    const clickCapability = vm.runInNewContext(source.slice(start, end) + '\nclickCapability', {
        spec: { provider: 'doubao' },
        normalizeCap: text => text,
    });
    const timeout = Object.assign(new Error('intercepted'), { name: 'TimeoutError' });
    const page = {
        getByText: () => ({ filter: () => ({ count: async () => 1, click: async () => { throw timeout; } }) }),
        locator: selector => {
            assert.match(selector, /dialog-overlay/);
            return { first: () => ({ isVisible: async () => true }) };
        },
    };
    await assert.rejects(clickCapability(page, '视频生成'), error => error.code === 'POPUP_BLOCKING' && /未提交/.test(error.message));
});

test('视频确认等待完整要求，在原会话只发送一次，恢复也不会重发', async () => {
    let authorized = 0; sandbox.confirmTaskLease = async () => { authorized++; };
    sandbox.spec = { prompt: '原任务的完整提示词' };
    sandbox.recoveryFile = path.join(dir, 'confirm-recovery');
    sandbox.confirmationFile = path.join(dir, 'confirm-intent');
    fs.writeFileSync(sandbox.recoveryFile, '908');
    let current = '909';
    let answer = '我将生成一段视频。\n视频生成参数确认';
    let sends = 0;
    sandbox.page = {
        ...page(),
        url: () => 'https://www.doubao.com/chat/' + current,
        evaluate: (fn, input) => {
            sandbox.document = { querySelectorAll: () => [{ innerText: sandbox.spec.prompt, closest: () => null, contains: () => false }] };
            return vm.runInContext('(' + fn.toString() + ')', sandbox)(input);
        },
    };
    sandbox.scanAnswers = async () => ({ text: answer, videos: [] });
    sandbox.site = {
        injectPrompt: async (_, text) => ({ ok: text === sandbox.confirmationText }),
        sendPrompt: async () => { sends++; return { ok: true }; },
    };
    assert.equal(await api.confirmVideoIfRequested('confirm-job'), false);
    current = '908';
    assert.equal(await api.confirmVideoIfRequested('confirm-job'), false);
    answer += '\n确认后我再开始生成视频。';
    assert.equal(await api.confirmVideoIfRequested('confirm-job'), true);
    assert.equal(await api.confirmVideoIfRequested('confirm-job'), false);
    assert.equal(fs.readFileSync(sandbox.confirmationFile, 'utf8'), '908');
    assert.equal(sends, 1); assert.equal(authorized, 1);
});

test.after(() => fs.rmSync(dir, { recursive: true }));
