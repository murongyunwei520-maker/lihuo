import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { localToolEndpoint, postCanvasAgentTool } from "./mcp.js";

test("MCP only resolves local Agent endpoints", () => {
    assert.equal(localToolEndpoint("http://127.0.0.1:17371").pathname, "/api/tools");
    assert.equal(localToolEndpoint("http://[::1]:17371").hostname, "[::1]");
    for (const value of ["https://example.invalid/", "http://localhost/", "http://127.0.0.1/user", "http://127.0.0.1/?x=1",
        "http://127.0.0.1/#test", "http://user@127.0.0.1/"]) {
        assert.throws(() => localToolEndpoint(value), /MCP/);
    }
});

test("MCP forwards a synthetic credential to its Agent and rejects redirects", async () => {
    let forwarded = 0;
    const server = createServer((req, res) => {
        if (req.url === "/unrelated") { forwarded++; res.end(); return; }
        assert.equal(req.url, "/api/tools");
        assert.equal(req.headers["x-canvas-agent-token"], "fixture");
        req.resume();
        if (forwarded === 0) res.end(JSON.stringify({ ok: true, result: { ready: true } }));
        else { res.writeHead(307, { location: "/unrelated" }); res.end(); }
    });
    server.listen(0, "127.0.0.1");
    try {
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        const origin = "http://127.0.0.1:" + address.port;
        assert.deepEqual(await postCanvasAgentTool(origin, "fixture", "canvas_list_projects", {}), { ready: true });
        forwarded = 1;
        await assert.rejects(postCanvasAgentTool(origin, "fixture", "canvas_list_projects", {}));
        assert.equal(forwarded, 1);
    } finally {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
    }
});
