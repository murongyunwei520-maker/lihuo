#!/usr/bin/env node
import { startHttpServer } from "./server/http.js";
import { startMcpServer } from "./server/mcp.js";

if (process.argv[2] === "mcp") await startMcpServer();
else if (["device-key","device-confirm"].includes(process.argv[2])) await (await import("./server/device-enroll.js")).manageDevice(process.argv.slice(2));
else startHttpServer();
