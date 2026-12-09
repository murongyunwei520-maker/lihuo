import { readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const webDir = dirname(fileURLToPath(import.meta.url));
const localVersion = readFileSync(resolve(webDir, "../VERSION"), "utf8").trim() || "dev";

// Expose /plugins/index.json with local plugin files from public/plugins.
// The frontend can discover and list them when enabled; development reads the directory live, while builds emit a static registry.
function localPluginsManifest(): Plugin {
    const pluginsDir = resolve(webDir, "public/plugins");
    const listLocalPlugins = () => {
        try {
            return readdirSync(pluginsDir)
                .filter((file) => file.endsWith(".js"))
                .sort()
                .map((file) => `/plugins/${file}`);
        } catch {
            return [];
        }
    };
    return {
        name: "local-plugins-manifest",
        configureServer(server) {
            server.middlewares.use("/plugins/index.json", (_req, res) => {
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify(listLocalPlugins()));
            });
        },
        generateBundle() {
            this.emitFile({ type: "asset", fileName: "plugins/index.json", source: JSON.stringify(listLocalPlugins()) });
        },
    };
}

export default defineConfig({
    base: process.env.VITE_BASE || "/",
    plugins: [react(), localPluginsManifest()],
    worker: {
        rollupOptions: {
            output: {
                entryFileNames(chunk) {
                    const id = chunk.facadeModuleId?.replaceAll("\\", "/").split("?")[0];
                    return id?.endsWith("/@ffmpeg/ffmpeg/dist/esm/worker.js")
                        ? "assets/ffmpeg-worker-[hash].js"
                        : "assets/[name]-[hash].js";
                },
            },
        },
    },
    optimizeDeps: {
        esbuildOptions: {
            // Windows 上 esbuild 直接写预构建缓存可能被拦截，改由启动 Vite 的 Node 进程落盘。
            plugins: process.platform === "win32" ? [{
                name: "write-dependency-cache-with-node",
                setup(build) {
                    build.initialOptions.write = false;
                    build.onEnd(async ({ errors, outputFiles }) => {
                        if (!errors.length) await Promise.all(outputFiles?.map((file) => writeFile(file.path, file.contents)) ?? []);
                    });
                },
            }] : [],
        },
    },
    build: {
        // 用 terser（纯 JS）替代默认的 esbuild 压缩/转译：本机 Windows Defender 实时扫描
        // 会锁住 esbuild 生成的大临时产物文件，导致 vite:esbuild-transpile 阶段 remove
        // Access is denied 而构建失败。target=esnext 同时跳过 esbuild 的产物降级步骤。
        minify: "terser",
        target: "esnext",
    },
    resolve: {
        alias: {
            "@": resolve(webDir, "src"),
        },
    },
    define: {
        __APP_VERSION__: JSON.stringify(localVersion),
    },
});
