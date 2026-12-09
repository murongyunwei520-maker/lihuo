// 豆包生成执行器：真正把「模型 / 比例 / 时长 / 素材」应用到豆包页面，再提交并等产物。
// 与 dbb ask 的区别：dbb 只能发 prompt，这里会先点选面板上的模型与参数。
//
// 用法：node run-doubao.mjs <stateDir> <jobSpec.json>
// 输出：一行 {"type":"result",...} 作为最终结果；过程中写 {"type":"progress","message":...}
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { captureVideoSource, doubaoConversationId } from "./lib/video-source.mjs";
import { launchBackgroundTask } from "./lib/doubao-context.mjs";

const [stateDirArg, specFileArg] = process.argv.slice(2);
const stateDir = path.resolve(stateDirArg);
const spec = JSON.parse(fs.readFileSync(path.resolve(specFileArg), "utf8"));
process.env.DBB_STATE_DIR = stateDir;

let sequence = 0;
async function confirmTaskLease() {
    if (!process.connected) throw Error("任务控制面已断开");
    const id = ++sequence;
    await new Promise((resolve,reject) => {
        const onDisconnect = () => done(false);
        const onMessage = message => { if (message?.type === "task-verified" && message.id === id) done(message.ok === true); };
        function done(ok) {
            process.off("disconnect",onDisconnect);
            process.off("message",onMessage);
            if (ok) resolve(); else reject(Error("任务授权已失效"));
        }
        process.on("disconnect",onDisconnect);
        process.on("message",onMessage);
        process.send({type:"verify-task",id},error => { if (error) done(false); });
    });
}

const dbbRoot = path.resolve(import.meta.dirname, "..", "vendor", "doubao-brain", "dbb");
const { depsEntry, findBrowser } = await import(pathToFileURL(path.join(dbbRoot, "src", "browser.mjs")).href);
const site = await import(pathToFileURL(path.join(dbbRoot, "src", "site.mjs")).href);
const found = findBrowser();
const pw = await import(pathToFileURL(depsEntry()).href);
const chromium = (pw.default ?? pw).chromium;

const emit = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
const progress = (message) => emit({ type: "progress", message: String(message).slice(0, 300) });

// 每个任务一个下载目录：并发跑时文件名只带时间戳+序号，共用目录会互相覆盖
const jobId = path.basename(path.resolve(specFileArg), ".json");
const SITE_URL = spec.siteUrl || "https://www.doubao.com/chat/";
const SITE_REFERER = spec.referer || "https://www.doubao.com/";
// 站点能力栏文案（豆包/Dola 可能不同），执行器只按这个标签去点
const SITE_CAPABILITY = spec.siteCapability || spec.capability;
// 站点文案会改版：2026-11 起豆包把「图像生成」改叫「图片生成」。
// 所有能力文案比较先归一化，避免等一个永远不会出现的入口。
const normalizeCap = (text) => String(text || "").replace(/图片/g, "图像").replace(/\s+/g, "").trim();
// 文案里用站点名，别再对 Dola 说「豆包」
const SITE_NAME = spec.siteName || (/(?:^|\.)dola\.com$/i.test(new URL(SITE_URL).hostname) ? "Dola" : "豆包");
const recoveryFile = path.resolve(specFileArg) + ".recovery";
const recoverable = spec.provider === "doubao" && ["image", "video"].includes(spec.expectedArtifactKind);
const autoConfirmVideo = recoverable && spec.expectedArtifactKind === "video";
const confirmationFile = recoveryFile + ".confirm-intent";
const confirmationText = "确认，开始生成";
const downloadsDir = path.join(stateDir, "downloads", "manual", jobId);
fs.mkdirSync(downloadsDir, { recursive: true });

async function clickText(page, text, options = {}) {
    const box = await page.evaluate(({ label, bottomOnly }) => {
        const viewportH = window.innerHeight;
        const el = [...document.querySelectorAll("button, [role='button'], [role='tab'], [role='option'], [role='menuitem'], div, span")].find((node) => {
            const t = (node.innerText || "").trim().replace(/\s+/g, " ");
            if (t !== label) return false;
            const rect = node.getBoundingClientRect();
            if (rect.width < 10 || rect.height < 8) return false;
            if (bottomOnly && rect.y < viewportH * 0.55) return false;
            return true;
        });
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    }, { label: text, bottomOnly: options.bottomOnly !== false });
    if (!box) return false;
    await page.mouse.click(box.x, box.y);
    await page.waitForTimeout(options.wait ?? 1200);
    return true;
}

async function openMenuByPrefix(page, prefix) {
    const box = await page.evaluate((p) => {
        const viewportH = window.innerHeight;
        const el = [...document.querySelectorAll("button, [role='button'], [class*='cursor-pointer']")].find((node) => {
            const t = (node.innerText || "").trim().replace(/\s+/g, " ");
            const rect = node.getBoundingClientRect();
            return t.startsWith(p) && rect.width > 40 && rect.height > 16 && rect.y > viewportH * 0.55;
        });
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    }, prefix);
    if (!box) return false;
    await page.mouse.click(box.x, box.y);
    await page.waitForTimeout(1200);
    return true;
}

/** 打开模型下拉：触发按钮可能显示「模型 …」也可能只显示当前模型名（Seedream / Seedance / Dreamina）。 */
async function openModelMenu(page) {
    const box = await page.evaluate(() => {
        const vh = window.innerHeight;
        const cands = [...document.querySelectorAll("button, [role='button'], [class*='cursor-pointer']")]
            .map((node) => ({ text: (node.innerText || "").trim().replace(/\s+/g, " "), rect: node.getBoundingClientRect() }))
            .filter((item) => item.rect.width >= 40 && item.rect.height >= 16 && item.rect.y > vh * 0.4);
        // 取最靠下的匹配项（输入区在底部；侧边栏的会话标题不会匹配这些关键词）
        const hit = cands
            .sort((a, b) => b.rect.y - a.rect.y)
            .find((item) => /^模型/.test(item.text) || /(Seedream|Seedance|Dreamina|豆包|Dola)/i.test(item.text));
        if (!hit) return null;
        return { x: Math.round(hit.rect.x + hit.rect.width / 2), y: Math.round(hit.rect.y + hit.rect.height / 2), text: hit.text };
    });
    if (!box) return null;
    await page.mouse.click(box.x, box.y);
    await page.waitForTimeout(1200);
    return box.text;
}

/**
 * 在弹层里点选一项（模型名 / 比例）。
 * 精确文案优先，允许选项文案带后缀（豆包有时在模型名后面挂「推荐 / 新」字样）；
 * 点不到时把弹层里看得见的短文本带回去，方便判断是改版还是没打开。
 */
async function pickOption(page, label) {
    const result = await page.evaluate((target) => {
        const viewportH = window.innerHeight;
        const nodes = [...document.querySelectorAll("button, [role='menuitem'], [role='option'], [role='radio'], div, span")];
        // 比例按钮形如「9:16」，在屏幕下半部；排除输入区触发器本身
        const items = nodes
            .map((node) => {
                const text = (node.innerText || "").trim().replace(/\s+/g, " ");
                const rect = node.getBoundingClientRect();
                return { node, text, rect };
            })
            .filter((item) => item.rect.width > 12 && item.rect.height > 10 && item.rect.y > viewportH * 0.25);
        const exact = items.filter((item) => item.text === target);
        // 前缀命中要卡词边界：「Seedance 2.5」不能匹配到「Seedance 2.5 Flash」（那是另一个模型），
        // 所以 target 后面紧跟的字符必须是空格/中文/符号，不能是字母数字。
        const boundary = items.filter((item) => item.text.length > target.length && item.text.startsWith(target) && !/[A-Za-z0-9]/.test(item.text[target.length] || " "));
        // 面板文案可能比请求名长（带后缀说明），也可能短（别的站点少一个 Pro/后缀）：都算命中
        const extended = items.filter((item) => item.text.length > target.length && item.text.startsWith(target) && !boundary.includes(item));
        const family = items.filter((item) => item.text.length >= 6 && target.startsWith(item.text));
        const hits = [...exact, ...boundary, ...extended, ...family];
        if (!hits.length) {
            const nearby = items.filter((item) => item.text.length > 1 && item.text.length < 24).map((item) => item.text);
            return { box: null, options: [...new Set(nearby)].slice(0, 12) };
        }
        const rank = (item) => (item.text === target ? 0 : boundary.includes(item) ? 1 : item.text.startsWith(target) ? 2 : 3);
        // 完全一致的最优先；词边界命中里取文案最短的（「Seedance 2.5 升级」而不是「Seedance 2.5 Flash 升级」）；
        // 同一档里再取面积最小的，最贴近叶子节点
        hits.sort((a, b) => rank(a) - rank(b) || a.text.length - b.text.length || a.rect.width * a.rect.height - b.rect.width * b.rect.height);
        const { rect, text } = hits[0];
        return { box: { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }, text, options: [] };
    }, label);
    if (!result?.box) return { ok: false, options: result?.options || [] };
    await page.mouse.click(result.box.x, result.box.y);
    await page.waitForTimeout(900);
    return { ok: true, text: result.text };
}

/** 给下载加个硬超时：CDN 卡住时不能让整个轮询停在这里（豆包/Dola 的签名地址偶尔会这样）。 */
/**
 * 读 mp4 的视频编码。不同站点给的编码不一样：豆包是 H.264（avc1），
 * Dola 的成片是 HEVC（hvc1）——Chrome / Edge 没装 HEVC 解码器时**只能解出时长、画面全黑**。
 */
function videoCodecOf(file) {
    try {
        const buf = fs.readFileSync(file);
        // 一条轨道一个 stsd：音频轨（mp4a）通常排在前面，所以要把所有 stsd 都看一遍，
        // 只认视频轨的编码，不能拿第一个就下结论。
        const codecs = [];
        let index = buf.indexOf("stsd");
        while (index > 0) {
            const entry = index + 4 + 8;
            codecs.push(buf.toString("ascii", entry + 4, entry + 8));
            index = buf.indexOf("stsd", index + 4);
        }
        if (codecs.some((fourcc) => fourcc === "hvc1" || fourcc === "hev1")) return "hevc";
        if (codecs.some((fourcc) => fourcc === "avc1" || fourcc === "avc3")) return "h264";
        if (codecs.some((fourcc) => fourcc === "av01")) return "av1";
        return codecs[0] || "unknown";
    } catch {
        return "unknown";
    }
}

/** 找可用的 ffmpeg：项目自带 > 环境变量 FFMPEG_PATH > PATH。 */
function findFfmpeg() {
    // 自带的那份（vendor/ffmpeg/ffmpeg.exe）优先：不要求用户自己装，也不依赖 PATH
    const bundled = path.resolve(import.meta.dirname, "..", "vendor", "ffmpeg", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
    if (fs.existsSync(bundled)) return bundled;
    const explicit = process.env.FFMPEG_PATH;
    if (explicit && fs.existsSync(explicit)) return explicit;
    const names = process.platform === "win32" ? ["ffmpeg.exe", "ffmpeg"] : ["ffmpeg"];
    for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
        for (const name of names) {
            const candidate = path.join(dir, name);
            try {
                if (fs.statSync(candidate).isFile()) return candidate;
            } catch {
                /* 继续找 */
            }
        }
    }
    return "";
}

/** HEVC 的 mp4 在浏览器里解不了（黑屏）：有 ffmpeg 就转成 H.264，没有就如实告诉上层。 */
function ensurePlayableVideo(file) {
    const codec = videoCodecOf(file);
    if (codec !== "hevc") return { file, codec, note: "ok" };
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) return { file, codec, note: "hevc-no-ffmpeg" };
    const output = `${file.replace(/\.mp4$/i, "")}-h264.mp4`;
    const result = spawnSync(
        ffmpeg,
        ["-y", "-loglevel", "error", "-i", file, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", output],
        { windowsHide: true, timeout: 240000 },
    );
    if (result.status !== 0 || !fs.existsSync(output)) {
        try {
            fs.rmSync(output, { force: true });
        } catch {
            /* ignore */
        }
        return { file, codec, note: "hevc-transcode-failed" };
    }
    rmQuiet(file);
    return { file: output, codec: "h264", note: "transcoded" };
}

/** 删临时文件：失败就忽略，绝不能因为「删不掉」把任务判失败。 */
function rmQuiet(file) {
    try {
        fs.rmSync(file, { force: true });
    } catch {
        /* 沙箱可能拦截批量删除，留着不影响结果 */
    }
}

function withTimeout(promise, ms, fallback) {
    let timer;
    return Promise.race([promise, new Promise(resolve => { timer = setTimeout(() => resolve(fallback), ms); })])
        .finally(() => clearTimeout(timer));
}

/**
 * 读图片真实像素（PNG / JPEG / WebP）。
 * 生成图给的是 CDN 的缩略版本（384x216 之类），必须按真实宽度判断，
 * 否则画布节点上挂的就是一张糊图——文件大小恰好过 100KB，光看字节数根本拦不住。
 */
function imageSizeOf(file) {
    let buf;
    try {
        buf = fs.readFileSync(file);
    } catch {
        return null;
    }
    if (buf.length < 24) return null;
    // PNG: \x89PNG....IHDR 宽高在 16..24
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    // JPEG: 扫 SOFn 段
    if (buf[0] === 0xff && buf[1] === 0xd8) {
        let offset = 2;
        while (offset + 9 < buf.length) {
            if (buf[offset] !== 0xff) {
                offset += 1;
                continue;
            }
            const marker = buf[offset + 1];
            const length = buf.readUInt16BE(offset + 2);
            if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5) };
            }
            offset += 2 + (length || 2);
        }
    }
    // WebP (VP8 / VP8L / VP8X)
    if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
        const kind = buf.toString("ascii", 12, 16);
        if (kind === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
        if (kind === "VP8L") {
            const bits = buf.readUInt32LE(21);
            return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
        }
        if (kind === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    return null;
}

/**
 * 把 CDN 的缩略模板地址还原成原图地址。
 * 字节系图片地址形如 .../<hash>.png~tplv-a9rns2rl98-image-qvalue.png?lk3s=...
 * 「~tplv-」后面那段是模板（决定尺寸/质量），去掉就是原图；签名参数保留仍然有效。
 */
function originalImageUrl(url) {
    // CDN 签名与完整地址绑定，更改路径或模板会使签名失效。
    if (url.includes("?") || /^https?:\/\/[^/]*-sign\./i.test(url)) return "";
    const cut = url.indexOf("~tplv-");
    if (cut < 0) return "";
    const head = url.slice(0, cut);
    return head;
}

function capturedImageUrls(body) {
    const text = body.replace(/\\u0026/gi, "&").replace(/\\\//g, "/");
    return [...text.matchAll(/https?:\/\/[^"'<>\s\\]+/gi)].map(match => match[0]).filter(value => {
        if (!URL.canParse(value)) return false;
        return /\.(?:png|jpe?g|webp)(?:~tplv-[^/]*)?$/i.test(new URL(value).pathname);
    });
}

/** 设置时长：优先用滑杆的 range 输入，退化为按轨道位置点击。 */
async function setDuration(page, seconds) {
    const slider = await page.evaluate((value) => {
        const box = [...document.querySelectorAll("div")].find((el) => {
            const t = el.innerText || "";
            const r = el.getBoundingClientRect();
            return t.includes("时长") && t.includes("s") && r.width > 200 && r.height > 80;
        });
        if (!box) return null;
        const input = box.querySelector('input[type="range"]');
        if (input) {
            const rect = input.getBoundingClientRect();
            return { kind: "input", x: Math.round(rect.x), y: Math.round(rect.y + rect.height / 2), width: Math.round(rect.width), min: Number(input.min || 4), max: Number(input.max || 15), value };
        }
        // 退化：找轨道（细长元素），按比例点击
        const track = [...box.querySelectorAll("div")].find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 150 && r.height < 24 && r.height > 2;
        });
        if (!track) return null;
        const rect = track.getBoundingClientRect();
        return { kind: "track", x: Math.round(rect.x), y: Math.round(rect.y + rect.height / 2), width: Math.round(rect.width), min: 4, max: 15, value };
    }, seconds);
    if (!slider) return false;
    const ratio = Math.min(1, Math.max(0, (seconds - slider.min) / Math.max(1, slider.max - slider.min)));
    await page.mouse.click(slider.x + Math.round(slider.width * ratio), slider.y);
    await page.waitForTimeout(600);
    return true;
}

/** 设置清晰度（720p / 1080p）：面板上通常是一排胶囊，点同文案的即可；已经选中就不动。 */
async function setResolution(page, value) {
    const label = /^\d+p$/i.test(String(value)) ? String(value) : `${value}p`;
    const already = await page
        .evaluate((text) => {
            const panel = [...document.querySelectorAll("div")].find((el) => {
                const t = el.innerText || "";
                const r = el.getBoundingClientRect();
                return /清晰度|分辨率|resolution/i.test(t) && r.width > 200 && r.height > 60;
            });
            return !!panel && new RegExp(text, "i").test(panel.innerText || "");
        }, label)
        .catch(() => false);
    if (already) return true;
    const box = await page
        .evaluate((text) => {
            const hits = [...document.querySelectorAll("button,[role=button],[class*='cursor-pointer'],div,span")]
                .filter((el) => (el.innerText || "").trim() === text)
                .map((el) => {
                    const r = el.getBoundingClientRect();
                    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), area: r.width * r.height };
                })
                .filter((item) => item.area > 0);
            hits.sort((a, b) => a.area - b.area);
            return hits[0] || null;
        }, label)
        .catch(() => null);
    if (!box) return false;
    await page.mouse.click(box.x, box.y);
    await page.waitForTimeout(600);
    return true;
}

/** 把光标点进输入框。新版豆包（2026-11 的技能栏）不聚焦输入框时点技能胶囊是空操作，
 *  必须先聚焦再点，否则「切能力没反应」——这正是画布发任务却跑成普通对话的原因。 */
async function focusComposer(page) {
    const box = await page
        .evaluate(() => {
            const el = document.querySelector('[contenteditable="true"], textarea');
            if (!el || !el.getClientRects().length) return null;
            const rect = el.getBoundingClientRect();
            if (rect.width < 40 || rect.height < 10) return null;
            return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
        })
        .catch(() => null);
    if (!box) return false;
    await page.mouse.click(box.x, box.y).catch(() => undefined);
    await page.waitForTimeout(400);
    return true;
}

/** 点击能力栏上的「视频生成 / 图像生成」等入口，返回点到的坐标（点不到返回 null）。 */
async function clickCapability(page, capability, options = {}) {
    if (spec.provider === "doubao" && /^(图像生成|视频生成)$/.test(normalizeCap(capability))) {
        const label = normalizeCap(capability) === "视频生成" ? /^视频生成$/ : /^(图像生成|图片生成)$/;
        const entry = page.getByText(label).filter({ visible: true });
        if (await entry.count() === 1) {
            try {
                await entry.click({ timeout: 5000 });
            } catch (error) {
                if (error.name !== "TimeoutError" || !await page.locator('[data-slot="dialog-overlay"][data-state="open"]').first().isVisible()) throw error;
                throw Object.assign(new Error("豆包弹窗挡住了生成入口，本次提示词未提交。请在账号池打开原账号窗口查看"), { code: "POPUP_BLOCKING" });
            }
            return null;
        }
    }
    // 先聚焦输入框：不聚焦时新版技能栏的胶囊点击会被吞掉（实测点 4 次都没反应）
    if (options.focus !== false) await focusComposer(page);
    const box = await page
        .evaluate((label) => {
            const norm = (text) => String(text || "").replace(/图片/g, "图像").replace(/\s+/g, "").trim();
            const target = norm(label);
            const hits = [...document.querySelectorAll("button,[role=button],[class*='cursor-pointer']")]
                .filter((el) => norm(el.innerText) === target)
                .map((el) => {
                    const rect = el.getBoundingClientRect();
                    return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2), area: rect.width * rect.height };
                })
                .filter((item) => Number.isFinite(item.x) && Number.isFinite(item.y) && item.area > 0);
            // 取面积最小的那颗：同一文案在外层容器上也会命中
            hits.sort((a, b) => a.area - b.area);
            if (hits[0]) return hits[0];
            // 站点可能是英文界面（Dola）：按关键词兜底
            const alias = /视频|video/i.test(label) ? /视频|video/i : /图像|图片|image|picture|photo/i.test(label) ? /图像|图片|image|picture|photo/i : /对话|chat/i;
            const fallback = [...document.querySelectorAll("button,[role=button],[class*='cursor-pointer']")]
                .filter((el) => alias.test((el.innerText || "").trim()))
                .map((el) => {
                    const rect = el.getBoundingClientRect();
                    return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2), area: rect.width * rect.height };
                })
                .filter((item) => item.area > 0);
            fallback.sort((a, b) => a.area - b.area);
            return fallback[0] || null;
        }, capability)
        .catch(() => null);
    if (!box) return null;
    await page.mouse.click(box.x, box.y);
    return box;
}

/**
 * 生成面板是否已经出现。两代 UI 都要认：
 *  1) 旧版：输入区上方有「模型 / 比例 / 时长」这类参数控件；
 *  2) 新版（2026-11 技能栏）：技能胶囊直接排在输入框里，点「图像生成 / 视频生成」后
 *     胶囊行就地收起、只剩一个模式胶囊（输入框提示语变成「描述你想要的图片」）。
 *     新版没有「模型」控件，只认参数控件会导致永远判「没进面板」，最后把提示词发到普通对话里。
 */
async function hasGenerationPanel(page, capability) {
    const target = capability || SITE_CAPABILITY;
    return page
        .evaluate((label) => {
            const vh = window.innerHeight;
            const vw = window.innerWidth;
            const nodes = [...document.querySelectorAll("button,[role=button],[class*='cursor-pointer'],div,span")];
            // 1) 旧版参数控件
            const hasParams = nodes.some((el) => {
                const text = (el.innerText || "").trim().replace(/\s+/g, " ");
                const rect = el.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0 || rect.y < vh * 0.35 || rect.x < vw * 0.2) return false;
                return /^模型|^model/i.test(text) || /^比例|^ratio|^aspect/i.test(text) || /^(自动|auto|\d+:\d+)\s*·/i.test(text) || /·\s*\d+\s*s$/i.test(text);
            });
            if (hasParams) return true;
            // 2) 新版模式胶囊：底部出现与能力同名的胶囊，且技能栏（PPT 生成 / 帮我写作…）已收起
            const bottomish = (rect) => rect.width > 20 && rect.height > 10 && rect.y > vh * 0.55 && rect.x > vw * 0.2;
            const norm = (text) => String(text || "").replace(/图片/g, "图像").replace(/\s+/g, "").trim();
            const want = norm(label);
            if ([...document.querySelectorAll('[data-testid="skill_input_exit_button"]')].some(el =>
                el.getClientRects().length && norm(el.innerText) === want)) return true;
            const chip = nodes.some((el) => norm(el.innerText) === want && bottomish(el.getBoundingClientRect()));
            if (!chip) return false;
            const skillBar = nodes.some(
                (el) => /^(PPT 生成|帮我写作|录音转写|AI 表格|更多技能)$/.test((el.innerText || "").trim()) && bottomish(el.getBoundingClientRect()),
            );
            return !skillBar;
        }, target)
        .catch(() => false);
}

/** 对话输入框是否就绪（且没有停在「描述你想要的图片 / 视频」这种生成模式里）。 */
async function hasChatComposer(page) {
    return page
        .evaluate(() => {
            const el = document.querySelector('[contenteditable="true"], textarea');
            if (!el || !el.getClientRects().length) return false;
            return !/描述你想要的(图片|视频)|describe the (image|video)/i.test(document.body.innerText || "");
        })
        .catch(() => false);
}

// 两个站点的「回答」容器类名不一样：豆包是 inner-item，Dola 是 data-testid=message-block-container。
// 统一用这套选择器扫描，避免只认一边——Dola 的视频就是这样一直只看到播放器外壳、扫不到 <video>。
const ANSWER_SELECTOR = '[class*="inner-item"], [data-testid="message-block-container"]';
const ANSWER_HINT = "[data-testid='message_content'], [class*='message-action-bar'], [class*='video-player'], [class*='block-video'], div.grid, [class*='suggest-message']";
// 还在排队/正在生成的回答不算「成片」
const PENDING_ANSWER_RE = /预计等待|生成好后|我将为你生成|正在生成|排队中|estimated|generating|i will (create|generate)|will send it/i;
const MIN_IMAGE_WIDTH = 768;
// 明确拒绝 / 没法生成的说法。注意「消耗每日免费额度」那句是排队消息，不能算拒绝。
const REFUSAL_RE = /升级正式订阅|体验套餐不可用|不可用于创作|次数已用完|额度不足|(生成|创作)(失败|出错)|无法生成|内容不符合|出了点问题|请稍后重试|稍后再试|服务(器)?(异常|繁忙)|系统繁忙|网络异常|upgrade|subscription (is )?required|quota|not available in your (plan|region)|failed to generate|something went wrong|try again later|please try again|server (is )?busy/i;
// 额度/订阅用尽这一类「不是内容问题」的拒绝：命中就把账号标成额度不足，并立刻结束任务。
const QUOTA_RE = /额度|配额|订阅|会员|套餐|升级|余额不足|credit|quota|subscription|upgrade|out of (credits|quota)|(reached|hit) (your|the) (daily )?limit|limit (has been )?reached|insufficient/i;
// 额度用完的**强特征**：Dola 说的是「今日视频生成免费数量用完了…开通 Dola 会员」，
// 一个「额度/配额」字都没有，只靠 QUOTA_RE 永远认不出来 → 一直等到 15 分钟超时。
const QUOTA_STRONG_RE = /(免费|每日|今日|当天|体验|试用)[^。！\n]{0,10}(数量|额度|次数|配额|生成)[^。！\n]{0,10}(用完|用尽|用光|不足|上限|限制)|(数量|额度|次数|配额|余额)[^。！\n]{0,6}(已用完|用完了|用尽|用光|不足)|开通[^。！\n]{0,8}(会员|订阅|套餐)|升级[^。！\n]{0,8}(会员|订阅|套餐)|out of (free )?(credits?|quota|generations?)|(credits?|quota)\s*(is\s*)?(used up|exhausted|reached)|reached (your|the) (daily |free )*(limit|cap)|free (video|image|generation)s? (are )?(used up|run out)/i;
// 弹层类提示额外要求「明确的拒绝语气」：避免把侧栏/横幅里「升级会员」这类营销文案当成生成失败
const DENIAL_RE = /不可用|无法|不能|不足|用完|用尽|达上限|已用完|exceeded|out of|reached|insufficient|required|unavailable|not available|upgrade to continue|limit/i;

/**
 * 扫描回答区，统一给所有调用方用：
 * 返回新增回答条数、最新一条成片回答的正文 / 视频 / 图片，以及「有播放器但还没挂 video」时的点击坐标。
 * 只取最外层容器，避免同一个回答被内外层算两次。
 */
async function scanAnswers(page, { fresh = false, pending = "", probePlayer = false, anchorNeedle = "", strictAnchor = false, fullText = false } = {}) {
    return page
        .evaluate(
            ({ selector, hint, onlyFresh, pendingSrc, needPlayer, seenSigs, seenCount, anchor, strictAnchor, fullText, minImageWidth }) => {
                const visible = (el) => !!el && el.getClientRects().length > 0;
                // 侧栏会话列表也带 inner-item，不能当成回答
                // 用户自己发的那条也用同一套容器：它不是回答，绝不能拿它的文字判断「额度不足 / 已生成」
                const isAnswer = (el) => {
                    if (el.matches('[data-testid="send_message"],[data-send-message-boundary]') || el.querySelector("[data-send-message-boundary]")) return false;
                    const role = el.getAttribute("data-message-role") || el.querySelector("[data-message-role]")?.getAttribute("data-message-role") || "";
                    return !role || role === "assistant";
                };
                const sigOf = (el) => `${(el.innerText || "").trim().replace(/\s+/g, " ").slice(0, 120)}|${el.querySelectorAll("img,video").length}`;
                const seen = new Set(seenSigs || []);
                const all = [...document.querySelectorAll(selector)].filter((el) => visible(el) && !!el.querySelector(hint) && !el.closest("aside, nav, header") && isAnswer(el));
                const answers = all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
                // 新回答 = 属性没被标记 且 不在发送前的指纹基线里（站点重渲染会丢属性，只看属性会误认旧回答）
                let freshOnes = onlyFresh ? answers.filter((el) => el.getAttribute("data-lihuo-seen") !== "1" && !seen.has(sigOf(el))) : answers;
                // 同样的提示词重跑时新旧回答可能完全一致：条数比基线多就把多出来的当新的
                if (onlyFresh && !freshOnes.length && answers.length > (seenCount || 0)) freshOnes = answers.slice(seenCount || 0);
                const pendingRe = new RegExp(pendingSrc || "$^", "i");
                // 成图出现后，豆包仍可能保留同一条消息开头的「我将为你生成」。
                const ready = freshOnes.filter(el => !pendingRe.test((el.innerText || "").replace(/\s+/g, " ")) ||
                    [...el.querySelectorAll("img")].some(img => img.complete && img.naturalWidth >= minImageWidth && /^https?:\/\//i.test(img.currentSrc || img.src)));
                // 按「上一条用户消息」归属回答：并发时两个任务可能被豆包塞进同一个对话，
                // 顺序常常是「提问A、提问B、回答A、回答B」——只取「提问之后的第一条回答」会拿到回答A。
                // 这里按文档顺序把提问和回答排成一列，回答归属于它前面最近的提问。
                let scope = null;
                if (anchor) {
                    const userNodes = [...document.querySelectorAll('[data-testid="send_message"],[data-message-role="user"],[data-testid="message_content"][data-send-message-boundary]')].filter(
                        (el) => !el.closest("aside, nav, header"),
                    );
                    const seq = [...userNodes.map((el) => ({ el, user: true })), ...answers.map((el) => ({ el, user: false }))];
                    seq.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
                    let owner = null;
                    const mine = [];
                    for (const item of seq) {
                        if (item.user) {
                            if (!strictAnchor || (item.el.innerText || "").trim() !== "确认，开始生成") owner = item.el;
                            continue;
                        }
                        if (owner && (owner.innerText || "").replace(/\s+/g, " ").includes(anchor)) mine.push(item.el);
                    }
                    scope = mine.filter(el => !strictAnchor || ready.includes(el)).at(-1) || null;
                }
                if (!scope && !strictAnchor) scope = ready[ready.length - 1] || null;
                const result = { total: answers.length, fresh: freshOnes.length, pending: freshOnes.length - ready.length, text: "", videos: [], images: [], playerBox: null, needScroll: false };
                if (!scope) return result;
                const body = fullText ? scope : scope.querySelector("[data-testid='message_content'] div.relative.grid, div.relative.grid") || scope;
                result.text = (body.innerText || "").trim();
                // 地址可能在 src，也可能挂载后才写进 currentSrc
                result.videos = [...scope.querySelectorAll("video")].map((video) => video.currentSrc || video.src || "").filter(Boolean);
                // 图片是**懒加载**的：没滚进视口时 <img> 只有一个 data:image/svg+xml 占位符，
                // 真地址要等滚到可见才写进 src / currentSrc（原来这里直接排掉 data:，等于永远拿不到图）。
                // 卡片上的 <img> 往往只是 384x216 的预览图：把 srcset / 外层链接也带上，
                // 由下载侧按「真实像素」挑最大的一张（否则画布拿到的是缩略图）。
                const details = [...scope.querySelectorAll("img")]
                    .map((img) => {
                        const src = img.currentSrc || img.src || "";
                        const srcset = (img.getAttribute("srcset") || "")
                            .split(",")
                            .map((part) => part.trim())
                            .filter(Boolean)
                            .map((part) => {
                                const [u, w] = part.split(/\s+/);
                                return { url: u || "", w: Number.parseInt(w || "0", 10) || 0 };
                            })
                            .sort((a, b) => b.w - a.w)[0]?.url || "";
                        const link = img.closest("a")?.getAttribute("href") || "";
                        return { url: src, srcset, link, w: img.naturalWidth || 0, h: img.naturalHeight || 0 };
                    })
                    .filter((item) => item.url && !item.url.startsWith("data:"));
                details.sort((a, b) => b.w * b.h - a.w * a.h);
                result.imageDetails = details;
                result.images = details.map((item) => item.url);
                // 占位符模式下把节点滚进视口，下一轮就能拿到真地址
                result.needScroll = !result.images.length && [...scope.querySelectorAll("img")].some((img) => (img.src || "").startsWith("data:"));
                if (needPlayer && !result.videos.length) {
                    const wrap = scope.querySelector("[class*='block-video'], [class*='video-player-wrapper'], [class*='video-player']");
                    if (wrap) {
                        wrap.scrollIntoView({ block: "center", behavior: "instant" });
                        const rect = wrap.getBoundingClientRect();
                        if (rect.width >= 40 && rect.height >= 20) result.playerBox = { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
                    }
                }
                return result;
            },
            { selector: ANSWER_SELECTOR, hint: ANSWER_HINT, onlyFresh: Boolean(fresh), pendingSrc: pending, needPlayer: Boolean(probePlayer), seenSigs: baselineSigs, seenCount: baselineCount, anchor: strictAnchor ? anchorNeedle : "", strictAnchor, fullText, minImageWidth: MIN_IMAGE_WIDTH },
        )
        .catch(() => ({ total: 0, fresh: 0, pending: 0, text: "", videos: [], images: [], playerBox: null }));
}

/** 发送后新出现的消息块文字（不要求有正文）：错误卡片就靠它识别。 */
/**
 * 并发归属校验：当前对话里，本次提示词之后不允许再出现别人的提问。
 * 豆包同账号的多个标签页有时会共享同一个会话（服务端会话不是每个标签页独立），
 * 两个任务互相把对方的消息顶到后面，最后都挑到「最新那条回答」——A 的节点拿到 B 的图。
 * 这里按「用户消息顺序」判断：找到自己的提示词，它后面只允许出现确认语，出现别的提问就算串台。
 */
async function conversationStillMine(page, needle) {
    if (!needle) return true;
    return page
        .evaluate((text) => {
            const users = [...document.querySelectorAll('[data-testid="send_message"],[data-message-role="user"]')]
                .filter((el) => !el.closest("aside, nav, header"))
                .map((el) => (el.innerText || "").replace(/\s+/g, " ").trim())
                .filter(Boolean);
            const index = users.findIndex((item) => item.includes(text));
            if (index < 0) return true; // 还没渲染出来，交给发送校验去判断
            return users.slice(index + 1).every((item) => /^确认|^开始生成|^继续/.test(item));
        }, needle)
        .catch(() => true);
}

async function freshMessageTexts(page, limit = 3) {
    return page
        .evaluate(
            ({ selector, max }) => {
                const visible = (el) => !!el && el.getClientRects().length > 0;
                return [...document.querySelectorAll(selector)]
                    .filter((el) => visible(el) && !el.closest("aside, nav, header"))
                    .filter((el) => el.getAttribute("data-testid") !== "send_message" && el.getAttribute("data-message-role") !== "user")
                    .filter((el) => el.getAttribute("data-lihuo-msg-seen") !== "1")
                    .slice(-max)
                    .map((el) => (el.innerText || "").replace(/\s+/g, " ").trim());
            },
            { selector: ANSWER_SELECTOR, max: limit },
        )
        .catch(() => []);
}

/** 读最后一条回答的正文（跳过时间戳和「猜你想问」）。 */
async function readAnswerText(page, onlyFresh = false) {
    return (await scanAnswers(page, { fresh: onlyFresh })).text;
}

/** 只取「发送之后新增的回答」里的产物地址。 */
async function answerArtifacts(page, onlyFresh = true, anchorNeedle = "", strictAnchor = false) {
    const scan = await scanAnswers(page, { fresh: onlyFresh, pending: PENDING_ANSWER_RE.source, anchorNeedle, strictAnchor });
    return { videos: scan.videos, images: scan.images, pendingAnswers: scan.pending };
}

/** 等能力入口渲染出来：站点慢的时候首屏可能 20~30 秒才出现（网络差更久）。 */
async function waitForCapability(page, label, timeoutMs = 90000) {
    const deadline = Date.now() + timeoutMs;
    let lastLog = 0;
    while (Date.now() < deadline) {
        const found = await page
            .evaluate((target) => {
                const visible = (el) => !!el && el.getClientRects().length > 0;
                const norm = (text) => String(text || "").replace(/图片/g, "图像").replace(/\s+/g, "").trim();
                return [...document.querySelectorAll("button,[role=button],[class*='cursor-pointer'],div,span")].some(
                    (el) => visible(el) && norm(el.innerText) === target,
                );
            }, normalizeCap(label))
            .catch(() => false);
        if (found) return true;
        if (Date.now() - lastLog > 15000) {
            lastLog = Date.now();
            progress(`等待「${label}」入口渲染…`);
        }
        await page.waitForTimeout(1500);
    }
    return false;
}

/** 轮询等面板就绪（参数控件加载比入口更慢）。 */
async function waitForPanel(page, check, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check(page).catch(() => false)) return true;
        await page.waitForTimeout(1500);
    }
    return false;
}

/** 数一下「这次新增的回答」有几条（判断请求有没有被受理）。 */
async function freshAnswerCount(page) {
    return (await scanAnswers(page, { fresh: true })).fresh;
}

// 发送前页面上已有的回答快照（指纹 + 条数）。
// 只靠 data-lihuo-seen 属性不可靠：站点是 React 渲染，发送后整条列表会重建，
// 旧回答的标记随之丢失 → 上一个任务的回答被当成这次的新回答（实测把上一张赛博朋克图
// 当成「森林小路」的结果回传了）。所以再加一道「内容指纹 + 条数」的基线。
let baselineSigs = [];
let baselineCount = 0;

/** 给「当前已经存在的回答」打标记，之后只认新增的那几条。 */
async function markAnswers(page) {
    const snapshot = await page
        .evaluate(
            ({ selector, hint }) => {
                const visible = (el) => !!el && el.getClientRects().length > 0;
                // 侧栏会话列表也带 inner-item，不能当成回答
                // 用户自己发的那条也用同一套容器：它不是回答，绝不能拿它的文字判断「额度不足 / 已生成」
                const isAnswer = (el) => {
                    if (el.getAttribute("data-testid") === "send_message") return false;
                    const role = el.getAttribute("data-message-role") || el.querySelector("[data-message-role]")?.getAttribute("data-message-role") || "";
                    return !role || role === "assistant";
                };
                const sigOf = (el) => `${(el.innerText || "").trim().replace(/\s+/g, " ").slice(0, 120)}|${el.querySelectorAll("img,video").length}`;
                // 所有消息块都记一笔：错误卡片（「出了点问题」）没有正文，不会被当成「回答」，
                // 但它同样是这次新出现的，得单独识别出来才能快速失败。
                [...document.querySelectorAll(selector)]
                    .filter((el) => visible(el) && !el.closest("aside, nav, header") && isAnswer(el))
                    .forEach((el) => el.setAttribute("data-lihuo-msg-seen", "1"));
                const all = [...document.querySelectorAll(selector)].filter((el) => visible(el) && !!el.querySelector(hint) && !el.closest("aside, nav, header") && isAnswer(el));
                const answers = all.filter((el) => !all.some((other) => other !== el && el.contains(other)));
                answers.forEach((el) => el.setAttribute("data-lihuo-seen", "1"));
                return { count: answers.length, sigs: answers.map(sigOf) };
            },
            { selector: ANSWER_SELECTOR, hint: ANSWER_HINT },
        )
        .catch(() => ({ count: 0, sigs: [] }));
    baselineCount = snapshot.count;
    baselineSigs = snapshot.sigs;
    return snapshot.count;
}

function classifyRefusal(text) {
    const clean = (text || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length > 400) return null;
    // 「预计等待…消耗每日免费额度」是排队消息，不能当拒绝
    if (PENDING_ANSWER_RE.test(clean)) return null;
    const strongQuota = QUOTA_STRONG_RE.test(clean);
    if (!strongQuota && !REFUSAL_RE.test(clean)) return null;
    return { text: clean, quota: strongQuota || QUOTA_RE.test(clean) };
}

/**
 * 检测「明确不能生成」的提示，返回 { text, quota } 或 null。
 * 除了回答正文，还要看页面上的弹层 / toast：Dola 的额度不足经常是弹窗或顶部提示，
 * 根本不进回答区，只读回答就会一直等到 15 分钟超时（用户看到的「一直在等待」）。
 */
async function detectRefusal(page, onlyFresh) {
    // 1) 最新一条成片回答
    const fromAnswer = classifyRefusal((await scanAnswers(page, { fresh: Boolean(onlyFresh), pending: PENDING_ANSWER_RE.source })).text);
    if (fromAnswer) return fromAnswer;

    // 1.5) 错误卡片（「出了点问题，请稍后重试」）没有正文，走单独的新消息块判断
    for (const text of await freshMessageTexts(page, 3)) {
        const hit = classifyRefusal(text);
        if (hit) return hit;
    }

    // 2) 弹层 / toast：只认「像提示框」的元素，且要在正文区（侧栏/顶栏的营销文案不算）
    const notices = await page
        .evaluate(() => {
            const visible = (el) => !!el && el.getClientRects().length > 0;
            const inChrome = (el) => Boolean(el.closest("aside, nav, header, [class*='sidebar'], [class*='Sidebar']"));
            const looksLikeNotice = (el) => {
                const rect = el.getBoundingClientRect();
                return rect.width >= 120 && rect.width <= 760 && rect.height >= 28 && rect.height <= 460;
            };
            return [...document.querySelectorAll("[role=dialog],[role=alert],[class*='toast'],[class*='Toast'],[class*='modal'],[class*='Modal'],[class*='notification'],[class*='notice']")]
                .filter((el) => visible(el) && !inChrome(el) && looksLikeNotice(el))
                .map((el) => (el.innerText || "").trim())
                .filter(Boolean);
        })
        .catch(() => []);
    for (const text of notices.reverse()) {
        const hit = classifyRefusal(text);
        if (hit && DENIAL_RE.test(hit.text)) return hit;
    }
    return null;
}

/** 暂停页面上所有视频：只为取地址，不要真在后台播起来。 */
async function pauseVideos(page) {
    await page.evaluate(() => document.querySelectorAll("video").forEach((video) => video.pause?.())).catch(() => undefined);
}

/**
 * 回答里的视频播放器必须**真实鼠标点一下**才会挂载（两个站点的 DOM .click() 都不响应），
 * 挂上之后地址才写进 video.currentSrc。已经挂上或还没出播放器时不动。
 */
async function mountAnswerPlayer(page, recoveryPrompt = "") {
    const { playerBox } = await scanAnswers(page, { fresh: true, pending: PENDING_ANSWER_RE.source, probePlayer: true, anchorNeedle: recoveryPrompt, strictAnchor: Boolean(recoveryPrompt) });
    if (!playerBox) return false;
    await page.mouse.click(playerBox.x, playerBox.y);
    await page.waitForTimeout(1500);
    return true;
}

/** 把最新回答滚进视口：图片懒加载，不滚到可见位置时 <img> 只有 svg 占位符。 */
async function revealAnswerMedia(page) {
    await page
        .evaluate(
            ({ selector, hint }) => {
                const visible = (el) => !!el && el.getClientRects().length > 0;
                const blocks = [...document.querySelectorAll(selector)].filter((el) => visible(el) && !!el.querySelector(hint) && !el.closest("aside, nav, header"));
                const last = blocks[blocks.length - 1];
                if (!last) return;
                const img = [...last.querySelectorAll("img")].find((item) => (item.src || "").startsWith("data:"));
                (img || last).scrollIntoView({ block: "center" });
            },
            { selector: ANSWER_SELECTOR, hint: ANSWER_HINT },
        )
        .catch(() => undefined);
}

/**
 * 拿一个标签页。并发时优先给任务开一个**独立上下文**：豆包是 SPA，同一窗口里的多个标签页
 * 共用一个浏览器会话和一份前端路由状态，两个任务同时点「新对话」会互相把对方顶到别的会话，
 * 产物跟着串台。独立上下文有自己的一份存储，会话互不影响，登录态从窗口的 cookie 继承。
 * 开不出来就退回窗口里新开标签页（老版本浏览器），行为与原来一致。
 */
async function acquirePage(ctx, cookieSnapshot = []) {
    // 只创建自己的标签页，不清理用户或其他任务的页面。
    let target = ctx;
    let pageCtx = null;
    if (typeof cdpBrowser?.newContext === "function") {
        try {
            const isolated = await cdpBrowser.newContext();
            if (cookieSnapshot.length) await isolated.addCookies(cookieSnapshot).catch(() => undefined);
            pageCtx = isolated;
            target = isolated;
            progress("[DOUBAO_BROWSER] 使用独立浏览器上下文执行（同账号并发互不干扰）");
        } catch (error) {
            progress(`[DOUBAO_BROWSER] 独立上下文创建失败，退回同一窗口内新标签页：${String(error?.message || error).slice(0, 80)}`);
            pageCtx = null;
            target = ctx;
        }
    }
    const created = await target.newPage().catch(async (error) => {
        // 独立上下文开页失败（浏览器拒绝/连接中断）：关掉它，改用窗口里直接新开标签页
        if (pageCtx) {
            await pageCtx.close().catch(() => undefined);
            pageCtx = null;
            progress(`[DOUBAO_BROWSER] 独立上下文无法开页，退回同一窗口：${String(error?.message || error).slice(0, 80)}`);
            return ctx.newPage();
        }
        throw error;
    });
    // 新标签页在后台时会被 Chrome 节流：豆包的能力入口是懒渲染的，页面一直"没画出来"，
    // 日志就停在「等待『图像生成』入口渲染…」直到 90 秒超时——用户看到的就是「只开了个窗口，什么都没发」。
    // 这里用 CDP 让页面自认为可见/有焦点，避免被当成后台页冻结（不抢用户视线，不 bringToFront）。
    let session = null;
    try {
        session = await target.newCDPSession(created);
        await session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        await session.send("Page.setWebLifecycleState", { state: "active" }).catch(() => undefined);
    } catch {
        /* 老版本 Chrome / 已断连时忽略：退化成原来的行为 */
    }
    // 独立上下文会在自己的新窗口里开页：把这个窗口挪到屏幕外。
    // 生成任务在后台静默跑，桌面不该弹出浏览器；用户点账号时 focusViewer 会把它挪回屏幕内。
    if (pageCtx && session) {
        try {
            const { windowId } = await session.send("Browser.getWindowForTarget");
            if (windowId) {
                await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal", left: -2400, top: -2400, width: 1440, height: 940 } });
            }
        } catch {
            /* 挪不动就算了，不影响任务本身 */
        }
    }
    await created.evaluate(() => { window.__lihuoBusy = true; window.__lihuoBusyAt = Date.now(); }).catch(() => undefined);
    return { page: created, created: true, pageCtx };
}

/* ---------------------- 离屏窗口被任务栏激活后回到桌面 ---------------------- */

/** 把这个页面所在的窗口挪回屏幕内。 */
async function pullWindowOnScreen(ctx, page) {
    try {
        const cdp = await ctx.newCDPSession(page);
        const win = await cdp.send("Browser.getWindowForTarget");
        if (win?.windowId) {
            const { bounds } = await cdp.send("Browser.getWindowBounds", { windowId: win.windowId });
            const left = bounds?.left ?? 0;
            const top = bounds?.top ?? 0;
            if (bounds?.windowState !== "normal" || left < -200 || top < -200) {
                await cdp.send("Browser.setWindowBounds", { windowId: win.windowId, bounds: { windowState: "normal", left: 60, top: 40, width: 1400, height: 900 } });
                progress("[DOUBAO_BROWSER] 用户从任务栏激活窗口，已挪回屏幕内");
            }
        }
        await cdp.detach().catch(() => undefined);
    } catch {
        /* 挪不动就算了，不影响任务 */
    }
}

/**
 * 任务窗口开在屏幕外，用户点任务栏的浏览器图标应该能看到它。
 * 页面被激活时会收到真实的 blur / focus（Playwright 默认开焦点模拟，收不到，这里关掉），
 * 页面里只打标记，node 侧轮询到再把窗口挪回屏幕内。
 * 必须在页面首次导航前挂：addInitScript 每次导航都会重新执行，站点整页跳转也不会丢。
 */
async function watchTaskbarActivate(ctx, page) {
    await page
        .addInitScript(() => {
            window.__lihuoPull = false;
            let blurred = false;
            window.addEventListener("blur", () => {
                blurred = true;
            });
            window.addEventListener("focus", () => {
                // 只在「先失焦、再被激活」时触发：开窗瞬间的自动聚焦不算用户点击
                if (blurred) window.__lihuoPull = true;
            });
        })
        .catch(() => undefined);
    let session = null;
    const keepRealFocusEvents = async () => {
        try {
            // Playwright 在导航后会把焦点模拟重新打开，每次轮询都重申一遍（幂等）
            if (!session) session = await ctx.newCDPSession(page);
            await session.send("Emulation.setFocusEmulationEnabled", { enabled: false });
        } catch {
            /* 关不掉就退化成「只能点账号」 */
        }
    };
    await keepRealFocusEvents();
    const timer = setInterval(async () => {
        if (page.isClosed()) return clearInterval(timer);
        await keepRealFocusEvents();
        const wanted = await page.evaluate(() => window.__lihuoPull === true).catch(() => false);
        if (!wanted) return;
        clearInterval(timer);
        await pullWindowOnScreen(ctx, page);
    }, 1500);
}

/* ---------------------- 会话独占（并发时各自一个对话） ----------------------
 * 豆包同账号并发最麻烦的一点：新标签页会恢复到「上次打开的对话」，两个任务先后点「新对话」
 * 还可能拿到同一个空会话。结果两个任务把提示词发进同一个对话，回答区里混着对方的图，
 * 最后两个节点回传同一张图（实测：白发任务和紫发任务拿到同一个 sha256）。
 * 这里用一把跨进程锁把「建会话」串起来，并给每个任务登记自己占用的会话 id，
 * 撞了 id 就再建一个；实在分不开就明确失败，绝不回传别人的产物。
 */
async function countAnswers(page) {
    return page
        .evaluate((sel) => [...document.querySelectorAll(sel)].filter((el) => !el.closest("aside, nav, header")).length, ANSWER_SELECTOR)
        .catch(() => 0);
}

function rawConversationIdOf(page) {
    try {
        const matched = new URL(page.url()).pathname.match(/\/chat\/([^/?#]+)/);
        return matched ? matched[1] : "";
    } catch {
        return "";
    }
}

function conversationIdOf(page) {
    // local_ 是网页乐观创建的临时会话，不能用于服务端任务归属。
    const id = rawConversationIdOf(page);
    return /^local_/i.test(id) ? "" : id;
}

const CLAIMS_DIR = path.join(stateDir, "conversation-claims");
// 残留占用（进程崩溃 / 任务被强杀）只保留 6 小时，避免把后续任务永久卡住
const CLAIM_TTL = 6 * 60 * 60 * 1000;

const claimFileOf = (id) => path.join(CLAIMS_DIR, `${String(id).replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);

/**
 * 原子占用一段对话：一个会话一个 lock 文件，靠 wx 独占创建区分任务。
 * 原来这里是一把「全局提交锁」，并发任务必须排队等前一个提交完才能发——
 * 用户要的是同时发送，所以改成按会话占用：谁抢到谁的对话，抢不到就去建下一个，
 * 任务之间不再互等。
 */
function claimConversation(id, jobKey) {
    if (!id) return false;
    fs.mkdirSync(CLAIMS_DIR, { recursive: true });
    const file = claimFileOf(id);
    const payload = JSON.stringify({ jobId: jobKey, pid: process.pid, at: Date.now() });
    const takeOver = () => {
        const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(temp, payload);
        fs.renameSync(temp, file);
        return true;
    };
    try {
        const fd = fs.openSync(file, "wx");
        fs.writeSync(fd, payload);
        fs.closeSync(fd);
        return true;
    } catch (error) {
        if (error?.code !== "EEXIST") throw new Error(`无法登记独立会话（${String(error?.message || error).slice(0, 80)}），已中止提交`);
    }
    let holder = null;
    try {
        holder = JSON.parse(fs.readFileSync(file, "utf8") || "{}");
    } catch {
        holder = null;
    }
    if (!holder) return takeOver();
    if (holder.jobId === jobKey) return true;
    let alive = false;
    if (holder.pid) {
        try {
            process.kill(Number(holder.pid), 0);
            alive = true;
        } catch {
            alive = false;
        }
    }
    // 持有人已退出或记录过期 = 残留占用，接管；真的还活着就说明对话被别的任务用着
    if (!alive || Date.now() - Number(holder.at || 0) > CLAIM_TTL) return takeOver();
    return false;
}

const claimMapFileOf = (jobKey) => path.join(CLAIMS_DIR, `map-${String(jobKey).replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);

/** 记下「本任务占用的会话标识」：新对话是 local_ 临时 ID，发送后会升级成正式 ID，
 *  两者都要能认出是同一个任务，否则升级瞬间会被当成「会话被切走了」。
 *  每个任务一个文件：并发任务各写各的，不会互相覆盖。 */
function recordClaimMapping(jobKey, id) {
    if (!jobKey || !id) return;
    const file = claimMapFileOf(jobKey);
    let ids = [];
    try {
        ids = JSON.parse(fs.readFileSync(file, "utf8") || "[]");
    } catch {
        ids = [];
    }
    if (!Array.isArray(ids)) ids = [];
    if (!ids.includes(id)) ids.push(id);
    try {
        fs.mkdirSync(CLAIMS_DIR, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(ids.slice(-8)));
    } catch {
        /* 写不进去只影响升级识别，不影响提交 */
    }
}

/** 这个会话标识是不是本任务占用过的（含临时 ID 升级后的正式 ID）。 */
function claimedByJob(jobKey, id) {
    if (!jobKey || !id) return false;
    try {
        const ids = JSON.parse(fs.readFileSync(claimMapFileOf(jobKey), "utf8") || "[]");
        return Array.isArray(ids) && ids.includes(id);
    } catch {
        return false;
    }
}

/** 任务结束把自己的占用还回去，别让占用文件越积越多。 */
function releaseConversationClaims(jobKey) {
    let names = [];
    try {
        names = fs.readdirSync(CLAIMS_DIR);
    } catch {
        return;
    }
    for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const file = path.join(CLAIMS_DIR, name);
        if (name === path.basename(claimMapFileOf(jobKey))) {
            fs.rmSync(file, { force: true });
            continue;
        }
        if (name.startsWith("map-")) continue;
        try {
            const holder = JSON.parse(fs.readFileSync(file, "utf8") || "{}");
            if (holder.jobId === jobKey) fs.rmSync(file, { force: true });
        } catch {
            /* 读不出来就留给 TTL 处理 */
        }
    }
}

async function clickNewChat(page) {
    const clicked = await page
        .evaluate(() => {
            const el = [...document.querySelectorAll("button,[role=button],[class*='cursor-pointer'],div,span")].find((node) => {
                const text = (node.innerText || "").trim().replace(/\s+/g, " ");
                const rect = node.getBoundingClientRect();
                return /^新对话(\s|$)/.test(text) && rect.width > 20 && rect.height > 16 && rect.x < window.innerWidth * 0.4;
            });
            if (!el) return null;
            const rect = el.getBoundingClientRect();
            return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
        })
        .catch(() => null);
    if (clicked) await page.mouse.click(clicked.x, clicked.y);
    else await page.keyboard.press("Control+Shift+K").catch(() => undefined);
}

/** 准备一段只属于本任务的对话：点新对话 → 拿到会话标识 → 原子占用。
 *  并发时新标签页会一起恢复到同一个会话、两个任务先后点「新对话」也可能拿到同一个空会话。
 *  刚点出来的新对话在 URL 里是 local_ 临时 ID（每建一次都不一样），先用它占位，
 *  避免多个任务挤进同一段对话；发送后再用正式 ID 补登记，仍归本任务。
 *  全过程不加全局锁，任务之间不排队。 */
async function ensureOwnConversation(page, jobKey) {
    for (let attempt = 1; attempt <= 6; attempt += 1) {
        await clickNewChat(page);
        await page.waitForTimeout(1500);
        if (await countAnswers(page) > 0) {
            progress("新对话里还有历史消息，重试…");
            await page.waitForTimeout(1200);
            continue;
        }
        // 新对话可能是 local_ 临时 ID，也可能短暂没有 ID：两种情况都等一下再取
        let id = rawConversationIdOf(page);
        for (let i = 0; i < 12 && !id; i += 1) {
            await page.waitForTimeout(500);
            id = rawConversationIdOf(page);
        }
        if (!id) {
            // 拿不到任何会话标识（站点偶尔不写 URL）：不再死等，按「内容归属」继续。
            // 发送前后都会校验「最新提问就是本次提示词」，串台一样会被拦下。
            progress("新对话没有会话标识，本任务改用内容归属校验");
            return "";
        }
        if (claimConversation(id, jobKey)) {
            progress(`已占用独立会话 ${id}`);
            recordClaimMapping(jobKey, id);
            return id;
        }
        progress(`会话 ${id} 已被其他任务占用，再建一个…`);
    }
    throw new Error("没能建立独立会话（豆包把并发任务合并到同一个对话），已中止，避免回传别人的产物");
}

/**
 * 会话是否还是本任务的（发送前 / 每轮等待产物时校验）。
 *  豆包是 SPA：新对话先是 local_ 临时 ID，发送后被重写成正式 ID，URL 会变。
 *  这些 ID 都是本任务占用过的（存在映射里），所以只要命中任意一个就算自己的；
 *  换成了完全没见过的会话，才说明被切走了，立刻中止，绝不回传别人的产物。
 */
async function assertOwnConversation(page, expectedId, jobKey = "", needle = "") {
    const known = (id) => Boolean(id) && (id === expectedId || claimedByJob(jobKey, id));
    // 没有会话标识的任务（新对话没写出 URL）只能靠内容归属：本次提问在、后面没有别人的提问
    if (!expectedId) {
        if (needle && (await promptStillInConversation(page, needle))) return;
        throw new Error("没有会话标识，且无法确认本次提问仍在当前对话，已中止，避免回传别人的产物");
    }
    const deadline = Date.now() + 8000;
    let current = "";
    while (Date.now() < deadline) {
        current = rawConversationIdOf(page);
        if (known(current)) {
            // 命中本任务占用过的会话（可能是升级后的正式 ID），记下来，后续轮次直接认
            if (current !== expectedId) recordClaimMapping(jobKey, current);
            return;
        }
        if (current) break;
        await page.waitForTimeout(1000);
    }
    if (known(current)) return;
    // 读不到会话地址，或地址已经换成没见过的 ID（典型是 local_ 临时会话被升级成正式会话）：
    // 只要本次提问确实还在这段对话里、后面没有别人的提问，就认作「还是同一段对话」，
    // 并把新 ID 记到本任务名下。内容上已经不再是自己的提问时，下面一样会中止。
    if (needle && (await promptStillInConversation(page, needle))) {
        recordClaimMapping(jobKey, current);
        return;
    }
    throw new Error(`会话被切走了（${expectedId} → ${current || "读不到"}），可能和别的任务串台，已中止`);
}

/** 严格版：必须真的找到本次提问，且它后面只有确认语。 */
async function promptStillInConversation(page, needle) {
    return page
        .evaluate((text) => {
            const users = [...document.querySelectorAll('[data-testid="send_message"],[data-message-role="user"]')]
                .filter((el) => !el.closest("aside, nav, header"))
                .map((el) => (el.innerText || "").replace(/\s+/g, " ").trim())
                .filter(Boolean);
            let index = -1;
            for (let i = users.length - 1; i >= 0; i -= 1) {
                if (users[i].includes(text)) {
                    index = i;
                    break;
                }
            }
            if (index < 0) return false;
            return users.slice(index + 1).every((item) => /^确认|^开始生成|^继续/.test(item));
        }, needle)
        .catch(() => false);
}

/** 心跳：告诉别的任务「我还在用这一页」，避免被当成僵尸占位。 */
async function touchBusy(page) {
    await page.evaluate(() => { window.__lihuoBusyAt = Date.now(); }).catch(() => undefined);
}

// 优先复用已经在跑的 viewer 窗口（号池里点开的那个）：
// 同一个 profile 不能被两个 Edge 同时 launchPersistentContext，否则新进程秒退。
// viewer 启动时带了 --remote-debugging-port，直接 CDP 连过去用它的 context。
async function connectExistingViewer() {
    const statusFile = path.join(stateDir, "viewer", "status.json");
    let st = null;
    try {
        st = JSON.parse(fs.readFileSync(statusFile, "utf8"));
    } catch { return null; }
    if (st.accountId !== spec.accountId || !st.targetId) return null;
    // 状态是 error/closed/closing 时，说明 viewer 已经死了，不要去连
    if (st.state && ["error", "closed", "closing"].includes(st.state)) {
        progress(`[DOUBAO_BROWSER] viewer 状态为 ${st.state}（${st.message || ""}），不复用`);
        return null;
    }
    const port = Number(st.debugPort) || 0;
    if (!port) return null;
    try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
        const targets = response.ok ? await response.json() : [];
        if (!Array.isArray(targets) || !targets.some(target => target.type === "page" && target.id === st.targetId)) return null;
    } catch {
        progress(`[DOUBAO_BROWSER] viewer 端口 ${port} 无响应，不复用`);
        return null;
    }
    try {
        progress(`[DOUBAO_BROWSER] CDP 连接已开窗口（端口 ${port}）`);
        const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
        const contexts = browser.contexts();
        if (!contexts.length) {
            await browser.close().catch(() => undefined);
            return null;
        }
        return { browser, ctx: contexts[0] };
    } catch (error) {
        progress(`[DOUBAO_BROWSER] CDP 连接失败：${String(error.message || error).slice(0, 120)}`);
        return null;
    }
}

/** 杀掉所有用这个 profile 的 Edge 进程（上一次崩溃残留的）。 */
async function killProfileBrowsers() {
    const profile = path.join(stateDir, "profile");
    const pattern = profile.replace(/'/g, "''");
    const executable = path.basename(found?.executablePath || "msedge.exe").replace(/'/g, "''");
    await new Promise((resolve) => {
        const child = spawn(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command",
                `Get-CimInstance Win32_Process -Filter "Name='${executable}'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${pattern}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
            { windowsHide: true, stdio: "ignore" },
        );
        child.on("exit", resolve);
        child.on("error", resolve);
        setTimeout(resolve, 5000);
    });
    // 等端口/文件锁释放
    await new Promise((r) => setTimeout(r, 2000));
}

/** 找一个空闲端口。 */
async function findFreePort() {
    const net = await import("node:net");
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, "127.0.0.1", () => {
            const port = srv.address().port;
            srv.close(() => resolve(port));
        });
        srv.on("error", reject);
    });
}

/** 启动一个独立的 Edge 窗口（全新 user-data-dir，带调试端口），然后 CDP 连接。
 *  为什么不用 launchPersistentContext：Edge 157 单实例全局转发，只要系统里有 Edge 在跑就会秒退。
 *  用全新的 user-data-dir + 手动 spawn + --remote-debugging-port 可以绕开。 */
async function launchEdgeManually() {
    // 用账号目录下的一个稳定 profile（不是默认 profile，不碰用户的 Edge）
    const profile = path.join(stateDir, "automation-profile");
    fs.mkdirSync(profile, { recursive: true });
    const port = await findFreePort();
    progress(`[DOUBAO_BROWSER] 启动独立 Edge（端口 ${port}）`);
    const edgeExe = found?.executablePath;
    if (!edgeExe) throw new Error("未找到 Edge 可执行文件");
    const child = spawn(edgeExe, [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profile}`,
        "--window-position=80,60",
        "--window-size=1440,940",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        "about:blank",
    ], { windowsHide: false, stdio: "ignore" });
    progress(`[DOUBAO_BROWSER] Edge pid=${child.pid}，等待 CDP 端口…`);
    // 等 CDP 端口可用（最多 20 秒）
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
        try {
            await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) });
            progress(`[DOUBAO_BROWSER] CDP 端口就绪`);
            break;
        } catch {
            if (child.exitCode !== null) throw new Error(`Edge 进程已退出（exitCode=${child.exitCode}）`);
            await new Promise((r) => setTimeout(r, 400));
        }
    }
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const contexts = browser.contexts();
    if (!contexts.length) throw new Error("CDP 连接成功但没有 BrowserContext");
    return { browser, ctx: contexts[0], child, port };
}

let ctx = null;
let cdpBrowser = null;
let manualChild = null;
let page = null;
let ownsPage = false; // 这个标签页是本次任务新开的话，结束后关掉
let pageCtx = null; // 独立上下文（有的话），任务结束一起关掉
let backgroundTask;

function saveRecovery(conversationId) {
    const temporary = recoveryFile + ".tmp";
    fs.writeFileSync(temporary, conversationId, { flush: true });
    fs.renameSync(temporary, recoveryFile);
}

async function rememberSubmittedConversation(jobKey, expectedId, needle) {
    if (!recoverable || fs.readFileSync(recoveryFile, "utf8")) return;
    const id = conversationIdOf(page);
    if (!/^\d+$/.test(id)) return;
    await assertOwnConversation(page, expectedId, jobKey, needle);
    if (conversationIdOf(page) === id && await originalRequestPresent(spec.prompt.replace(/\s+/g, " ").trim())) saveRecovery(id);
}

async function submittedUserMessages(page) {
    return page.evaluate(() => {
        const nodes = [...document.querySelectorAll("[data-testid=send_message],[data-message-role=user],[data-testid=message_content][data-send-message-boundary]")]
            .filter(el => !el.closest("aside, nav, header, [data-testid=chat_input]"));
        return nodes.filter(el => !nodes.some(other => other !== el && el.contains(other)))
            .map(el => (el.innerText || "").replace(/\s+/g, " ").trim()).filter(Boolean);
    });
}

async function originalRequestPresent(prompt, allowConfirmation = true) {
    const users = await submittedUserMessages(page);
    return Boolean(users[0]?.includes(prompt)) && (allowConfirmation
        ? users.slice(1).every(item => item === confirmationText)
        : users.length === 1);
}

function completionStreamError(body) {
    let rejection;
    let hasReply = false;
    for (const event of body.split(/\r?\n\r?\n/)) {
        const lines = event.split(/\r?\n/);
        const type = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
        const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (type === "STREAM_ERROR") {
            try { rejection ??= JSON.parse(data) || {}; } catch { rejection ??= {}; }
        } else if (data && type !== "SSE_HEARTBEAT" && type !== "SSE_REPLY_END") {
            hasReply = true;
        }
    }
    if (!rejection) return null;
    const code = String(rejection.error_code ?? "");
    const detail = typeof rejection.error_msg === "string" ? rejection.error_msg.replace(/https?:\/\/\S+|[\x00-\x1f]/gi, " ").trim().slice(0, 160) : "";
    const message = code === "710022002" || (code === "710022004" && /^rate limited$/i.test(detail))
        ? `豆包返回「当前服务访问频繁，请稍后重试」（错误码 ${code}）`
        : `${detail ? `豆包返回「${detail}」` : "豆包未接受本次请求"}${/^\d+$/.test(code) ? `（错误码 ${code}）` : ""}`;
    return Object.assign(new Error(message), { code: "DOUBAO_STREAM_ERROR", rejectedBeforeReply: !hasReply });
}

async function confirmVideoIfRequested(jobKey) {
    if (fs.existsSync(confirmationFile)) return false;
    const conversationId = fs.readFileSync(recoveryFile, "utf8");
    if (!/^\d+$/.test(conversationId) || rawConversationIdOf(page) !== conversationId) return false;
    const prompt = spec.prompt.replace(/\s+/g, " ").trim();
    const answer = await scanAnswers(page, { anchorNeedle: prompt, strictAnchor: true, fullText: true });
    if (answer.videos.length || !/(?:^|[\n。！？])\s*确认后(?:我)?(?:再)?开始生成视频(?=[。！!\n]|\s*$)/.test(answer.text)) return false;
    await assertOwnConversation(page, conversationId, jobKey, prompt);
    if (!(await originalRequestPresent(prompt, false)) || rawConversationIdOf(page) !== conversationId) return false;
    const injected = await site.injectPrompt(page, confirmationText);
    if (!injected.ok) throw new Error("视频确认语写入失败，请在原会话核对");
    if (!(await originalRequestPresent(prompt, false)) || rawConversationIdOf(page) !== conversationId) return false;
    // 写入意图后即使点击结果未知，恢复也只查询原会话。
    try { fs.writeFileSync(confirmationFile, conversationId, { flag: "wx", flush: true }); }
    catch (error) { if (error.code === "EEXIST") return false; throw error; }
    await confirmTaskLease();
    const sent = await site.sendPrompt(page);
    if (!sent.ok) throw new Error("视频确认发送未获证实，请在原会话核对");
    progress("已在原会话回复「确认，开始生成」");
    return true;
}

async function openSubmittedConversation(jobKey, conversationId) {
    if (!/^\d+$/.test(conversationId)) throw new Error("原请求可能已提交，但未能记录会话，请在豆包核对原请求");
    if (!claimConversation(conversationId, jobKey)) throw new Error("原会话正在被其他任务使用");
    const url = new URL("/chat/" + conversationId, SITE_URL).href;
    await page.goto(url, { waitUntil: "commit", timeout: 30000 });
    const prompt = spec.prompt.replace(/\s+/g, " ").trim();
    // 沿用执行器等待页面渲染的节奏。
    for (let i = 0; i < 30; i += 1) {
        if (doubaoConversationId(page.url()) === conversationId && await originalRequestPresent(prompt)) return prompt;
        await page.waitForTimeout(500);
    }
    throw new Error("无法核实原会话中的生成请求，请在豆包核对");
}

async function prepareSubmission(expectText, jobKey) {
    progress("[DOUBAO_BROWSER] 开始导航豆包页面");
    // 网络偶发超时：重试两次，仍失败才判死
    let navigated = false;
    let navError = null;
    for (let attempt = 1; attempt <= 3 && !navigated; attempt += 1) {
        try {
            await page.goto(SITE_URL, { waitUntil: "commit", timeout: 30000 });
            navigated = true;
        } catch (error) {
            navError = error;
            progress(`[DOUBAO_BROWSER] 页面加载失败（第 ${attempt} 次）：${String(error.message || error).slice(0, 80)}`);
            await page.waitForTimeout(4000);
        }
    }
    if (!navigated) throw navError || new Error("豆包页面加载失败");
    progress(`[DOUBAO_BROWSER] 豆包页面加载成功，当前 URL: ${page.url()}`);
    // 独立上下文是新的浏览器环境，个别版本拿不到账号登录态：发现未登录就换回窗口里的标签页，
    // 宁可退回共用一个窗口（仍是各开各的标签页 + 各占各的对话），也不要直接报「需要登录」。
    if (pageCtx && !spec.backgroundWorker) {
        const guest = await page
            .evaluate(() => /登录以解锁|扫码登录|立即登录|Log ?in to (unlock|continue)|Sign ?in to (unlock|continue)/i.test(document.body.innerText || ""))
            .catch(() => false);
        if (guest) {
            progress("[DOUBAO_BROWSER] 独立上下文没有登录态，改用窗口内标签页执行");
            await page.close().catch(() => undefined);
            await pageCtx.close().catch(() => undefined);
            pageCtx = null;
            page = await ctx.newPage();
            ownsPage = true;
            for (let attempt = 1; attempt <= 3; attempt += 1) {
                try {
                    await page.goto(SITE_URL, { waitUntil: "commit", timeout: 30000 });
                    break;
                } catch {
                    await page.waitForTimeout(3000);
                }
            }
        }
    }
    // 等页面可用就继续（原来是死等 12 秒）：输入框和底部能力条都渲染出来即可
    for (let i = 0; i < 30; i += 1) {
        const ready = await page
            .evaluate(() => {
                const hasInput = !!document.querySelector('[contenteditable="true"], textarea');
                const hasChips = [...document.querySelectorAll("button,[role=button]")].some((el) => /^(对话|视频生成|图像生成|图片生成)$/.test((el.innerText || "").trim()));
                return hasInput && hasChips;
            })
            .catch(() => false);
        if (ready) break;
        await page.waitForTimeout(500);
    }
    progress("[DOUBAO_BROWSER] 已加载页面，开始核对创作入口");

    // 同一账号并发时，豆包会把新标签页都恢复到**同一个会话**（它记着「上次打开的对话」）。
    // 两个任务于是把提示词发进同一个对话，最后都挑到「最新那条带视频的回答」——
    // 素材完全不同的两个节点最后拿到同一个文件（实测 A 的参考图是青色汉服，回传的是 B 的红衣视频）。
    // 所以开场就抢占一段自己的空白对话：抢到就记下来，后面发送、等待、下载都认这一段，
    // 抢不到（被判给别的任务）就再建一个，直到拿到自己的为止。
    let conversationId = await ensureOwnConversation(page, jobKey);

    if (spec.provider === "doubao" && (await site.dismissBlockingDialogs(page)).remaining) {
        throw Object.assign(new Error("豆包页面有待处理的弹窗，请从账号池打开原账号窗口查看"), { code: "POPUP_BLOCKING" });
    }

    // 切能力栏：必须用真实鼠标点击。豆包首页那颗「视频生成」是 <button>，DOM 的 .click() 在它的 React 里
    // 是空操作——之前就是这样“切成功了”其实还停在首页，最后把普通对话里的视频当成产物返回。
    // 另外首页上第一次点击偶尔会被吞（窗口刚激活/能力条刚滚进视野），所以没进面板就在同一位置补一次。
    progress(`切换能力：${SITE_CAPABILITY}`);
    // 快速路径：页面已经停在目标能力上就别再点一遍白等
    const panelCheck = (p) => (expectText ? hasChatComposer(p) : hasGenerationPanel(p, SITE_CAPABILITY));
    let panelReady = await panelCheck(page);
    if (panelReady) progress(`已经在「${SITE_CAPABILITY}」，跳过切换`);
    // 入口本身可能还没渲染（网络慢）：先等它出现，别急着点空
    if (!panelReady) {
        const appeared = await waitForCapability(page, SITE_CAPABILITY, 90000);
        if (!appeared && spec.provider === "doubao" && !await panelCheck(page)) {
            const state = await site.pageState(page).catch(() => null);
            if (state?.rateLimited) throw Object.assign(new Error("豆包当前访问频繁，请稍后重试"), { code: "DOUBAO_STREAM_ERROR" });
            if (state?.challenge || state?.loginHints?.length) {
                throw Object.assign(new Error("豆包需要登录或人工验证，请从账号池打开原账号窗口查看"), { code: "POPUP_BLOCKING" });
            }
            throw new Error(`豆包页面未提供「${SITE_CAPABILITY}」入口，本次提示词未提交`);
        }
        if (!appeared) progress(`等了 90 秒仍没看到「${SITE_CAPABILITY}」入口（网络太慢或站点改版）`);
    }
    for (let attempt = 1; attempt <= 6 && !panelReady; attempt += 1) {
        if (attempt === 3) {
            progress("还没进面板，先回到新对话再试…");
            await page
                .getByText("新对话", { exact: false })
                .first()
                .click({ timeout: 5000 })
                .catch(() => undefined);
            await page.waitForTimeout(2500);
            await waitForCapability(page, SITE_CAPABILITY, 30000);
        }
        const box = await clickCapability(page, SITE_CAPABILITY);
        // 对话模式没有「模型/比例」控件，用「输入框在 + 没有生成参数控件」判断
        panelReady = await waitForPanel(page, panelCheck, attempt === 1 ? 20000 : 12000);
        if (!panelReady && box) {
            progress("切能力没反应，同一位置补一次点击…");
            await page.mouse.click(box.x, box.y);
            panelReady = await waitForPanel(page, panelCheck, 15000);
        }
    }
    if (!panelReady) {
        // 站点要求登录才能打开创作面板：这时页面会弹「登录以解锁更多功能 / 扫码登录」，
        // 报「未登录」比报「没进面板」有用得多（Dola 就是这种情况）。
        const needsLogin = await page
            .evaluate(() => /登录以解锁|扫码登录|Log ?in to (unlock|continue)|Sign ?in to (unlock|continue)/i.test(document.body.innerText || ""))
            .catch(() => false);
        if (needsLogin) throw new Error(`${SITE_CAPABILITY}需要登录：该账号在 ${SITE_URL.replace(/\/chat\/?$/, "")} 还没登录，请先在账号池扫码登录`);
        const active = await site.readActiveCapability(page).catch(() => null);
        throw new Error(`${SITE_NAME}没有进入「${SITE_CAPABILITY}」面板（当前能力：${active || "未识别"}），已中止，未提交提示词`);
    }
    progress(expectText ? "对话输入框已就绪" : "生成面板已就绪");

    // 模型
    if (!expectText && spec.model) {
        progress(`选模型：${spec.model}`);
        const trigger = await openModelMenu(page);
        if (trigger) {
            progress(`模型入口：${trigger}`);
            const picked = await pickOption(page, spec.model);
            if (picked.ok) progress(`模型已设为 ${picked.text}`);
            else progress(`模型菜单里没找到「${spec.model}」，可选：${picked.options.join(" / ") || "未识别"}`);
            await page.keyboard.press("Escape");
            await page.waitForTimeout(500);
        } else {
            progress("没找到模型入口，保持当前模型（面板可能已改版）");
        }
    }

    // 比例 / 时长：视频是「自动 · 10s」那种浮层，图片是「自动比例 · 保留背景」（2026-11 版）
    // 或更早的「比例 自动」按钮。文案里只要带「比例」就算入口，否则新版图像面板识别不到。
    if (!expectText && (spec.ratio || spec.duration)) {
        const isImage = !/视频|video/i.test(SITE_CAPABILITY);
        const opened = await page.evaluate((imageMode) => {
            const viewportH = window.innerHeight;
            const viewportW = window.innerWidth;
            const candidates = [...document.querySelectorAll("button, [role='button'], [class*='cursor-pointer']")]
                .map((node) => ({ text: (node.innerText || "").trim().replace(/\s+/g, " "), rect: node.getBoundingClientRect() }))
                .filter((item) => item.rect.width >= 24 && item.rect.height >= 14 && item.rect.width < 420)
                // 只看主内容区：左侧会话列表里也有大量可点文本，混进候选会干扰判断
                .filter((item) => item.rect.x > viewportW * 0.25);
            // 取「最靠下」的匹配项：输入区在页面底部
            const byBottom = candidates.sort((a, b) => b.rect.y - a.rect.y);
            const hit = byBottom.find((item) => {
                if (imageMode) {
                    return /比例/.test(item.text) || /^(自动|\d+:\d+)\s*·/.test(item.text) || /^\d+:\d+$/.test(item.text);
                }
                return (/·/.test(item.text) && /\d+\s*s|自动/.test(item.text)) || /\d+\s*s\s*·/.test(item.text) || /^(自动|Auto)\s*·/.test(item.text);
            });
            if (!hit) {
                window.__paramCandidates = candidates.slice(0, 12).map((item) => item.text).filter(Boolean);
                return null;
            }
            return { x: Math.round(hit.rect.x + hit.rect.width / 2), y: Math.round(hit.rect.y + hit.rect.height / 2), text: hit.text };
        }, isImage);
        if (opened) {
            progress(`参数入口：${opened.text}`);
            await page.mouse.click(opened.x, opened.y);
            await page.waitForTimeout(1200);
            if (spec.ratio) {
                // 两个站点对「自动」的文案不同（豆包「自动」/ Dola「Auto」），依次尝试，避免静默沿用旧比例。
                const ratioTargets = /^(自动|auto)$/i.test(String(spec.ratio)) ? ["自动", "Auto"] : [String(spec.ratio)];
                let picked = { ok: false, options: [] };
                for (const target of ratioTargets) {
                    picked = await pickOption(page, target);
                    if (picked.ok) break;
                }
                if (picked.ok) progress(`比例已设为 ${picked.text}`);
                else progress(`比例 ${spec.ratio} 未找到，可选：${picked.options.join(" / ") || "未识别"}`);
            }
            if (spec.duration) {
                const ok = await setDuration(page, Number(spec.duration));
                progress(ok ? `时长已设为 ${spec.duration}s` : `时长 ${spec.duration}s 未设置成功`);
            }
            if (spec.resolution) {
                const ok = await setResolution(page, spec.resolution);
                progress(ok ? `清晰度已设为 ${spec.resolution}` : `清晰度 ${spec.resolution} 未设置成功`);
            }
            await page.keyboard.press("Escape");
            await page.waitForTimeout(500);
        } else {
            const texts = await page.evaluate(() => window.__paramCandidates || []);
            progress(`找不到参数入口，页面候选：${texts.join(" | ") || "无"}`);
        }
    }

    // —— 读回校验：按整页文本匹配（豆包模型按钮选中后文案会变成模型名，不再带「模型」前缀） ——
    if (!expectText && !autoConfirmVideo) {
        const panelText = await page.evaluate(() => {
            const vh = window.innerHeight;
            const vw = window.innerWidth;
            return [...document.querySelectorAll("button, [role='button'], [class*='cursor-pointer'], span, div")]
                .filter((node) => {
                    const rect = node.getBoundingClientRect();
                    // 只看主内容区（排除左侧号池/会话列表），否则读回全是侧边栏文字
                    return rect.width > 0 && rect.height > 0 && rect.y > vh * 0.3 && rect.x > vw * 0.2;
                })
                .map((node) => (node.innerText || "").trim().replace(/\s+/g, " "))
                .filter((text) => text.length > 0 && text.length < 60)
                .join(" | ");
        });
        progress(`参数读回：${panelText.slice(0, 160) || "—"}`);
        // 面板压根没出来（读回为空）说明还停在首页/普通对话：这时提交提示词只会拿到一段普通回答，
        // 之后页面上任何视频/图片都会被当成“产物”捡走——这就是“返回的视频不对”。宁可失败也不瞎提交。
        if (!panelText.trim()) {
            const active = await site.readActiveCapability(page).catch(() => null);
            throw new Error(`${SITE_NAME}没有进入「${SITE_CAPABILITY}」面板（读回为空，当前能力：${active || "未识别"}），已中止，未提交提示词`);
        }
        const modelOk = !spec.model || panelText.includes(spec.model);
        // 「自动」也要读回校验：如果点不到自动按钮，页面会静默沿用上一次比例。
        const ratioOk = !spec.ratio || (/^(自动|auto)$/i.test(String(spec.ratio)) ? /(自动|auto)/i.test(panelText) : panelText.includes(spec.ratio));
        const durationOk = !spec.duration || panelText.includes(`${spec.duration}s`);
        // 清晰度：面板可能显示 720p / 1080P，大小写和 p 后缀都不稳定，统一按「数字+p」比对
        const resolutionOk = !spec.resolution || new RegExp(`${String(spec.resolution).replace(/p$/i, "")}p`, "i").test(panelText);
        if (!modelOk || !ratioOk || !durationOk || !resolutionOk) {
            // 参数没真正生效就不能提交：否则用户拿到的是「比例/时长/模型都不对」的产物，
            // 而且画布上显示的还是他选的参数，属于静默错配。这里直接中止，把差异写清楚。
            const missing = [ !modelOk ? `模型 ${spec.model}` : "", !ratioOk ? `比例 ${spec.ratio}` : "", !durationOk ? `时长 ${spec.duration}s` : "", !resolutionOk ? `清晰度 ${spec.resolution}` : "" ].filter(Boolean);
            throw new Error(`参数没有生效：期望 ${missing.join(" / ")}，页面读回「${panelText.slice(0, 120)}」，已中止，未提交提示词`);
        }
        progress("参数已按画布选择生效");
    }

    // 素材：画布上连到本节点的图片/视频会以附件形式上传，和提示词一起提交
    if (Array.isArray(spec.attachments) && spec.attachments.length) {
        progress(`上传素材 ${spec.attachments.length} 个…`);
        let count = await page.locator('input[type="file"]').count();
        if (!count) {
            // 视频/图片面板的上传入口有时是「+」或「参考内容」，点开才会出现 file input
            const opened = await page.evaluate(() => {
                const vh = window.innerHeight;
                const el = [...document.querySelectorAll("button, [role='button'], [class*='cursor-pointer'], div, span")].find((node) => {
                    const t = (node.innerText || "").trim();
                    const r = node.getBoundingClientRect();
                    if (r.width < 16 || r.height < 16 || r.y < vh * 0.55) return false;
                    return t === "+" || t === "参考内容" || t === "上传" || t.includes("参考内容") || t.includes("上传图片");
                });
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
            });
            if (opened) {
                await page.mouse.click(opened.x, opened.y);
                await page.waitForTimeout(1500);
                count = await page.locator('input[type="file"]').count();
            }
        }
        if (!count) {
            progress("⚠ 找不到上传入口，本次只能提交文字（豆包面板可能已改版）");
        } else {
            const input = page.locator('input[type="file"]').first();
            const countAttachments = () =>
                page.evaluate(() => document.querySelectorAll('img[src^="blob:"], img[src^="data:"], [class*="attachment"], [class*="file-item"]').length);
            const beforeUpload = await countAttachments();
            await confirmTaskLease();
            await input.setInputFiles(spec.attachments, { timeout: 60000 });
            // 传完就别死等 5 秒了：素材元素出现就继续（最多等 6 秒）
            let afterUpload = beforeUpload;
            for (let i = 0; i < 12; i += 1) {
                await page.waitForTimeout(500);
                afterUpload = await countAttachments();
                if (afterUpload > beforeUpload) break;
            }
            progress(`素材上传完成：输入区素材元素 ${beforeUpload} → ${afterUpload}`);
            if (afterUpload <= beforeUpload) progress("⚠ 没检测到素材进入输入区，但继续提交（请看豆包窗口确认）");
        }
    }

    // 抓接口响应里的真实产物地址：豆包有些版本只给封面图、不挂 <video>，
    // 光看 DOM 会一直"等待产物"，这里从生成相关接口的响应里取 mp4 链接。
    // 必须过滤掉推荐流（feed/aweme），否则会把别人的视频当成产物。
    const captured = { videos: [], images: [], completionError: null };
    const siteOrigin = new URL(SITE_URL).origin;
    let sentAt = 0;
    const captureUrls = (text, at) => {
        const patterns = [
            /https?:\/\/[^"'\s\\]+?\.(?:mp4|mov)(?:\?[^"'\s\\]*)?/gi,
            /https?:\/\/[^"'\s\\]*(?:video\/tos|mime_type=video)[^"'\s\\]*/gi,
        ];
        for (const pattern of patterns) {
            for (const match of text.matchAll(pattern)) {
                const url = match[0].replace(/\\u0026/g, "&").replace(/\\\//g, "/");
                if (!captured.videos.some((item) => item.url === url)) captured.videos.push({ url, at });
            }
        }
        for (const url of capturedImageUrls(text)) {
            if (!captured.images.some((item) => item.url === url)) captured.images.push({ url, at });
        }
    };
    const isGenerationApi = (url) => /(chat|conversation|message|samantha|video|gen)/i.test(url) && !/(feed|recommend|aweme|material|hot|rank)/i.test(url);
    page.on("response", (response) => {
        try {
            const url = response.url();
            if (!isGenerationApi(url)) return;
            const at = Date.now();
            if (/\.(mp4|mov)(\?|$)/i.test(url)) captured.videos.push({ url, at });
            const type = (response.headers()["content-type"] || "").toLowerCase();
            if (!/json|text/.test(type)) return;
            const endpoint = new URL(url);
            const completionStream = sentAt > 0 && spec.provider === "doubao" && response.request().method() === "POST"
                && endpoint.origin === siteOrigin && endpoint.pathname === "/chat/completion" && type.includes("text/event-stream");
            void response
                .text()
                .then((body) => {
                    if (completionStream && body.includes("event: STREAM_ERROR")) {
                        captured.completionError ||= completionStreamError(body);
                        if (captured.completionError) return;
                    }
                    if (body.length >= 4_000_000) return;
                    // 只认带产物字段的响应；推荐流/信息流一律跳过，避免把别人的视频当结果
                    if (!/"(video_url|download_url|play_url|main_url|vid)"/.test(body)) return;
                    if (/"(aweme_id|feed|recommend)"/.test(body)) return;
                    captureUrls(body, at);
                })
                .catch(() => undefined);
        } catch {
            /* 响应已销毁等情况直接忽略 */
        }
    });

    // 豆包会恢复上次会话：新标签页里往往已经躺着上一轮的回答和它的视频/图片。
    // 发送前先记下「已有几条回答」「页面上已有哪些视频地址」，之后只认新增的那部分。
    const baselineAnswers = await markAnswers(page);
    const baselineVideos = new Set(
        (await page.evaluate(() => [...document.querySelectorAll("video")].map((v) => v.src || v.currentSrc || "")).catch(() => []))
            .filter(Boolean)
            .map((url) => url.split("?")[0]),
    );
    if (baselineAnswers || baselineVideos.size) progress(`发送前页面已有 ${baselineAnswers} 条回答 / ${baselineVideos.size} 个视频（上一轮留下的），只认这次新出现的`);

    // 发送前记下最后一条回答的正文：发送后只要它变了，就说明豆包已经开口（用来判断「要不要回确认」）
    const beforeAnswerText = (await readAnswerText(page, false).catch(() => "")).trim();
    let confirmRounds = 0;
    progress("发送提示词…");
    // 本次提示词的指纹：发送校验、并发归属校验、确认回复都要用它
    const promptNeedle = spec.prompt.replace(/\s+/g, " ").trim().slice(0, 12);
    // 会话在开场就已经占用好了，这里不再拿全局提交锁：并发任务各发各的对话，互不等待。
    if (await countAnswers(page) > 0) throw new Error("发送前对话出现了其他回答，已中止提交");
    // 发送前确认这段对话还是自己的。这时自己的提示词还没发出去，只能用会话标识判断，
    // 不能拿提示词内容当证据（新对话里本来就没有它）。没有标识的任务跳过这步，
    // 改由发送后「回显 + 最新提问」两道校验兜底，不会因此失败。
    if (conversationId) await assertOwnConversation(page, conversationId, jobKey, "");
    const injected = await site.injectPrompt(page, spec.prompt);
    if (!injected.ok) throw new Error(`注入提示词失败：${injected.valueLength}/${injected.expected}`);
    if (recoverable) saveRecovery(/^\d+$/.test(conversationId) ? conversationId : "");
    sentAt = Date.now();
    await confirmTaskLease();
    const sent = await site.sendPrompt(page).catch(error => {
        // 发送前被弹窗挡住时，可以确认没有向站点提交。
        if (recoverable && error.code === "POPUP_BLOCKING") fs.unlinkSync(recoveryFile);
        throw error;
    });
    if (!sent.ok) throw new Error(`发送失败：${sent.reason || ""}`);

    // 最后一道防线：提示词必须真的出现在这个会话里。
    // 并发时最怕「A 的提示词发进了 B 的对话」，那样后面不管怎么挑产物都是错的；
    // 与其回传别人的视频，不如立刻失败让人重试。
    // 注意：发送后消息块渲染有延迟，直接读会误判「没出现在会话里」（并发时更明显），
    // 这里轮询最多 12 秒等它渲染出来。
    // 发送后同时等待回显与服务端分配的会话 ID，登记完成才释放提交锁。
    if (recoverable) {
        const normalizedPrompt = spec.prompt.replace(/\s+/g, " ").trim();
        const deadline = Date.now() + 12000;
        let verified = false;
        while (Date.now() < deadline) {
            if (captured.completionError) throw captured.completionError;
            const users = await submittedUserMessages(page);
            if (users.length) {
                if (users.length !== 1 || !users[0].includes(normalizedPrompt)) throw new Error("会话中的提问与本次请求不符，已停止等待产物");
                verified = true;
                break;
            }
            await page.waitForTimeout(800);
        }
        if (!verified) throw new Error("豆包未在会话里回显本次提问，请在原账号核对是否已发送");
    } else {
        const needle = promptNeedle;
        let echoed = false;
        let lastUser = "";
        const deadline = Date.now() + 12000;
        while (Date.now() < deadline) {
            const probe = await page
                .evaluate((text) => {
                    const body = (document.body.innerText || "").replace(/\s+/g, " ");
                    const users = [...document.querySelectorAll('[data-testid="send_message"],[data-message-role="user"]')]
                        .filter((el) => !el.closest("aside, nav, header"))
                        .map((el) => (el.innerText || "").replace(/\s+/g, " ").trim())
                        .filter(Boolean);
                    return { echoed: body.includes(text), lastUser: users[users.length - 1] || "" };
                }, needle)
                .catch(() => ({ echoed: false, lastUser: "" }));
            echoed = probe.echoed;
            lastUser = probe.lastUser;
            if (echoed) break;
            await page.waitForTimeout(800);
        }
        if (!echoed) throw new Error("提示词没有出现在会话里（可能发到了别的对话），已中止，避免回传其它任务的产物");
        // 光「页面里出现过」还不够：并发时两个任务挤进同一个对话，A 的页面里也能看到 B 的提示词。
        // 必须是「最新这一条提问就是本次提示词」才算没串台。
        if (lastUser && !lastUser.includes(needle)) {
            throw new Error(`最新一条提问不是本次提示词（是「${lastUser.slice(0, 20)}」），可能和别的任务挤进同一个对话，已中止`);
        }
    }

    await rememberSubmittedConversation(jobKey, conversationId, promptNeedle);
    progress("提示词已提交，独立等待产物");

    // 确认参数：豆包 / Dola 有时先说「确认后我再开始生成视频。」，必须回一句「确认，开始生成」才会真的开始。
    // 这里不能只看一眼就过：实测这句话 10~40 秒才出现，原来固定等 4 秒读一次就 break，
    // 漏掉之后一路干等到 15 分钟超时（日志里 931 秒 / 947 秒那两个失败就是它）。
    // 只有图片/视频任务需要「确认后开始生成」；对话任务没有生成参数，
    // 跑这段会在剧本正文出现「请确认 / 是否继续」时误判，然后往对话里插「确认，开始生成」，把剧本打断。
    if (!expectText) {
        const confirmRe = /确认后.{0,6}(我再|开始|继续)|请.{0,4}确认|是否(开始|继续|确认)|回复.{0,6}确认|点击.{0,8}(开始生成|确认)|如确认|确认无误/i;
        // 已经在排队/生成中的信号
        const startedRe = /预计.{0,6}等待|正在生成|生成中|即将生成|生成好后|会主动发送|已开始生成|排队/i;
        // 这里只是「要不要回一句确认」的试探，不是等产物。
        // 豆包 10~40 秒才回确认句；读到的正文只要没变化就不再重复回「确认」，
        // 否则同一条旧确认会被当成新要求，最多重复发 3 次，可能触发多次生成。
        const deadlineAt = Date.now() + 60000;
        let observedAnswer = beforeAnswerText;
        while (Date.now() < deadlineAt && confirmRounds < 3) {
            await page.waitForTimeout(2000);
            if (captured.completionError) throw captured.completionError;
            await rememberSubmittedConversation(jobKey, conversationId, promptNeedle);
            // 有些入口不需要确认就已经出图/出片：拿到本次新产物立即结束确认试探，避免白等。
            const freshArtifacts = await answerArtifacts(page, true, promptNeedle);
            if (freshArtifacts.videos.length || freshArtifacts.images.length) {
                progress("已出现本次新产物，跳过确认试探");
                break;
            }
            // 直接读最后一条回答的完整正文来判断：这轮回复经常被拆成「我将为你生成…」+ 参数列表 +
            // 末尾一句「确认后我再开始生成视频。」，用「只看新消息」的方式会读到别的节点（猜你想问之类），
            // 确认句被漏掉，豆包就一直等确认，任务空跑到超时。
            const full = (await readAnswerText(page, false).catch(() => "")).trim();
            // 正文没变化 = 豆包还没回，继续等；同一条正文只处理一次，避免重复确认。
            if (!full || full === observedAnswer) continue;
            observedAnswer = full;
            if (confirmRe.test(full)) {
                confirmRounds += 1;
                progress(`站点要求确认：「${full.slice(-40)}」→ 回复「确认，开始生成」`);
                await site.injectPrompt(page, "确认，开始生成");
            await confirmTaskLease();
                await site.sendPrompt(page);
                await page.waitForTimeout(2000);
                continue;
            }
            if (startedRe.test(full)) progress(`已开始生成：${full.slice(0, 30)}`);
            break;
        }
    }

    // 对话任务：等回答不再变长就算完成（豆包没有“生成结束”事件，只能看文本是否稳定）
    if (expectText) {
        progress("等待回答…");
        let last = "";
        let stable = 0;
        let round = 0;
        // 写长剧本（4 场戏 / 几百字）经常超过 5 分钟，原来会在回答写到一半时截止。
        const textDeadline = Date.now() + 8 * 60 * 1000;
        while (Date.now() < textDeadline) {
            await page.waitForTimeout(2500);
            if (captured.completionError) throw captured.completionError;
            round += 1;
            // 额度不足 / 被拒：对话也一样，立刻失败而不是空等 5 分钟
            const refusal = await detectRefusal(page, true);
            if (refusal) {
                progress(`回答被拒（${refusal.quota ? "额度不足" : "拒绝生成"}）：${refusal.text.slice(0, 60)}`);
                emit({ type: "result", ok: false, error: { reason: refusal.quota ? "QUOTA_EXCEEDED" : "DOUBAO_REFUSED", message: refusal.text.slice(0, 200) } });
                return null;
            }
            let said = (await readAnswerText(page, true)).trim();
            if (!said) {
                // 站点是 React 渲染，发送后整条列表会重建、data-lihuo-seen 标记会丢，
                // 「只认新回答」会被过滤成空，最后明明写完了却报 NO_TEXT。这里回退读最后一条回答。
                said = (await readAnswerText(page, false)).trim();
            }
            if (said && said === last) stable += 1;
            else if (said) stable = 0;
            if (said) last = said;
            if (round % 4 === 0 && said) progress(`正在回答…（已收到 ${said.length} 字）`);
            if (last && stable >= 2) break;
        }
        if (!last) {
            emit({ type: "result", ok: false, error: { reason: "NO_TEXT", message: "豆包没有返回回答内容" } });
        } else {
            progress(`回答完成：${last.length} 字`);
            emit({ type: "result", ok: true, files: [], text: last });
        }
        progress("任务结束");
        return null;
    }

    return { conversationId, captured, baselineVideos, sentAt, confirmRounds, promptNeedle };
}

// 顶层 try 里不能用 return：文本任务处理完用 job 这个标签跳出，后面的产物收集整段跳过
job: try {
    progress("[DOUBAO_BROWSER] 开始启动浏览器");
    const existing = await connectExistingViewer();
    if (existing) {
        cdpBrowser = existing.browser;
        ctx = existing.ctx;
        progress("[DOUBAO_BROWSER] 复用已开窗口成功");
    } else {
        // 严格禁止新开窗口：连不上已有 viewer 就直接报错
        throw new Error("连不上已开的豆包窗口。请先在左侧账号池点击「打开」启动该账号的浏览器窗口，再点生成。");
    }
    const recovering = recoverable && fs.existsSync(recoveryFile);
    if (spec.backgroundWorker) backgroundTask = await launchBackgroundTask(ctx);
    const acquired = backgroundTask
        ? { page: backgroundTask.page, pageCtx: backgroundTask.context, created: true }
        : await acquirePage(ctx, await ctx.cookies());
    page = acquired.page;
    ownsPage = acquired.created;
    pageCtx = acquired.pageCtx;
    // 独立上下文是独立窗口且开在屏幕外：用户点任务栏图标激活它时，把窗口挪回屏幕内。
    // 必须在首次导航前挂监听，站点整页跳转后 addInitScript 会重新执行
    if (pageCtx && !backgroundTask) await watchTaskbarActivate(pageCtx, page);
    progress("[DOUBAO_BROWSER] 新开一个标签页执行");
    const jobKey = spec.jobId || jobId;
    const recoveryId = recovering ? fs.readFileSync(recoveryFile, "utf8") : "";
    const recoveryPrompt = recovering ? await openSubmittedConversation(jobKey, recoveryId) : "";
    const submission = recovering
        ? { conversationId: recoveryId, captured: { images: [], videos: [] }, baselineVideos: new Set(), sentAt: Date.now(), confirmRounds: 0, promptNeedle: recoveryPrompt }
        : await prepareSubmission(spec.expectedArtifactKind === "text", jobKey);
    if (!submission) break job;
    const { conversationId, captured, baselineVideos, sentAt, promptNeedle } = submission;
    let { confirmRounds } = submission;
    progress(recovering ? "查询原会话产物…" : "等待产物…");
    // P0-4: 明确使用 expectedArtifactKind，不靠 capability/mode 字符串猜测
    const expectVideo = spec.expectedArtifactKind === "video";
    const scopedDoubaoImage = !expectVideo && spec.provider === "doubao";
    // 软超时只提示、不判失败：豆包排队 15 分钟以上很常见，到点就判失败会让「还在生成」变成「超时失败」。
    // 硬超时才真正结束，期间产物一出现就立刻回传。
    const softDeadline = Date.now() + (expectVideo ? 20 : 10) * 60 * 1000;
    const deadline = softDeadline + 15 * 60 * 1000;
    let softWarned = false;
    const kind = expectVideo ? "video" : "image";
    const cookieHeader = (await (pageCtx || ctx).cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
    // 统一规则：只有「这次新出现 + 真的下载下来 + 大小合格」的产物才算数，不合格就继续等；
    // 不能拿到页面上的第一个 img/video 就收工——那多半是上一轮会话留下的结果。
    const rejected = new Set();
    const seenBytes = new Set();
    const minBytes = expectVideo ? 50_000 : 100_000;
    // 画布请求的张数（没传就按最多 4 张）
    const wantCount = Math.max(1, Math.min(4, Number(spec.count) || 4));
    let files = [];
    let failure = null;
    let pollRound = 0;
    while (Date.now() < deadline) {
        if (!softWarned && Date.now() > softDeadline) {
            softWarned = true;
            progress(`已超过常规等待时间（${expectVideo ? "20" : "10"} 分钟），豆包仍在生成，继续等待产物…`);
        }
        // 动态节奏：豆包一般 40~90 秒出图，前 1 分钟 2 秒看一眼（早点拿到产物），
        // 之后逐步放慢到 3 秒 / 5 秒，避免长时间空转整页扫描。
        const age = Date.now() - sentAt;
        await page.waitForTimeout(age < 60_000 ? 2000 : age < 5 * 60_000 ? 3000 : 5000);
        if (captured.completionError) throw captured.completionError;
        pollRound += 1;
        await touchBusy(page);
        // 并发归属校验：只要当前对话里自己的提示词后面又冒出了别人的提问，
        // 就说明豆包把两个任务合进了同一个会话——立刻失败，绝不把别人的图/视频回传。
        // 会话 id 必须还是自己的：中途被别的任务切走，产物就不再属于本任务。
        // 没有标识的任务用 promptNeedle 走内容归属（同样严格：找不到自己的提问就中止）。
        if (recovering) {
            if (doubaoConversationId(page.url()) !== recoveryId || !(await originalRequestPresent(recoveryPrompt))) {
                throw new Error("原会话已切换或出现其他请求，无法确认产物归属");
            }
        } else {
            await assertOwnConversation(page, conversationId, jobKey, promptNeedle);
            await rememberSubmittedConversation(jobKey, conversationId, promptNeedle);
        }
        if (!recovering && !(await conversationStillMine(page, promptNeedle))) {
            throw new Error("并发会话串台：当前对话最新的提问不是本任务（豆包把多个标签页合到了同一个会话），已中止，避免回传别人的产物");
        }
        if (autoConfirmVideo && await confirmVideoIfRequested(jobKey)) confirmRounds += 1;
        // 图片是懒加载的：每轮先把最新回答滚进视口，否则永远只看到 svg 占位符
        if (!expectVideo) await revealAnswerMedia(page);
        // 视频任务默认**不去点播放按钮**：点开会让豆包页面自动播放视频（用户要求直接回传）。
        // 只有最新回答里已经出现播放器外壳、却还没挂上 <video> 时，才点一次把它挂出来，点完立刻暂停。
        // 视频播放器要先挂载才能拿到地址：真实鼠标点一下，点完立刻暂停（不自动播放）
        if (expectVideo && (await mountAnswerPlayer(page, recoveryPrompt))) {
            progress("点开回答里的播放器取地址（随后立刻暂停）");
            await pauseVideos(page);
        }
        const candidate = recovering || scopedDoubaoImage ? null : site.filterArtifacts(await site.extractArtifacts(page, { autoScroll: !expectVideo }));
        const answer = await answerArtifacts(page, true, promptNeedle, recovering || scopedDoubaoImage);
        if (pollRound % 12 === 0) progress(`等待中…${answer.pendingAnswers ? `${SITE_NAME}还在生成（回的是「预计等待」那类排队消息）` : ""}（已捕获 ${captured.videos.filter((item) => item.at > sentAt).length} 个视频 / ${captured.images.filter((item) => item.at > sentAt).length} 个图片地址）`);
        // 接口里抓到的图混着推荐流缩略图（~tplv-...-448x448.jpeg 这类）和头像：
        // 只留两个站点自己的图片 CDN，并且排除封面缩略图，别把「别人的封面」当产物下载。
        // 生成中接口里抓到的图多半是示例图/模板图：前 2 分钟只等回答区的真图，
        // 过了 2 分钟仍没等到才用它兜底（否则每轮都在下废图，一次生图要多花好几分钟）。
        const capturedImages = captured.images
            .filter(() => Date.now() - sentAt > 2 * 60 * 1000)
            .filter((entry) => entry.at > sentAt)
            .map((entry) => entry.url)
            .reverse()
            .filter((url) => /tos-cn|byteimg|flow-imagex|dola\.com/i.test(url))
            // 推荐流/头条图库的缩略图（~tplv-xxx-448x448、pgc-image、mosaic-legacy）不是产物，
            // 不收进候选，否则每轮都要白下载几张再丢掉，任务看起来「一直在下载」。
            .filter((url) => !/(avatar|icon|emoji|static|thumb|pgc-image|mosaic-legacy|~tplv-[^/]*-\d+x\d+\.)/i.test(url));

        // 视频只认「最新一条回答里真正成片的那个」。8 分钟后也不能回退到接口里抓到的
        // capturedVideos：那里混着侧栏会话、推荐和示例视频，无法证明属于本次请求。
        // Stage 5.4 就是在这种回退里把「光猫停电」教程视频当成产物返回；宁可超时失败，
        // 也不能把无法证明身份的 URL 交给应用层下载。
        // 图片再叠加接口抓到的图兜底。
        // 视频：只认回答区里真正挂载出来的那个；挂不出来就让任务失败。
        // 整页兜底只在「这个会话里只有本任务」时才允许：并发时页面可能混着别的任务的回答，
        // 整页扫到的图/视频无法证明归属，宁可让任务失败也不能回传别人的产物。
        const soloConversation = await page
            .evaluate(() => {
                const users = [...document.querySelectorAll('[data-testid="send_message"],[data-message-role="user"]')]
                    .filter((el) => !el.closest("aside, nav, header"))
                    .map((el) => (el.innerText || "").trim())
                    .filter(Boolean);
                return users.length <= 2; // 本任务提示词 + 可能的一条「确认，开始生成」
            })
            .catch(() => false);
        const capturedVideos = captured.videos
            .filter((entry) => entry.at > sentAt)
            .map((entry) => entry.url)
            .filter((url) => !baselineVideos.has(url.split("?")[0]));
        // 图片：只认回答区的图 + 接口里新抓到的图；整页扫出来的多半是推荐流缩略图，
        // 只有「单任务会话」且等了 5 分钟还没结果时才作为最后的兜底。
        const pageImages = candidate && soloConversation && Date.now() - sentAt > 5 * 60 * 1000
            ? candidate.images
                  .filter((item) => /tos-cn|byteimg|flow-imagex/.test(item.url) && !/(avatar|icon|emoji|static|thumb|pgc-image|mosaic-legacy|~tplv-[^/]*-\d+x\d+\.)/i.test(item.url))
                  .map((item) => item.url)
            : [];
        const ranked = expectVideo ? answer.videos : scopedDoubaoImage ? answer.images : [...answer.images, ...capturedImages, ...pageImages];
        const pool = [...new Set(ranked)]
            .filter((url) => !rejected.has(expectVideo ? url.split("?")[0] : url))
            .filter((url) => !expectVideo || !baselineVideos.has(url.split("?")[0]))
            // 同一张图常被抓到多条仅签名不同的地址：按基础地址去重，别重复下载 4 次
            .filter((url, index, list) => list.findIndex((other) => other.split("?")[0] === url.split("?")[0]) === index)
            .slice(0, expectVideo ? 1 : 4)
            // 图片：回答区拿到的是 CDN 的缩略模板地址（384x216），先把原图地址排前面一起下，
            // 下载后按真实像素挑最大的那张——不然画布上挂的就是一张糊图。
            .flatMap((url) => {
                if (expectVideo) return [url];
                const original = originalImageUrl(url);
                return original ? [original, url] : [url];
            })
            .slice(0, expectVideo ? 1 : 8);

        if (pool.length) {
            if (recovering && doubaoConversationId(page.url()) !== recoveryId) throw new Error("下载前原会话已切换");
            progress(scopedDoubaoImage ? "豆包图片已生成，正在下载原图…" : `${expectVideo ? "视频" : "图片"}候选：${pool.map((url) => url.split("?")[0].slice(-42)).join(" | ")}`);
            try {
                fs.writeFileSync(path.join(downloadsDir, "candidates.txt"), pool.join("\n"), "utf8");
            } catch {
                /* 写不进去不影响生成 */
            }
            const downloaded = await withTimeout(site.downloadArtifactsByUrl(pool.map((url) => ({ kind, url })), downloadsDir, cookieHeader, { referer: SITE_REFERER }), 240000, null);
            if (!downloaded) {
                if (scopedDoubaoImage) {
                    failure = { reason: "ARTIFACT_DOWNLOAD_FAILED", message: "豆包已生成图片，但原图下载未完成。重试将检查原会话" };
                    break;
                }
                progress("下载超时（4 分钟），继续等下一个候选…");
                await page.waitForTimeout(4000);
                continue;
            }
            const good = [];
            downloaded.forEach((item, position) => {
                // 用下载结果自带的原始下标；不要用过滤后数组的位置，否则文件会和 URL 错位
                const url = pool[item.index ?? position] || "";
                if (item.ok && item.bytes >= minBytes && !seenBytes.has(item.bytes)) {
                    // 图片再过一道像素闸：缩略图（384x216）字节数也可能过 100KB，但挂到画布上就是糊的
                    if (!expectVideo) {
                        const dim = imageSizeOf(item.file);
                        if (dim && dim.width < MIN_IMAGE_WIDTH) {
                            progress(`跳过 ${dim.width}x${dim.height} 的小图（缩略图），继续等原图…`);
                            if (url) rejected.add(url);
                            rmQuiet(item.file);
                            return;
                        }
                    }
                    seenBytes.add(item.bytes);
                    good.push({ file: item.file, bytes: item.bytes, kind: item.kind, contentType: item.contentType, sha256: item.sha256, mediaUrl: url, dim: expectVideo ? null : imageSizeOf(item.file) });
                    return;
                }
                // 头像/图标/重复产物：记下来不再重复下载，继续等真正的产物
                if (url) rejected.add(expectVideo ? url.split("?")[0] : url);
                if (item.ok) rmQuiet(item.file);
            });
            // 同一轮里下到多张：原图优先（像素大的在前），别把缩略图当结果返回
            if (!expectVideo) good.sort((a, b) => (b.dim?.width || 0) - (a.dim?.width || 0));
            if (good.length) {
                files = good.slice(0, expectVideo ? 1 : wantCount);
                // 多下的图（同一轮里原图 + 缩略图都成功）只留要回传的那几张，其余删掉，别把磁盘堆满
                for (const extra of good.slice(files.length)) rmQuiet(extra.file);
                if (expectVideo && files[0]) {
                    // 编码不是 H.264 的话浏览器会黑屏：能转就转，不能转就明确写在日志里
                    const playable = ensurePlayableVideo(files[0].file);
                    if (playable.note === "transcoded") {
                        progress("视频是 HEVC(H.265) 编码，已转成 H.264（浏览器可直接播放）");
                        files = [{ ...files[0], file: playable.file, name: path.basename(playable.file), bytes: fs.statSync(playable.file).size }];
                    } else if (playable.note === "hevc-no-ffmpeg") {
                        progress("⚠️ 视频是 HEVC(H.265) 编码，当前浏览器无法解码，节点会显示黑屏；安装 ffmpeg 后桥接会自动转码成 H.264");
                    } else if (playable.note === "hevc-transcode-failed") {
                        progress("⚠️ HEVC 转 H.264 失败，仍返回原文件（浏览器可能黑屏）");
                    } else {
                        progress(`视频编码：${playable.codec}`);
                    }
                }
                progress(`产物就绪：${files.length} 个${expectVideo ? "视频" : "图片"}`);
                // 后台页面不要继续播：取到地址就暂停，避免豆包窗口自己放起来
                if (expectVideo) await pauseVideos(page);
                break;
            }
            if (scopedDoubaoImage && downloaded.length && downloaded.every(item => !item.ok)) {
                const statusCodes = [...new Set(downloaded.map(item => /^HTTP \d{3}$/.test(item.error) ? item.error : "").filter(Boolean))];
                failure = { reason: "ARTIFACT_DOWNLOAD_FAILED", message: `豆包已生成图片，但未能下载原图${statusCodes.length ? `（${statusCodes.join("、")}）` : ""}。重试将检查原会话` };
                break;
            }
        }

        // 豆包 / Dola 自己说生成不出来（额度不足 / 内容被拒 / 生成失败）就别干等 15 分钟。
        // 除了回答正文，也会看页面上的弹层/toast——Dola 的额度提示常常只以弹窗出现。
        const refusal = await detectRefusal(page, true);
        if (refusal) {
            progress(`生成被拒（${refusal.quota ? "额度不足" : "拒绝生成"}）：${refusal.text.slice(0, 60)}`);
            failure = { reason: refusal.quota ? "QUOTA_EXCEEDED" : "DOUBAO_REFUSED", message: refusal.text.slice(0, 200) };
            break;
        }

        // 发出去 3 分钟连一条新回答都没有：请求基本没被受理（静默拒绝/未登录/额度用完但没弹提示）
        if (Date.now() - sentAt > 3 * 60 * 1000 && (await freshAnswerCount(page)) === 0) {
            progress("3 分钟没有任何新回答，判断请求没有被受理，结束等待");
            failure = { reason: "REQUEST_NOT_ACCEPTED", message: "生成请求没有被受理：提交后页面一直没有出现新的回答，可能是账号额度不足或登录态失效，请检查账号池" };
            break;
        }
    }

    if (failure) {
        emit({ type: "result", ok: false, error: failure });
    } else if (!files.length) {
        const filtered = rejected.size ? `，已过滤 ${rejected.size} 个非产物地址` : "";
        const stale = expectVideo && baselineVideos.size ? `（页面上的 ${baselineVideos.size} 个视频都是上次会话留下的，没有等到新视频）` : "";
        emit({ type: "result", ok: false, error: { reason: "NO_ARTIFACT", message: `等待产物超时（15 分钟未拿到生成结果${filtered}${stale}）` } });
    } else {
        progress(`下载完成：${files.length} 个产物`);
        if (expectVideo && spec.provider === "doubao") {
            for (const file of files) {
                try {
                    file.videoSource = await captureVideoSource(page, { stateDir, accountId: spec.accountId, jobId, model: spec.model, file: file.file, mediaUrl: file.mediaUrl });
                    if (!file.videoSource) progress("未能唯一确认视频来源；保留生成结果，但不允许自动升级清晰度");
                } catch (error) {
                    progress(`视频来源保存失败；保留生成结果，但不允许自动升级清晰度：${error.message}`);
                }
            }
        }
        emit({ type: "result", ok: true, files, text: await site.readLastAnswer(page).catch(() => ""), confirmRounds });
    }

    // 浏览器窗口保持打开（由用户自己关），本任务用的标签页在 finally 里收拾
    progress("任务结束");
} catch (error) {
    // 明确拒绝且尚未找到正式会话，可以让用户手动重试。可能已受理的任务保留提交标记。
    if (recoverable && error?.rejectedBeforeReply) {
        try {
            if (fs.readFileSync(recoveryFile, "utf8") === "") fs.unlinkSync(recoveryFile);
        } catch { /* 无提交标记，或由后续恢复流程核对 */ }
    }
    const reason = ["DOUBAO_STREAM_ERROR", "POPUP_BLOCKING"].includes(error?.code) ? error.code : "RUNNER_ERROR";
    emit({ type: "result", ok: false, error: { reason, message: error instanceof Error ? error.message : String(error) } });
    progress(`[DOUBAO_BROWSER] 出错：${String(error.message || error).slice(0, 200)}`);
} finally {
    releaseConversationClaims(spec.jobId || jobId);
    // 不 close 浏览器：这是用户的 Edge，由用户自己关。CDP 连接由进程退出自然断开。
    if (page) {
        await page.evaluate(() => { window.__lihuoBusy = false; }).catch(() => undefined);
        if (ownsPage) await page.close().catch(() => undefined);
    }
    // 独立上下文是本任务私有的，任务结束就关掉，别在用户浏览器里越积越多
    if (backgroundTask) await backgroundTask.browser.close().catch(() => undefined);
    else if (pageCtx) await pageCtx.close().catch(() => undefined);
}
