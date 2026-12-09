import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, matchesGlob, resolve } from "node:path";

async function inventory(dir, prefix, files, filters, relative = "") {
    const source = join(dir, relative);
    const stat = await lstat(source);
    if (stat.isSymbolicLink()) throw new Error("桌面资源中含链接：" + prefix);
    if (stat.isDirectory()) {
        for (const name of await readdir(source)) {
            await inventory(dir, prefix, files, filters, relative ? relative + "/" + name : name);
        }
    } else if (stat.isFile() && (!filters || filters.some(pattern => matchesGlob(relative, pattern)))) {
        const hash = createHash("sha256");
        const file = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            const opened = await file.stat();
            if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("桌面资源在校验前被替换：" + prefix);
            for await (const chunk of file.createReadStream()) hash.update(chunk);
        } finally {
            await file.close();
        }
        files.set(relative ? prefix + "/" + relative : prefix, hash.digest("hex"));
    }
}

export async function buildResourceManifest(dir, resources) {
    const files = new Map();
    for (const { from, to, filter } of resources) {
        await inventory(resolve(dir, from), to, files, filter);
    }
    return Object.fromEntries(files);
}

export async function verifyResources(dir, expected) {
    const files = new Map();
    const roots = new Set(Object.keys(expected).map(name => name.split("/")[0]));
    if (!roots.size) throw new Error("桌面资源清单为空");
    for (const root of roots) await inventory(join(dir, root), root, files);
    if (files.size !== Object.keys(expected).length) throw new Error("桌面资源数量不符");
    for (const [name, digest] of files) {
        if (expected[name] !== digest) throw new Error("桌面资源校验失败：" + name);
    }
}
