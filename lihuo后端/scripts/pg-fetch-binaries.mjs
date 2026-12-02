#!/usr/bin/env node
/**
 * 下载并解包内置 PostgreSQL 二进制到纯 ASCII 临时目录。
 *
 * 为什么需要它：
 * - Windows 版 initdb/pg_ctl 用 ANSI 代码页解析路径，仓库路径含非 ASCII 字符（如“后端”）
 *   时会把 `share/pg_hba.conf.sample` 读成乱码并报 “file does not exist”；
 * - 直接用 node_modules 里的副本也受同一限制，因此解包到 %TEMP%（ASCII 路径）后再运行。
 *
 * 用法：node scripts/pg-fetch-binaries.mjs
 * 产物：%TEMP%/lihuo-pg-dist/package/native（含 bin/ 与 share/）
 *
 * 有 Docker 时不必用它，直接用 docker-compose.pg-test.yml 更省事。
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VERSION = process.env.PG_PACKAGE_VERSION || "18.7.0-beta.19";
const PKG = "@embedded-postgres/windows-x64";
const work = join(tmpdir(), "lihuo-pg-pkg");
const dist = join(tmpdir(), "lihuo-pg-dist");
const target = join(dist, "package", "native", "bin", "pg_ctl.exe");

if (existsSync(target)) {
  console.log(`已存在：${join(dist, "package", "native")}`);
  process.exit(0);
}

mkdirSync(work, { recursive: true });
const tgz = join(work, `embedded-postgres-windows-x64-${VERSION}.tgz`);

if (!existsSync(tgz)) {
  console.log(`下载 ${PKG}@${VERSION} ...`);
  const pack = spawnSync("npm", ["pack", `${PKG}@${VERSION}`, "--pack-destination", work], {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (pack.status !== 0) {
    console.error("npm pack 失败");
    process.exit(1);
  }
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const files = existsSync(work) ? spawnSync("node", ["-e", `process.stdout.write(require('fs').readdirSync(${JSON.stringify(work)}).filter(f=>f.endsWith('.tgz')).join('\\n'))`], { encoding: "utf8" }).stdout : "";
const archive = files.split("\n").find((name) => name.includes(`windows-x64-${VERSION}`)) || `embedded-postgres-windows-x64-${VERSION}.tgz`;
const source = join(work, archive);
if (!existsSync(source)) {
  console.error(`找不到安装包：${source}`);
  process.exit(1);
}

console.log(`解包 ${source} → ${dist}`);
const untar = spawnSync("tar", ["-xzf", source, "-C", dist], { stdio: "inherit" });
if (untar.status !== 0) {
  console.error("解包失败（需要系统自带 tar）");
  process.exit(1);
}

if (!existsSync(target)) {
  console.error("解包后仍找不到 bin/pg_ctl.exe");
  process.exit(1);
}
console.log(`完成：${join(dist, "package", "native")}`);
