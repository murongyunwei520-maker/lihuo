// Stage 5.4.1 隔离浏览器回归用 Mock Bridge。
// 只实现应用实际调用的接口；不启动豆包、不访问网络、不消耗账号额度。
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(root, "fixtures");
const validFile = path.join(fixtures, "valid-1280x720-5s.mp4");
const invalidFile = path.join(fixtures, "invalid-576x1024-52s.mp4");
const port = Number(process.env.MOCK_BRIDGE_PORT || 9091);
const accountId = "db-mock-stage541";

const jobs = new Map();
const order = [];
const stats = { create: 0, byRequestId: {}, polls: 0 };

function json(res, status, body) {
    const payload = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": payload.length,
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "content-type",
    });
    res.end(payload);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });
}

function scenarioOf(requestId) {
    const value = String(requestId || "");
    if (value.includes("identity")) return "identity";
    if (value.includes("invalid")) return "invalid";
    if (value.includes("timeout")) return "timeout";
    return "valid";
}

function jobView(job) {
    const file = job.status === "succeeded"
        ? [{ index: 0, sha256: null, path: job.filePath, name: path.basename(job.filePath), bytes: fs.statSync(job.filePath).size, kind: "video", contentType: "video/mp4" }]
        : [];
    return {
        id: job.id,
        requestId: job.requestId,
        nodeId: null,
        accountId: job.accountId,
        accountName: job.accountName,
        provider: "doubao",
        prompt: job.prompt,
        capability: job.capability,
        mode: job.mode,
        modelName: job.modelName,
        requestedParams: job.requestedParams,
        appliedParams: job.appliedParams,
        unsupportedParams: [],
        actualParams: null,
        status: job.status,
        stage: job.stage,
        createdAt: job.createdAt,
        finishedAt: job.finishedAt,
        elapsedMs: null,
        files: file,
        text: "",
        error: null,
        progress: job.progress,
        stderr: [],
        modes: null,
        confirmRounds: 2,
    };
}

function serveFile(req, res, filePath) {
    const stat = fs.statSync(filePath);
    const range = req.headers.range;
    if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (match) {
            const start = match[1] ? Number(match[1]) : 0;
            const end = match[2] ? Number(match[2]) : stat.size - 1;
            const length = Math.max(0, end - start + 1);
            res.writeHead(206, {
                "content-type": "video/mp4",
                "content-length": length,
                "content-range": `bytes ${start}-${end}/${stat.size}`,
                "accept-ranges": "bytes",
                "access-control-allow-origin": "*",
            });
            fs.createReadStream(filePath, { start, end }).pipe(res);
            return;
        }
    }
    res.writeHead(200, {
        "content-type": "video/mp4",
        "content-length": stat.size,
        "accept-ranges": "bytes",
        "access-control-allow-origin": "*",
    });
    fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
        res.writeHead(204, {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET,POST,OPTIONS",
            "access-control-allow-headers": "content-type",
        });
        res.end();
        return;
    }
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const api = url.pathname.split("/").filter(Boolean);

    if (url.pathname === "/__stats") {
        return json(res, 200, { ok: true, ...stats, jobs: [...jobs.values()].map((job) => ({ id: job.id, requestId: job.requestId, status: job.status, prompt: job.prompt })) });
    }
    if (url.pathname === "/__reset" && req.method === "POST") {
        jobs.clear();
        order.length = 0;
        stats.create = 0;
        stats.polls = 0;
        stats.byRequestId = {};
        return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/health") {
        return json(res, 200, { ok: true, version: "stage541-mock" });
    }
    if (url.pathname === "/api/accounts" && req.method === "GET") {
        return json(res, 200, {
            ok: true,
            accounts: [{
                id: accountId,
                name: "Stage541 Mock 豆包",
                provider: "doubao",
                providerName: "豆包",
                createdAt: new Date().toISOString(),
                lastLoginAt: new Date().toISOString(),
                state: {
                    busy: false,
                    loginRunning: false,
                    loggedIn: true,
                    checkedAt: new Date().toISOString(),
                    models: ["Seedance 2.0 Fast"],
                    capabilities: ["视频生成"],
                    error: null,
                },
            }],
        });
    }
    if (api[0] === "api" && api[1] === "accounts" && api[2] === accountId && api[3] === "video-caps") {
        return json(res, 200, {
            ok: true,
            cached: false,
            stale: false,
            source: "live",
            fetchedAt: new Date().toISOString(),
            caps: {
                ok: true,
                capability: "视频生成",
                labels: ["视频生成"],
                model: { current: "Seedance 2.0 Fast", options: ["Seedance 2.0 Fast"] },
                ratio: { current: "16:9", options: ["16:9", "1:1", "9:16"] },
                duration: { current: 5, min: 4, max: 15 },
                resolution: { current: "720p", options: ["720p"], supported: false },
                readAt: new Date().toISOString(),
            },
        });
    }
    if (url.pathname === "/api/uploads" && req.method === "POST") {
        await readBody(req);
        return json(res, 200, { ok: true, path: "mock-upload.png", bytes: 1, name: "mock-upload.png" });
    }
    if (url.pathname === "/api/jobs" && req.method === "POST") {
        const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
        const scenario = scenarioOf(body.requestId);
        const id = `job-stage541-${scenario}-${stats.create + 1}`;
        stats.create += 1;
        stats.byRequestId[String(body.requestId || "")] = (stats.byRequestId[String(body.requestId || "")] || 0) + 1;
        const requested = body.requestedParams || {};
        const job = {
            id,
            requestId: body.requestId || null,
            accountId,
            accountName: "Stage541 Mock 豆包",
            prompt: scenario === "identity" ? "另一条无关任务的提示词" : String(body.prompt || ""),
            capability: "视频生成",
            mode: body.mode || "image-to-video",
            modelName: body.modelName || "Seedance 2.0 Fast",
            requestedParams: requested,
            appliedParams: requested,
            status: scenario === "timeout" ? "running" : "succeeded",
            stage: scenario === "timeout" ? "generating" : "succeeded",
            createdAt: new Date().toISOString(),
            finishedAt: scenario === "timeout" ? null : new Date().toISOString(),
            progress: scenario === "timeout" ? "mock 远端仍在生成" : "mock 产物就绪",
            filePath: scenario === "invalid" ? invalidFile : validFile,
        };
        jobs.set(id, job);
        order.push(id);
        return json(res, 200, { ok: true, job: { id, status: job.status } });
    }
    if (api[0] === "api" && api[1] === "jobs" && api.length === 3 && req.method === "GET") {
        const job = jobs.get(api[2]);
        if (!job) return json(res, 404, { ok: false, error: "任务不存在" });
        stats.polls += 1;
        return json(res, 200, { ok: true, job: jobView(job) });
    }
    if (api[0] === "api" && api[1] === "jobs" && api[2] && api[3] === "files" && req.method === "GET") {
        const job = jobs.get(api[2]);
        if (!job || job.status !== "succeeded") return json(res, 404, { ok: false, error: "产物不存在" });
        return serveFile(req, res, job.filePath);
    }
    if (url.pathname === "/api/jobs" && req.method === "GET") {
        return json(res, 200, { ok: true, jobs: [...jobs.values()].map(jobView) });
    }
    return json(res, 404, { ok: false, error: `mock 未实现 ${req.method} ${url.pathname}` });
});

server.listen(port, "127.0.0.1", () => {
    console.log(JSON.stringify({ ok: true, port, validFile, invalidFile }));
});
