import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export function doubaoConversationId(value) {
    if (!URL.canParse(value)) return null;
    const url = new URL(value);
    if (url.origin !== "https://www.doubao.com" || url.username || url.password) return null;
    return url.pathname.match(/^\/chat\/([0-9]+)\/?$/)?.[1] ?? null;
}

// data-message-id / message_content 已在原视频历史会话的真实 DOM 核实。
// 仅按下载的确切媒体地址定位；多处命中时拒绝建立可用于升级的来源。
export async function captureVideoSource(page, { stateDir, accountId, jobId, model, file, mediaUrl }) {
    const conversationId = doubaoConversationId(page.url());
    if (!conversationId || !accountId || !mediaUrl) return null;
    const sessionUrl = `https://www.doubao.com/chat/${conversationId}`;
    const targets = await page.evaluate((mediaUrl) => {
        return [...document.querySelectorAll('[data-testid="message_content"][data-message-id]')].flatMap(message => {
            const videos = [...message.querySelectorAll('video')].filter(video => (video.currentSrc || video.src) === mediaUrl);
            return videos.map(video => ({ messageId: message.getAttribute('data-message-id'), mediaUrl: video.currentSrc || video.src }));
        });
    }, mediaUrl);
    if (targets.length !== 1 || !targets[0].messageId) return null;
    let upgradeSupported = false;
    {
        const message = page.locator(`[data-testid="message_content"][data-message-id="${targets[0].messageId}"]`);
        const card = message.locator('[class*="block-video-"]:has(> img)');
        if (await card.count() === 1) {
            await card.click();
            const button = page.getByTestId('enhance_video_resolution_button');
            upgradeSupported = await button.waitFor({ state: 'visible' })
                .then(async () => await button.count() === 1 && await button.isEnabled(), error => {
                    if (error.name !== "TimeoutError") throw error;
                    return false;
                });
        }
    }
    if (doubaoConversationId(page.url()) !== conversationId) return null;
    const sha256 = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    const source = {
        version: 1,
        assetId: `${jobId}:${sha256}`,
        jobId,
        upgradeSupported,
        accountId,
        profile: path.join(stateDir, "profile"),
        sessionUrl,
        conversationId,
        messageId: targets[0].messageId,
        mediaUrl: targets[0].mediaUrl,
        requestedModel: model,
        sha256,
    };
    const dir = path.join(stateDir, "video-sources");
    fs.mkdirSync(dir, { recursive: true });
    const destination = path.join(dir, `${jobId}-${sha256}.json`);
    const serialized = JSON.stringify(source, null, 2);
    try {
        fs.writeFileSync(destination, serialized, { flag: "wx" });
    } catch (error) {
        if (error.code !== "EEXIST" || fs.readFileSync(destination, "utf8") !== serialized) throw error;
    }
    if (fs.readFileSync(destination, "utf8") !== serialized) throw new Error("视频来源持久化回读不一致");
    return source;
}
