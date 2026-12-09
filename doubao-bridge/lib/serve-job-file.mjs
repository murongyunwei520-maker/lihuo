import { constants } from "node:fs";
import { open, lstat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

export async function serveJobFile(req, res, file, cors, authorize) {
    const missing = () => {
        res.writeHead(404, { ...cors, "cache-control": "no-store" });
        res.end("file not found");
    };
    if (!file) return missing();
    await authorize();
    let handle;
    try {
        handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const stat = await handle.stat();
        const named = await lstat(file.path);
        if (!named.isFile() || !stat.isFile() || named.dev !== stat.dev || named.ino !== stat.ino) return missing();
        const headers = { ...cors, "content-type": file.contentType || "application/octet-stream",
            "content-disposition": `attachment; filename="${encodeURIComponent(file.name)}"`, "accept-ranges": "bytes" };
        const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || "").trim());
        let start = 0, end = stat.size - 1;
        const partial = range && (range[1] || range[2]);
        if (partial) {
            start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
            end = range[1] && range[2] ? Math.min(Number(range[2]), end) : end;
            if (!Number.isSafeInteger(start) || start > end || start >= stat.size) {
                res.writeHead(416, { ...cors, "content-range": `bytes */${stat.size}` });
                return res.end();
            }
            headers["content-range"] = `bytes ${start}-${end}/${stat.size}`;
            headers["access-control-expose-headers"] = "content-range,content-length";
        }
        res.writeHead(partial ? 206 : 200, { ...headers, "content-length": end - start + 1 });
        if (!stat.size) return res.end();
        await pipeline(handle.createReadStream({ start, end, autoClose: true }), res);
    } catch (error) {
        if (res.headersSent) { res.destroy(); return; }
        if (["ENOENT", "ELOOP", "ENOTDIR"].includes(error.code)) return missing();
        throw error;
    } finally {
        await handle?.close();
    }
}
