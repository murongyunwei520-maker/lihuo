import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function mediaDigest(path) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex");
}

export async function withVerifiedMedia(file, serve) {
    if (!file || !/^[a-f0-9]{64}$/.test(file.sha256)) return serve(undefined);
    // Snapshot once so that verification and range delivery use the same bytes.
    const dir = await mkdtemp(join(tmpdir(), "movra-delivery-"));
    const path = join(dir, "media");
    try {
        try { await copyFile(file.path, path, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL); }
        catch (error) { if (error.code === "ENOENT") return await serve(undefined); throw error; }
        if (await mediaDigest(path) !== file.sha256) return await serve(undefined);
        return await serve({ ...file, path });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}