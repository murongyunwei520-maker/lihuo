import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { launchBackgroundTask } from "./doubao-context.mjs";
import { doubaoConversationId } from "./video-source.mjs";

const MESSAGE = '[data-testid="message_content"][data-message-id]';
const BLOCK = '[class*="block-video-"]';
const CARD = BLOCK + ":has(> img)";
export const UPGRADE_OPTIONS = [
    { value: "4k", label: "4K 极清", height: 2160 },
    { value: "2k", label: "2K 超清", height: 1440 },
    { value: "1080p", label: "1080p 高清", height: 1080 },
];
export function videoIdentity(value) {
    try { return new URL(value).pathname.match(/\/video\/tos\/(.+)/)?.[1] || null; } catch { return null; }
}
const hash = value => createHash("sha256").update(value).digest("hex");
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
function save(file, value) {
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600, flush: true });
        fs.renameSync(tmp, file);
    } finally {
        fs.rmSync(tmp, { force: true });
    }
}
export function selectUpgradeReply(messages, operation) {
    let request = messages.find(m => m.id === operation.requestMessageId);
    if (!request) {
        const matches = messages.filter(m => !operation.baseline.includes(m.id) && m.user && m.text === operation.requestText);
        if (matches.length !== 1) return null;
        request = matches[0];
    }
    if (!request.user || request.text !== operation.requestText) throw new Error("升级请求消息与参数不匹配");
    const reference = messages[messages.indexOf(request) - 1];
    if (operation.original?.coverKey && reference?.user && !reference.covers?.length) return null;
    if (operation.original?.coverKey && (!reference?.user || !reference.covers?.includes(operation.original.coverKey))) throw new Error("升级请求引用的原视频不匹配");
    const later = messages.slice(messages.indexOf(request) + 1);
    if (later.some(m => m.user)) throw new Error("原会话出现其他请求，无法唯一归属升级结果；已暂停");
    const refusal = later.find(m => /额度.*(用完|用尽|不足)|未登录|登录失效|请.*登录|升级失败|处理失败/.test(m.text));
    if (refusal) throw new Error(`原账号升级暂停：${refusal.text}`);
    const results = later.filter(m => !m.user && m.blocks > 0);
    if (results.length > 1) throw new Error("升级结果不唯一，禁止回传");
    return { requestMessageId: request.id, resultMessageId: results[0]?.id };
}

export function createVideoUpgradeService({ root, getSource, getOriginalFile, findAccount, accountPaths, ensureViewer, isLoggedIn, ffmpeg, backgroundWorker, authorizeExecution, sealCheckpoint, verifyCheckpoint }) {
    const dir = path.join(root, "_video-upgrades");
    fs.mkdirSync(dir, { recursive: true });
    const active = new Map();
    const localAdmissions = new Map();
    const probes = new Map();
    const fileOf = id => {
        if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("无效升级任务标识");
        return path.join(dir, `${id}.json`);
    };
    const encode = (op, authority) => sealCheckpoint ? sealCheckpoint(authority, op) : op;
    const checkpoint = (op, authority) => save(fileOf(op.id), encode(op, authority));
    const lockOf = source => path.join(dir, `${hash(`${source.accountId}:${source.conversationId}`)}.lock`);
    function claim(source, id) {
        const file = lockOf(source);
        try { fs.writeFileSync(file, id, { flag: "wx" }); }
        catch (error) {
            if (error.code === "EEXIST") {
                const holder = fs.readFileSync(file, "utf8");
                const probePid = holder.match(/^probe-(\d+)-/);
                if (probePid && !alive(Number(probePid[1]))) { fs.unlinkSync(file); return claim(source, id); }
            }
            if (error.code !== "EEXIST" || fs.readFileSync(file, "utf8") !== id) throw new Error("原会话有其他升级任务占用，请先核对该任务");
        }
    }
    function release(source, id) {
        const file = lockOf(source);
        if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === id) fs.unlinkSync(file);
    }
    function sourceFor(input) {
        const source = getSource(input.jobId, input.index);
        if (!source || source.version !== 1 || !source.upgradeSupported || !/^\d+$/.test(source.messageId) || !/^\d+$/.test(source.conversationId) || !videoIdentity(source.mediaUrl)) throw new Error("此资产没有经过核实的可升级来源，请重新生成视频");
        return source;
    }
    async function open(source) {
        const account = findAccount(source.accountId);
        if (!account || account.provider === "dola" || !isLoggedIn(account)) throw new Error("原账号不存在或登录已失效，请登录原账号后恢复；不会切换账号");
        const state = accountPaths(account.id).state;
        if (path.resolve(source.profile) !== path.resolve(state, "profile")) throw new Error("原账号 Profile 不匹配");
        if (doubaoConversationId(source.sessionUrl) !== source.conversationId) throw new Error("原会话 URL 不匹配");
        if (!await ensureViewer(account)) throw new Error("原账号浏览器未就绪");
        const status = read(path.join(state, "viewer", "status.json"));
        if (status.accountId !== account.id) throw new Error("浏览器账号归属不匹配");
        const entry = process.env.DBB_PLAYWRIGHT_ENTRY || path.join(state, "deps/node_modules/playwright-core/index.mjs");
        const playwright = await import(pathToFileURL(entry));
        const { chromium } = playwright.default ?? playwright;
        const browser = await chromium.connectOverCDP(`http://127.0.0.1:${status.debugPort}`);
        let worker;
        let page;
        const close = async () => {
            if (worker) await worker.browser.close().catch(() => {});
            else await page?.close().catch(() => {});
            await browser.close().catch(() => {});
        };
        try {
            const viewer = browser.contexts()[0];
            if (backgroundWorker) worker = await launchBackgroundTask(viewer);
            page = worker?.page ?? await viewer.newPage();
            try {
                await page.goto(`https://www.doubao.com/chat/${source.conversationId}`, { waitUntil: "commit" });
            } catch (error) {
                const tls = error.message?.match(/net::(ERR_(?:SSL|CERT)[A-Z0-9_]*)/);
                if (tls) throw new Error(`无法与豆包建立安全连接（${tls[1]}），清晰度升级未继续`);
                throw error;
            }
            try {
                await Promise.all([
                    page.waitForURL(url => doubaoConversationId(url.href) === source.conversationId, { waitUntil: "commit" }),
                    page.locator(`${MESSAGE}[data-message-id="${source.messageId}"]`).waitFor({ state: "attached" }),
                ]);
            } catch (error) {
                if (error.name !== "TimeoutError") throw error;
                throw new Error(doubaoConversationId(page.url()) === source.conversationId ? "原会话未加载出指定的视频消息" : "未恢复到原始会话");
            }
            if (doubaoConversationId(page.url()) !== source.conversationId) throw new Error("未恢复到原始会话");
            return { page, close };
        } catch (error) { await close(); throw error; }
    }
    function videoDimensions(file) {
        const probe = spawnSync(ffmpeg, ["-hide_banner", "-i", file], { encoding: "utf8", windowsHide: true });
        const dimensions = String(probe.stderr).match(/Video:.*?\b(\d{2,5})x(\d{2,5})\b/);
        return dimensions ? { width: Number(dimensions[1]), height: Number(dimensions[2]) } : null;
    }
    async function target(page, source) {
        const message = page.locator(`${MESSAGE}[data-message-id="${source.messageId}"]`);
        // 封面是原视频卡片的直接子元素。播放器内部同前缀的元素不参与定位。
        const card = message.locator(CARD);
        try {
            await card.first().waitFor({ state: "attached" });
        } catch (error) {
            if (error.name !== "TimeoutError") throw error;
            throw new Error("原会话的这条消息未加载出视频卡片");
        }
        if (await message.count() !== 1 || await card.count() !== 1) throw new Error("原会话匹配到多个消息或视频卡片，无法确认要升级的原视频");
        await card.scrollIntoViewIfNeeded();
        let coverKey;
        try {
            const result = await page.waitForFunction(selector => {
                const imgs = document.querySelectorAll(selector);
                if (imgs.length !== 1) return "";
                const img = imgs[0];
                for (const value of [img.currentSrc, img.getAttribute("src")]) {
                    if (!value?.trim() || !URL.canParse(value, document.baseURI)) continue;
                    const url = new URL(value, document.baseURI);
                    if (!/^https?:$/.test(url.protocol) || (url.origin === location.origin && /^\/chat(?:\/|$)/.test(url.pathname))) continue;
                    const key = url.pathname.split("/").pop()?.split("~")[0];
                    if (key) return key;
                }
                return "";
            }, `${MESSAGE}[data-message-id="${source.messageId}"] ${CARD} > img`);
            try { coverKey = await result.jsonValue(); }
            finally { await result.dispose(); }
        } catch (error) {
            if (error.name !== "TimeoutError") throw error;
            throw new Error("原视频封面还未加载，无法核验升级来源");
        }
        if (await card.count() !== 1 || doubaoConversationId(page.url()) !== source.conversationId) throw new Error("无法核验原视频封面或会话，已暂停升级");
        await card.click();
        await page.getByTestId('enhance_video_resolution_button').waitFor({ state: 'visible' });
        const video = message.locator('video');
        await video.waitFor();
        // 历史会话可能只提供水印预览，原文件仍可提供经过哈希验证的尺寸。
        await video.evaluate(v => v.pause());
        const file = getOriginalFile(source);
        if (!file || !fs.existsSync(file) || hash(fs.readFileSync(file)) !== source.sha256) throw new Error("无法核验已保存的原视频");
        const dimensions = videoDimensions(file);
        if (!dimensions) throw new Error("无法读取原视频尺寸");
        const url = await video.evaluate(v => v.currentSrc || v.src);
        if (doubaoConversationId(page.url()) !== source.conversationId) throw new Error("无法核验原视频的会话引用");
        const media = { url, ...dimensions, coverKey };
        return media;
    }
    async function options(page) {
        const button = page.getByTestId('enhance_video_resolution_button');
        await button.waitFor({ state: 'visible' });
        if (await button.count() !== 1 || !await button.isEnabled()) throw new Error("当前原视频不可升级，或已有任务正在处理");
        await button.click();
        const available = [];
        for (const option of UPGRADE_OPTIONS) {
            const item = page.getByTestId(`enhance_video_resolution_${option.value}`);
            if (await item.count() === 1 && await item.isVisible() && await item.isEnabled() && await item.getAttribute('data-disabled') === null && (await item.innerText()).trim() === option.label) available.push(option);
        }
        if (!available.length) throw new Error("网页没有可用升级选项");
        return available;
    }
    async function messages(page, coverCache = new Map()) {
        const items = await page.locator(MESSAGE).evaluateAll(es => es.map(e => ({ id: e.getAttribute('data-message-id'), user: e.hasAttribute('data-send-message-boundary'), text: e.innerText.trim(), coverUrls: [...e.querySelectorAll('img')].map(img => img.currentSrc || img.src), blocks: e.querySelectorAll('[class*="block-video-"]').length })));
        for (const item of items) {
            item.covers = [];
            for (const url of item.coverUrls) {
                if (!URL.canParse(url) || !['https:', 'http:'].includes(new URL(url).protocol)) continue;
                let resolved = coverCache.get(url) || url;
                // 实测：新提交的引用图使用短链，历史会话可能直接展示最终 CDN 地址。
                if (!coverCache.has(url) && new URL(url).origin === 'https://aka.doubaocdn.com') {
                    const response = await page.context().request.get(url);
                    if (!response.ok()) throw new Error('原视频引用图核对失败');
                    resolved = response.url();
                    await response.dispose();
                    coverCache.set(url, resolved);
                }
                item.covers.push(new URL(resolved).pathname.split('/').pop().split('~')[0]);
            }
        }
        return items;
    }
    async function execute(op, lease) {
        let session;
        const worker = `${fileOf(op.id)}.worker`;
        try { fs.writeFileSync(worker, String(process.pid), { flag: 'wx' }); }
        catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const pid = Number(fs.readFileSync(worker, 'utf8'));
            if (!Number.isInteger(pid) || pid <= 0 || alive(pid)) return;
            fs.unlinkSync(worker);
            return execute(op, lease);
        }
        // 经用户确认：总执行窗口20分钟，超时关闭本任务页面，保留意图与会话锁。
        let timedOut = false;
        const timeoutMessage = '升级等待已达20分钟；结果待核对，恢复仅查询原会话，不会重新提交';
        const timer = setTimeout(() => { timedOut = true; void session?.page.close().catch(() => {}); }, 20 * 60 * 1000);
        try {
            await authorizeExecution(op,"upgrade-heartbeat",lease);
            claim(op.source, op.id);
            session = await open(op.source);
            if (timedOut) throw new Error(timeoutMessage);
            const { page } = session;
            if (op.phase === "prepared") {
                const media = await target(page, op.source);
                const available = await options(page);
                const selected = available.find(item => item.value === op.quality);
                if (!selected) throw new Error("所选清晰度与网页可用参数不一致，禁止提交");
                if (doubaoConversationId(page.url()) !== op.source.conversationId) throw new Error("提交前会话校验失败");
                op.baseline = (await messages(page)).map(m => m.id);
                op.original = media;
                op.requestText = `变清晰，${selected.label}`;
                await authorizeExecution(op,"upgrade-heartbeat",lease);
                op.phase = "submitting";
                checkpoint(op, lease); // 先写意图，崩溃后永不自动重复点击。
                localAdmissions.get(op.id).canSubmit = false;
                await page.getByTestId(`enhance_video_resolution_${op.quality}`).click();
            }
            const deadline = Date.now() + 20 * 60 * 1000;
            const coverCache = new Map();
            op.status = "running";
            op.error = null;
            checkpoint(op, lease);
            while (Date.now() < deadline) {
                await authorizeExecution(op,"upgrade-heartbeat",lease);
                if (doubaoConversationId(page.url()) !== op.source.conversationId) throw new Error("原会话已被切换，升级暂停");
                const reply = selectUpgradeReply(await messages(page, coverCache), op);
                if (reply) {
                    op.requestMessageId = reply.requestMessageId;
                    op.phase = "submitted";
                    checkpoint(op, lease);
                    if (reply.resultMessageId) {
                        const result = page.locator(`${MESSAGE}[data-message-id="${reply.resultMessageId}"]`);
                        if (await result.locator(BLOCK).count() !== 1) throw new Error("高清结果不唯一");
                        await result.locator(BLOCK).click();
                        const video = result.locator('video');
                        await video.waitFor();
                        await video.evaluate(v => v.readyState >= 1 ? undefined : new Promise(resolve => v.addEventListener('loadedmetadata', resolve, { once: true })));
                        const media = await video.evaluate(v => ({ url: v.currentSrc || v.src, width: v.videoWidth, height: v.videoHeight }));
                        const option = UPGRADE_OPTIONS.find(o => o.value === op.quality);
                        if (!videoIdentity(media.url) || videoIdentity(media.url) === videoIdentity(op.source.mediaUrl) || videoIdentity(media.url) === videoIdentity(op.original.url) || Math.min(media.width, media.height) < option.height || Math.min(media.width, media.height) <= Math.min(op.original.width, op.original.height)) throw new Error("回传视频并非所选高清结果，已拒绝");
                        const response = await page.context().request.get(media.url, { timeout: 240000 });
                        if (!response.ok()) throw new Error("高清结果下载失败");
                        const bytes = await response.body();
                        if (timedOut) throw new Error(timeoutMessage);
                        const digest = hash(bytes);
                        if (digest === op.source.sha256) throw new Error("下载结果与原视频相同，已拒绝");
                        const output = path.join(dir, `${op.id}.mp4`);
                        fs.writeFileSync(`${output}.part`, bytes);
                        const dimensions = videoDimensions(output + ".part");
                        if (!dimensions || Math.min(dimensions.width, dimensions.height) < option.height) throw new Error("下载文件清晰度校验失败");
                        await authorizeExecution(op,"upgrade-deliver",lease);
                        fs.renameSync(`${output}.part`, output);
                        op.result = { path: output, sha256: digest, bytes: bytes.length, ...dimensions, messageId: reply.resultMessageId };
                        op.status = "succeeded";
                        op.phase = "complete";
                        checkpoint(op, lease);
                        release(op.source, op.id);
                        return;
                    }
                }
                await page.waitForTimeout(4000);
            }
            throw new Error("升级等待已达20分钟；结果待核对，恢复仅查询原会话，不会重新提交");
        } catch (error) {
            await authorizeExecution(op,"upgrade-fail",lease).catch(() => {});
            op.status = "paused";
            op.error = timedOut ? timeoutMessage : error.message;
            checkpoint(op, lease);
        } finally { clearTimeout(timer); await session?.close(); fs.unlinkSync(worker); }
    }
    function start(op, lease) {
        if (active.has(op.id) || op.status === 'succeeded') return;
        active.set(op.id, op.source.accountId);
        void execute(op, lease).catch(error => console.error('升级任务持久化失败：', error.message)).finally(() => active.delete(op.id));
    }
    return {
        isActive(id) {
            return active.has(id);
        },
        hasActiveAccount(accountId) {
            return [...active.values(), ...probes.values()].includes(accountId);
        },
        async options(input) {
            const source = sourceFor(input);
            const id = `probe-${process.pid}-${randomUUID()}`;
            claim(source, id);
            probes.set(id, source.accountId);
            let session;
            try { session = await open(source); await target(session.page, source); return await options(session.page); }
            finally { await session?.close(); probes.delete(id); release(source, id); }
        },
        childIdFor(input) {
            return hash(`${sourceFor(input).assetId}:${input.quality}`);
        },
        create(input, lease) {
            const source = sourceFor(input);
            if (!UPGRADE_OPTIONS.some(o => o.value === input.quality)) throw new Error("无效清晰度");
            const id = hash(`${source.assetId}:${input.quality}`);
            const file = fileOf(id);
            const op = { version: 1, id, source, quality: input.quality, status: "running", phase: "prepared", baseline: [] };
            try { fs.writeFileSync(file, JSON.stringify(encode(op, lease), null, 2), { flag: 'wx', mode: 0o600, flush: true }); }
            catch (error) { if (error.code === 'EEXIST') return this.get(id); throw error; }
            try { claim(source, id); }
            catch (error) { fs.unlinkSync(file); throw error; }
            localAdmissions.set(id, { source, lease, canSubmit: true });
            start(op, lease);
            return op;
        },
        get(id, authority) {
            const local = localAdmissions.get(id);
            const lease = authority ?? local?.lease;
            const unavailable = () => Object.assign(new Error("升级任务归属待核实"), { status: 404 });
            if (!local && !(verifyCheckpoint && lease)) throw unavailable();
            let stored;
            try { stored = read(fileOf(id)); }
            catch (error) {
                if (error.code === "ENOENT") throw unavailable();
                throw error;
            }
            const op = verifyCheckpoint ? verifyCheckpoint(lease, stored) : stored;
            if (!op || (verifyCheckpoint && op.source?.jobId !== lease.taskId)) throw unavailable();
            if (local && (op.source?.jobId !== local.source.jobId || op.source?.accountId !== local.source.accountId ||
                op.source?.assetId !== local.source.assetId)) throw new Error("升级来源与当前任务不一致");
            if (op.version !== 1 || op.id !== id || !op.source?.assetId || hash(`${op.source.assetId}:${op.quality}`) !== id ||
                !Array.isArray(op.baseline) || !['prepared', 'submitting', 'submitted', 'complete'].includes(op.phase) ||
                !['running', 'paused', 'succeeded'].includes(op.status)) throw new Error("升级任务记录损坏，禁止覆盖");
            if (op.status === "succeeded") {
                if (op.phase !== "complete" || !op.result || !/^[a-f0-9]{64}$/.test(op.result.sha256)) throw unavailable();
                op.result.path = path.join(dir, `${id}.mp4`);
            }
            if (op.status === 'running' && !active.has(id)) return { ...op, status: 'paused', error: 'Bridge已重启，请恢复查询；不会重新提交' };
            return op;
        },
        resume(id, lease) {
            const op = this.get(id, lease);
            if (op.phase === "prepared" && !localAdmissions.get(id)?.canSubmit) {
                throw Object.assign(new Error("任务未核实提交意图，禁止恢复提交"), { status: 409 });
            }
            if (op.status !== 'succeeded') { op.status = 'running'; op.error = null; }
            // prepared 尚未写提交意图，可在用户显式恢复后重新校验；submitting 之后只查询。
            start(op, lease);
            return op;
        },
    };
}
