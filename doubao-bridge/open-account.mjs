// 每个账号只保留一个有头查看窗口，生成任务通过 CDP 取得原账号上下文。
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchProfileContext } from "./lib/doubao-context.mjs";

const [stateDirArg, accountId, portArg, siteUrl, siteName = "豆包"] = process.argv.slice(2);
if (!stateDirArg) {
    console.error("usage: open-account.mjs <stateDir> [accountId] [debugPort] [siteUrl] [siteName]");
    process.exit(2);
}

const stateDir = path.resolve(stateDirArg);
const debugPort = Number(portArg || 0);
const startMinimized = process.env.DBB_VIEWER_MINIMIZED === "1";
const outDir = path.join(stateDir, "viewer");
fs.mkdirSync(outDir, { recursive: true });
const statusFile = path.join(outDir, "status.json");
process.env.DBB_STATE_DIR = stateDir;

function writeStatus(patch) {
    fs.writeFileSync(statusFile, JSON.stringify({ accountId, pid: process.pid, debugPort, updatedAt: new Date().toISOString(), ...patch }, null, 2));
}

function isClosing() {
    try { return JSON.parse(fs.readFileSync(statusFile, "utf8")).state === "closing"; }
    catch { return false; }
}

async function registerPage(ctx, page, minimize = false) {
    const cdp = await ctx.newCDPSession(page);
    try {
        const { targetInfo } = await cdp.send("Target.getTargetInfo");
        if (minimize) {
            const { windowId } = await cdp.send("Browser.getWindowForTarget");
            await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
        }
        return targetInfo.targetId;
    } finally {
        await cdp.detach().catch(() => undefined);
    }
}

let ctx;
try {
    writeStatus({ state: "starting", message: `正在打开${siteName}…` });
    // 原生最小化保留正常窗口坐标，Windows 任务栏可以直接恢复。
    ({ ctx } = await launchProfileContext(stateDir, { position: "60,40", size: "1440,940", debugPort }));
    let browserClosed = false;
    ctx.once("close", () => { browserClosed = true; });
    let page = ctx.pages()[0] || await ctx.newPage();
    let targetId = await registerPage(ctx, page, startMinimized);
    const response = await page.goto(siteUrl || "https://www.doubao.com/chat/", { waitUntil: "commit", timeout: 60000 });
    if (response && !response.ok()) throw new Error(`${siteName}网页加载失败（HTTP ${response.status()}）`);
    const publish = () => writeStatus({ state: "open", targetId, message: `${siteName}网页端已打开` });
    if (!isClosing()) publish();

    while (!browserClosed && !isClosing()) {
        if (page.isClosed()) {
            page = ctx.pages().find(candidate => !candidate.isClosed());
            if (!page) break;
            targetId = await registerPage(ctx, page);
            if (!isClosing()) publish();
        }
        await delay(2000);
    }
    writeStatus({ state: "closed", message: "窗口已关闭" });
} catch (error) {
    writeStatus({ state: "error", message: error instanceof Error ? error.message.split("\n")[0] : String(error) });
} finally {
    await ctx?.close().catch(() => undefined);
}
