import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { serveJobFile } from "../lib/serve-job-file.mjs";

test("job media requires authorization before opening and preserves HTTP range semantics", async () => {
    const root = await mkdtemp(join(tmpdir(), "movra-media-"));
    const file = { path: join(root, "clip"), name: "clip", contentType: "video/mp4" };
    await writeFile(file.path, "fixture");
    const server = createServer((req, res) => {
        serveJobFile(req, res, file, {}, async () => {
            if (req.headers.authorization !== "fixture") throw Error("denied");
        }).catch(() => { res.writeHead(403); res.end(); });
    });
    server.listen(0, "127.0.0.1");
    try {
        await once(server, "listening");
        const url = `http://127.0.0.1:${server.address().port}`;
        const get = range => fetch(url, { headers: { authorization: "fixture", ...(range && { range }) } });
        assert.equal(await (await get()).text(), "fixture");
        const part = await get("bytes=1-3");
        assert.equal(part.status, 206);
        assert.equal(part.headers.get("content-range"), "bytes 1-3/7");
        assert.equal(await part.text(), "ixt");
        assert.equal(await (await get("bytes=-2")).text(), "re");
        assert.equal((await get("bytes=9-")).status, 416);
        await rm(file.path);
        assert.equal((await fetch(url)).status, 403);
        assert.equal((await get()).status, 404);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await rm(root, { recursive: true, force: true });
    }
});
