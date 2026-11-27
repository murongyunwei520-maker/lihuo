import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { downloadArtifactsByUrl } from "../../vendor/doubao-brain/dbb/src/site.mjs";

// 造一张"PNG"：足够大、magic 正确，内容各不相同，用来验证文件不会互相覆盖
function fakePng(seed) {
    const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const body = Buffer.alloc(4096, seed);
    return Buffer.concat([head, body]);
}

async function withServer(files, run) {
    const server = http.createServer((req, res) => {
        const key = req.url.replace(/^\//, "");
        const body = files[key];
        if (!body) {
            res.writeHead(404).end("nope");
            return;
        }
        res.writeHead(200, { "content-type": "image/png", "content-length": String(body.length) });
        // 故意分块慢慢吐，模拟真实下载
        res.write(body.subarray(0, 100));
        setTimeout(() => res.end(body.subarray(100)), 10);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        return await run(base);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `lihuo-${name}-`));

test("同账号两个任务同时下载同一索引：文件路径不同、内容不覆盖、sha256 各自正确", async () => {
    const alpha = fakePng(7);
    const beta = fakePng(9);
    await withServer({ "a.png": alpha, "b.png": beta }, async (base) => {
        const dirA = tmp("jobA");
        const dirB = tmp("jobB");
        const [savedA, savedB] = await Promise.all([
            downloadArtifactsByUrl([{ kind: "image", url: `${base}/a.png` }], dirA, ""),
            downloadArtifactsByUrl([{ kind: "image", url: `${base}/b.png` }], dirB, ""),
        ]);
        const [fileA] = savedA;
        const [fileB] = savedB;
        assert.equal(fileA.ok, true);
        assert.equal(fileB.ok, true);
        assert.notEqual(fileA.file, fileB.file);
        assert.notEqual(fileA.sha256, fileB.sha256);
        assert.deepEqual(fs.readFileSync(fileA.file), alpha);
        assert.deepEqual(fs.readFileSync(fileB.file), beta);
        // 文件名带 UUID，不再依赖毫秒时间戳
        assert.match(path.basename(fileA.file), /^image-[0-9a-f-]{36}\.png$/);
        assert.equal(fileA.index, 0);
    });
});

test("同一目录、同索引、同类型连续下载两次也不会互相覆盖", async () => {
    const alpha = fakePng(3);
    const beta = fakePng(5);
    await withServer({ "a.png": alpha, "b.png": beta }, async (base) => {
        const dir = tmp("same");
        const first = await downloadArtifactsByUrl([{ kind: "image", url: `${base}/a.png` }], dir, "");
        const second = await downloadArtifactsByUrl([{ kind: "image", url: `${base}/b.png` }], dir, "");
        assert.notEqual(first[0].file, second[0].file);
        assert.deepEqual(fs.readFileSync(first[0].file), alpha);
        assert.deepEqual(fs.readFileSync(second[0].file), beta);
    });
});

test("一个任务内多文件并行下载：顺序与 index 保持原始下标", async () => {
    const bodies = { "1.png": fakePng(11), "2.png": fakePng(12), "3.png": fakePng(13) };
    await withServer(bodies, async (base) => {
        const dir = tmp("multi");
        const urls = ["1.png", "2.png", "3.png"].map((name) => ({ kind: "image", url: `${base}/${name}` }));
        const saved = await downloadArtifactsByUrl(urls, dir, "");
        assert.equal(saved.length, 3);
        saved.forEach((item, index) => {
            assert.equal(item.ok, true);
            assert.equal(item.index, index, "index 必须等于传入时的下标");
            assert.deepEqual(fs.readFileSync(item.file), bodies[`${index + 1}.png`]);
        });
        // 三个文件的 sha256 必须不同
        assert.equal(new Set(saved.map((item) => item.sha256)).size, 3);
    });
});

test("非图片内容不会被当成图片产物落盘", async () => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(Buffer.from("<html>not an image</html>".padEnd(300, " ")));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        const dir = tmp("bad");
        const saved = await downloadArtifactsByUrl([{ kind: "image", url: `http://127.0.0.1:${server.address().port}/x` }], dir, "", { retries: 0 });
        assert.equal(saved[0].ok, false);
        assert.match(saved[0].error, /文件头|格式/);
        assert.equal(fs.readdirSync(dir).length, 0, "不合格的文件不留在目录里");
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
