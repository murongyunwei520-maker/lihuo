import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dist, output] = process.argv.slice(2);
const workers = readdirSync(join(dist, "assets")).filter(name => /^ffmpeg-worker-[A-Za-z0-9_-]+\.js$/.test(name));
if (workers.length !== 1) throw new Error("构建必须包含唯一的 FFmpeg Worker");
const policy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const pattern = workers[0].replace(".js", "[.]js");
writeFileSync(output, `~^/assets/${pattern}$ "${policy}";\n`);
