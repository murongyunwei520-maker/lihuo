#!/usr/bin/env node
/**
 * SSRF 重定向逐跳校验测试
 *
 * 起一个本地跳转服务，用可注入的解析/传输层模拟「公网域名」，验证：
 * - 302 / 307 / 308 指向内网、回环、内网域名时，第二跳在建立连接前就被拒；
 * - 每一跳都重新做 URL / 协议 / DNS / IP 校验；
 * - 重定向次数有上限；
 * - 合法跳转仍然可下载。
 *
 * 不访问任何真实内网业务或云元数据地址。
 */

import { createServer, request } from "node:http";

const cases = [];
const check = (name, ok, extra = "") => {
  cases.push({ name, ok, extra });
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || !extra ? "" : ` — ${extra}`}`);
};

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  // 用请求的 Host（redirect.test）构造相对跳转，模拟公网域名内部 302
  const base = `http://${req.headers.host}`;
  const local = `http://127.0.0.1:${server.address().port}`;
  const redirect = (status, location) => {
    res.writeHead(status, { location });
    res.end();
  };
  switch (url.pathname) {
    case "/to-internal-ip":
      return redirect(302, `${local}/internal`);
    case "/to-internal-307":
      return redirect(307, `${local}/internal`);
    case "/to-internal-308":
      return redirect(308, `${local}/internal`);
    case "/to-internal-host":
      return redirect(302, `http://internal.test:${server.address().port}/internal`);
    case "/to-file":
      return redirect(302, "file:///etc/passwd");
    case "/loop":
      return redirect(302, `${base}/loop`);
    case "/to-ok":
      return redirect(302, `${base}/ok`);
    case "/ok":
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("hello");
    case "/internal":
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("SECRET-INTERNAL");
    default:
      res.writeHead(404);
      return res.end();
  }
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

const { safeFetch } = await import("../src/core/safe-fetch.ts");

let connects = [];
const deps = {
  // 模拟：redirect.test 解析到公网 IP；internal.test 解析到回环
  resolve: async (host) => {
    if (host === "redirect.test") return [{ address: "93.184.216.34", family: 4 }];
    if (host === "internal.test") return [{ address: "127.0.0.1", family: 4 }];
    return [{ address: "127.0.0.1", family: 4 }];
  },
  // 真实请求本地跳转服务（只替换「连到哪个地址」，校验逻辑走真实实现）
  connect: ({ url }) =>
    new Promise((resolve, reject) => {
      connects.push(`${url.host}${url.pathname}`);
      const req = request(
        { hostname: "127.0.0.1", port, path: `${url.pathname}${url.search}`, method: "GET", headers: { host: url.host } },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on("error", reject);
      req.end();
    }),
};

const run = async (path, options = {}) => {
  connects = [];
  try {
    const res = await safeFetch(`http://redirect.test:${port}${path}`, { allowInsecure: true, timeoutMs: 3000, ...options }, deps);
    return { ok: true, res };
  } catch (err) {
    return { ok: false, code: err.code ?? err.message };
  }
};

console.log("\n[1] 重定向到内网/回环");
for (const [path, label] of [["/to-internal-ip", "302"], ["/to-internal-307", "307"], ["/to-internal-308", "308"]]) {
  const r = await run(path);
  check(`${label} 指向 127.0.0.1 被拒`, !r.ok && r.code === "unsafe_url", r.code ?? "allowed");
  check(`${label} 第二跳未建立连接`, connects.length === 1, `connects=${connects.length} ${connects.join(",")}`);
}

console.log("\n[2] 重定向到解析为内网的域名");
const byHost = await run("/to-internal-host");
check("内网域名被拒", !byHost.ok && byHost.code === "unsafe_url", byHost.code ?? "allowed");
check("第二跳未建立连接", connects.length === 1, `connects=${connects.length}`);

console.log("\n[3] 非 https 与非 http 协议");
const fileCase = await run("/to-file");
check("重定向到 file:// 被拒", !fileCase.ok && fileCase.code === "unsafe_url", fileCase.code ?? "allowed");

console.log("\n[4] 重定向次数限制");
const loop = await run("/loop");
check("循环重定向被截断", !loop.ok && loop.code === "too_many_redirects", loop.code ?? "allowed");
check("最多请求 4 次（初始 + 3 跳）", connects.length === 4, `connects=${connects.length}`);

console.log("\n[5] 合法跳转仍可用");
const okCase = await run("/to-ok");
check("合法 302 可跟随", okCase.ok && okCase.res.status === 200, okCase.code ?? `status=${okCase.res?.status}`);
check("返回内容正确", okCase.ok && okCase.res.body.toString() === "hello", okCase.res?.body?.toString());

console.log("\n[6] 首次请求直连内网仍被拒");
const direct = await (async () => {
  try {
    await safeFetch(`http://127.0.0.1:${port}/ok`, { allowInsecure: true, timeoutMs: 2000 }, deps);
    return { ok: true };
  } catch (err) {
    return { ok: false, code: err.code };
  }
})();
check("直连回环被拒", !direct.ok && direct.code === "unsafe_url", direct.code ?? "allowed");

server.close();

const failed = cases.filter((item) => !item.ok);
console.log(`\n结果：${cases.length - failed.length} 通过 / ${failed.length} 失败`);
if (failed.length) process.exit(1);
