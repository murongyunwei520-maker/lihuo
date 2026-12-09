// Stage 5.3.3 P0 真实浏览器验收：真实 Chrome 双标签页 + 真实 IndexedDB。
// 只使用隔离测试适配器写入占位与 store 任务，不调用任何生成 / Bridge / 模型接口，不消耗额度。
// 用法：node scripts/stage5_3_3-cancel-browser.mjs
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const webRoot = path.resolve(import.meta.dirname, "..");
const port = 5179;
const debugPort = 9334;
const chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage533-chrome-"));
const scenarios = [];
let vite;
let chrome;

function log(message) {
    process.stdout.write(`${message}\n`);
}

function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`超时（${ms}ms）：${label}`)), ms);
        promise.then((value) => {
            clearTimeout(timer);
            resolve(value);
        }, (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

function record(name, pass, detail) {
    scenarios.push({ name, pass, detail });
    log(`${pass ? "PASS" : "FAIL"} ${name} :: ${JSON.stringify(detail)}`);
}

async function waitFor(url, timeoutMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const response = await fetch(url);
            if (response.ok) return response;
        } catch {
            // 服务还没起来。
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
    }
    throw new Error(`等待超时：${url}`);
}

class Cdp {
    constructor(ws) {
        this.ws = ws;
        this.nextId = 0;
        this.pending = new Map();
        this.listeners = new Map();
        ws.addEventListener("message", (event) => {
            const message = JSON.parse(String(event.data));
            if (!message.id) {
                for (const listener of this.listeners.get(message.method) ?? []) listener(message.params);
                return;
            }
            const pending = this.pending.get(message.id);
            if (!pending) return;
            this.pending.delete(message.id);
            if (message.error) pending.reject(new Error(message.error.message));
            else pending.resolve(message.result);
        });
    }

    waitEvent(method, timeoutMs = 15000) {
        return withTimeout(new Promise((resolve) => {
            const listener = (params) => {
                this.listeners.set(method, (this.listeners.get(method) ?? []).filter((item) => item !== listener));
                resolve(params);
            };
            this.listeners.set(method, [...(this.listeners.get(method) ?? []), listener]);
        }), timeoutMs, `CDP event ${method}`);
    }

    static async open(wsUrl) {
        const ws = new WebSocket(wsUrl);
        await withTimeout(new Promise((resolve, reject) => {
            ws.addEventListener("open", resolve, { once: true });
            ws.addEventListener("error", () => reject(new Error(`CDP 连接失败：${wsUrl}`)), { once: true });
        }), 15000, `CDP open ${wsUrl}`);
        return new Cdp(ws);
    }

    send(method, params = {}) {
        const id = ++this.nextId;
        this.ws.send(JSON.stringify({ id, method, params }));
        const pending = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
        return withTimeout(pending, 20000, `CDP ${method}`);
    }

    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
        });
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "页面执行失败");
        }
        return result.result?.value;
    }

    close() {
        try {
            this.ws.close();
        } catch {
            // 已关闭。
        }
    }
}

async function newTab(url) {
    const response = await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
    if (!response.ok) throw new Error(`新建标签页失败：${response.status}`);
    return response.json();
}

async function waitReady(cdp) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
            if (await cdp.evaluate("document.readyState") === "complete") return;
        } catch {
            // 页面正在导航。
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error("页面加载超时");
}

async function importModules(cdp) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            await cdp.evaluate(`Promise.all([
                import('http://127.0.0.1:${port}/src/lib/studio/stage5-task-reservation.ts'),
                import('http://127.0.0.1:${port}/src/stores/use-studio-tasks.ts')
            ]).then(([reservation, tasks]) => {
                window.__stage533 = { reservation, tasks };
                return true;
            })`);
            return;
        } catch (error) {
            if (attempt === 2) throw error;
            await new Promise((resolve) => setTimeout(resolve, 400));
        }
    }
}

async function prepareTab(cdp, url) {
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    if (url) {
        const loaded = cdp.waitEvent("Page.loadEventFired", 20000);
        await cdp.send("Page.navigate", { url });
        await loaded;
    }
    await waitReady(cdp);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await importModules(cdp);
}

const acquire = (cdp, input) => cdp.evaluate(`(async () => window.__stage533.reservation.acquireStage5Reservation(${JSON.stringify(input)}))()`);
const getReservation = (cdp, key) => cdp.evaluate(`(async () => window.__stage533.reservation.getStage5Reservation(${JSON.stringify(key)}))()`);
const keyOf = (cdp, projectId, shotId, signature) => cdp.evaluate(`window.__stage533.reservation.stage5ReservationKey(${JSON.stringify(projectId)}, ${JSON.stringify(shotId)}, ${JSON.stringify(signature)})`);

async function setTask(cdp, task) {
    await cdp.evaluate(`(() => {
        const store = window.__stage533.tasks.useStudioTasks;
        const current = store.getState().tasks.filter((item) => item.id !== ${JSON.stringify(task.id)});
        store.setState({ hydrated: true, maxConcurrent: 1, tasks: [${JSON.stringify(task)}, ...current] });
        return true;
    })()`);
}

async function confirmCancelled(cdp, id, options = {}) {
    const result = await cdp.evaluate(`(() => {
        window.__stage533.tasks.useStudioTasks.getState().confirmCancelled(${JSON.stringify(id)}, ${JSON.stringify(options)});
        return window.__stage533.tasks.useStudioTasks.getState().tasks.find((item) => item.id === ${JSON.stringify(id)}) ?? null;
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 250));
    return result;
}

async function cancel(cdp, id) {
    const result = await cdp.evaluate(`(() => {
        window.__stage533.tasks.useStudioTasks.getState().cancel(${JSON.stringify(id)});
        return window.__stage533.tasks.useStudioTasks.getState().tasks.find((item) => item.id === ${JSON.stringify(id)}) ?? null;
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 250));
    return result;
}

function taskOf(projectId, shotId, signature, taskId, status, submitState, remoteProvider = "doubao", remoteId = `remote-${taskId}`) {
    const now = new Date().toISOString();
    return {
        id: taskId,
        kind: "video",
        label: `stage533-${taskId}`,
        status,
        submitState,
        projectId,
        shotId,
        remote: { provider: remoteProvider, taskId: remoteId, model: "test-model" },
        params: { idempotencyKey: signature },
        retryCount: 0,
        logs: [],
        createdAt: now,
        updatedAt: now,
    };
}

async function establish(cdp, projectId, shotId, signature, taskId, status, remoteId) {
    const input = { projectId, shotId, signature, taskId, ownerId: "tab-A" };
    const acquired = await acquire(cdp, input);
    if (!acquired?.ok) throw new Error(`建立占位失败：${JSON.stringify(acquired)}`);
    const updated = await cdp.evaluate(`(async () => window.__stage533.reservation.updateStage5Reservation(
        ${JSON.stringify(acquired.reservation.key)},
        ${JSON.stringify({ status, remoteTaskId: remoteId, expiresAt: Date.now() + 60 * 60 * 1000 })},
        ${JSON.stringify(taskId)}
    ))()`);
    if (!updated) throw new Error("更新占位状态失败");
    return acquired.reservation.key;
}

async function main() {
    if (!fs.existsSync(chromePath)) throw new Error(`找不到 Chrome：${chromePath}`);
    vite = spawn(process.execPath, [path.join(webRoot, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
        cwd: webRoot,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
    });
    vite.stdout.on("data", () => undefined);
    vite.stderr.on("data", (data) => process.stderr.write(`[vite] ${data}`));
    await waitFor(`http://127.0.0.1:${port}/`);
    log("vite ready");

    chrome = spawn(chromePath, [
        "--headless=new",
        `--remote-debugging-port=${debugPort}`,
        "--remote-allow-origins=*",
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--window-size=1280,900",
        "about:blank",
    ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    chrome.stdout.on("data", () => undefined);
    chrome.stderr.on("data", () => undefined);
    await waitFor(`http://127.0.0.1:${debugPort}/json/version`);
    log("chrome ready");

    const pageUrl = `http://127.0.0.1:${port}/stage5-reservation-test.html`;
    const tabAInfo = await newTab("about:blank");
    const tabBInfo = await newTab("about:blank");
    const tabA = await Cdp.open(tabAInfo.webSocketDebuggerUrl);
    const tabB = await Cdp.open(tabBInfo.webSocketDebuggerUrl);
    await prepareTab(tabA, pageUrl);
    await prepareTab(tabB, pageUrl);
    log("tabs prepared");

    await tabA.evaluate(`new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase("lihuo_stage5_reservations");
        request.onsuccess = () => resolve(true);
        request.onerror = () => reject(request.error);
        request.onblocked = () => resolve("blocked");
    })`);
    await tabA.evaluate(`window.__stage533.tasks.useStudioTasks.setState({ hydrated: true, maxConcurrent: 1, tasks: [] }); true`);

    // 1. submitted：A 建立占位；B 立即尝试相同镜头；A 取消 / 人工确认后 B 仍被阻断。
    const submittedProject = "proj-stage533-submitted";
    const submittedShot = "shot-1";
    const submittedSig = "sig-submitted";
    const submittedKey = await establish(tabA, submittedProject, submittedShot, submittedSig, "task-submitted-a", "submitted", "remote-submitted-1");
    await setTask(tabA, taskOf(submittedProject, submittedShot, submittedSig, "task-submitted-a", "cancelling", "submitted", "doubao", "remote-submitted-1"));
    const submittedB1 = await acquire(tabB, { projectId: submittedProject, shotId: submittedShot, signature: submittedSig, taskId: "task-submitted-b", ownerId: "tab-B" });
    record("1. submitted 占位在另一标签页阻断相同镜头提交", submittedB1?.ok === false, submittedB1);
    const submittedConfirm = await confirmCancelled(tabA, "task-submitted-a", { method: "manual", by: "stage533", note: "本地确认不能证明远端停止" });
    const submittedAfterConfirm = await getReservation(tabA, submittedKey);
    record("2. submitted 任务本地确认后仍保留占位，任务转 unknown", submittedConfirm?.status === "unknown" && submittedAfterConfirm?.status === "submitted" && submittedAfterConfirm?.remoteTaskId === "remote-submitted-1", { task: submittedConfirm?.status, reservation: submittedAfterConfirm });
    const submittedB2 = await acquire(tabB, { projectId: submittedProject, shotId: submittedShot, signature: submittedSig, taskId: "task-submitted-b2", ownerId: "tab-B" });
    record("3. 取消 / 停止轮询后另一标签页仍不能重复提交", submittedB2?.ok === false, submittedB2);
    const submittedCancel = await cancel(tabA, "task-submitted-a");
    const submittedAfterCancel = await getReservation(tabA, submittedKey);
    record("4. 再次本地 cancel 不会删除 submitted 占位", submittedCancel?.status === "unknown" && submittedAfterCancel?.status === "submitted", { task: submittedCancel?.status, reservation: submittedAfterCancel });

    // 2. unknown：A 建立 unknown；取消后 B 仍被阻断。
    const unknownProject = "proj-stage533-unknown";
    const unknownShot = "shot-1";
    const unknownSig = "sig-unknown";
    const unknownKey = await establish(tabA, unknownProject, unknownShot, unknownSig, "task-unknown-a", "unknown", "remote-unknown-1");
    await setTask(tabA, taskOf(unknownProject, unknownShot, unknownSig, "task-unknown-a", "unknown", "unknown", "doubao", "remote-unknown-1"));
    const unknownB1 = await acquire(tabB, { projectId: unknownProject, shotId: unknownShot, signature: unknownSig, taskId: "task-unknown-b", ownerId: "tab-B" });
    const unknownCancel = await cancel(tabA, "task-unknown-a");
    const unknownAfter = await getReservation(tabA, unknownKey);
    record("5. unknown 占位建立后另一标签页阻断；取消后占位仍在", unknownB1?.ok === false && unknownCancel?.status === "unknown" && unknownAfter?.status === "unknown", { blocked: unknownB1, task: unknownCancel?.status, reservation: unknownAfter });

    // 3. 已有 remoteTaskId：本地停止轮询不释放；Doubao / OpenAI / Gemini 都一样。
    for (const [provider, label] of [["doubao", "Doubao"], ["openai", "OpenAI"], ["gemini", "Gemini"]]) {
        const projectId = `proj-stage533-${provider}`;
        const signature = `sig-${provider}`;
        const key = await establish(tabA, projectId, "shot-1", signature, `task-${provider}-a`, "submitted", `remote-${provider}-1`);
        await setTask(tabA, taskOf(projectId, "shot-1", signature, `task-${provider}-a`, "cancelling", "submitted", provider, `remote-${provider}-1`));
        const task = await confirmCancelled(tabA, `task-${provider}-a`, { method: provider === "doubao" ? "remote_api" : "manual", by: "stage533" });
        const reservation = await getReservation(tabA, key);
        record(`6.${label} 远端取消请求未确认时占位仍保留`, task?.status === "unknown" && reservation?.status === "submitted" && reservation?.remoteTaskId === `remote-${provider}-1`, { task: task?.status, reservation });
    }

    // 4. held：未开始 runner，本地取消可安全释放。
    const heldProject = "proj-stage533-held";
    const heldSig = "sig-held";
    const heldKey = await establish(tabA, heldProject, "shot-1", heldSig, "task-held-a", "held", "");
    await tabA.evaluate(`(async () => window.__stage533.reservation.updateStage5Reservation(${JSON.stringify(heldKey)}, { remoteTaskId: undefined, status: "held" }, "task-held-a"))()`);
    await setTask(tabA, taskOf(heldProject, "shot-1", heldSig, "task-held-a", "queued", "not_submitted", "doubao", ""));
    await cancel(tabA, "task-held-a");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const heldAfter = await getReservation(tabA, heldKey);
    const heldB = await acquire(tabB, { projectId: heldProject, shotId: "shot-1", signature: heldSig, taskId: "task-held-b", ownerId: "tab-B" });
    record("7. held 且未进入 runner：本地取消可安全释放原占位", heldAfter === undefined && heldB?.ok === true, { reservation: heldAfter, acquired: heldB });

    // 5. 与 succeeded 同时发生：不能删除 succeeded 占位。
    const succeededProject = "proj-stage533-succeeded";
    const succeededSig = "sig-succeeded";
    const succeededKey = await establish(tabA, succeededProject, "shot-1", succeededSig, "task-succeeded-a", "succeeded", "remote-succeeded-1");
    await setTask(tabA, taskOf(succeededProject, "shot-1", succeededSig, "task-succeeded-a", "cancelling", "submitted", "doubao", "remote-succeeded-1"));
    await confirmCancelled(tabA, "task-succeeded-a");
    const succeededAfter = await getReservation(tabA, succeededKey);
    record("8. 取消与任务成功同时发生时不删除 succeeded 占位", succeededAfter?.status === "succeeded", succeededAfter);

    // 6. 刷新两个标签页：原任务 / 占位仍存在，另一标签页仍阻断。
    await tabA.send("Page.reload", { ignoreCache: true });
    await tabB.send("Page.reload", { ignoreCache: true });
    await waitReady(tabA);
    await waitReady(tabB);
    await importModules(tabA);
    await importModules(tabB);
    // localforage / persist 的 rehydrate 是异步的；给刷新后的任务记录一点恢复时间。
    await new Promise((resolve) => setTimeout(resolve, 700));
    const refreshedSubmitted = await getReservation(tabA, submittedKey);
    const refreshedUnknown = await getReservation(tabA, unknownKey);
    const refreshedTask = await tabA.evaluate(`window.__stage533.tasks.useStudioTasks.getState().tasks.find((item) => item.id === "task-submitted-a") ?? null`);
    const refreshedB = await acquire(tabB, { projectId: submittedProject, shotId: submittedShot, signature: submittedSig, taskId: "task-after-refresh", ownerId: "tab-B" });
    record("9. 刷新后 submitted / unknown 占位仍存在且继续阻断", refreshedSubmitted?.status === "unknown" && refreshedUnknown?.status === "unknown" && refreshedB?.ok === false, { submitted: refreshedSubmitted, unknown: refreshedUnknown, task: refreshedTask, blocked: refreshedB });
    record("9b. 刷新后原任务仍绑定同一 project / shot / remoteTaskId", refreshedTask?.projectId === submittedProject && refreshedTask?.shotId === submittedShot && refreshedTask?.remote?.taskId === "remote-submitted-1", { task: refreshedTask });
    record("9c. 刷新恢复后任务状态与 reservation 状态一致", refreshedTask?.status === refreshedSubmitted?.status, { taskStatus: refreshedTask?.status, reservationStatus: refreshedSubmitted?.status });

    // 7. 远端明确确认后的终态处理与人工释放：必须有 evidence / audit，且不能误删 submitted。
    const releaseUnknown = await tabA.evaluate(`(async () => window.__stage533.reservation.releaseStage5UnknownReservation(
        window.__stage533.reservation.indexedDbStage5ReservationPort,
        {
            projectId: ${JSON.stringify(unknownProject)},
            shotId: ${JSON.stringify(unknownShot)},
            signature: ${JSON.stringify(unknownSig)},
            taskId: "task-unknown-a",
            remoteTaskId: "remote-unknown-1",
            evidence: "Stage 5.3.3 浏览器验收：按远端 taskId 查询确认无该任务",
            releasedBy: "stage533-browser"
        }
    ))()`);
    const releasedRecord = await getReservation(tabA, unknownKey);
    record("10. unknown 只有在核对依据 + 审计记录满足后才允许人工释放", releaseUnknown?.ok === true && releaseUnknown?.audit?.originalTaskId === "task-unknown-a" && releasedRecord === undefined, { releaseUnknown, releasedRecord });

    tabA.close();
    tabB.close();
    const failed = scenarios.filter((item) => !item.pass);
    const summary = {
        ok: failed.length === 0,
        mode: "真实 Chrome / 两个标签页 / 同一 IndexedDB origin / 隔离测试适配器",
        url: `http://127.0.0.1:${port}/`,
        chrome: chromePath,
        scenarios,
    };
    log(`\n__STAGE533_RESULT__${JSON.stringify(summary)}`);
    if (failed.length) process.exitCode = 1;
}

async function cleanup() {
    try {
        if (chrome?.pid) spawnSync(`${process.env.SystemRoot}\\System32\\taskkill.exe`, ["/pid", String(chrome.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
        // 已退出。
    }
    try {
        if (vite?.pid) spawnSync(`${process.env.SystemRoot}\\System32\\taskkill.exe`, ["/pid", String(vite.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
        // 已退出。
    }
    try {
        fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
        // 临时目录可能被 Chrome 占用；不影响测试结论。
    }
}

main().catch((error) => {
    log(`__STAGE533_ERROR__${error instanceof Error ? error.stack || error.message : String(error)}`);
    process.exitCode = 1;
}).finally(cleanup);
