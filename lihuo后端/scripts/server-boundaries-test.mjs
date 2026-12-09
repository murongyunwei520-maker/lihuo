import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

let deliveries = 0;
let forwarded;
const mail = createServer(async (req, res) => {
  if (req.url === "/v1/images/edits") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    forwarded = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] } }).formData();
    res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
    return;
  }
  req.resume();
  req.on("end", () => { deliveries++; res.writeHead(204).end(); });
});
await new Promise(resolve => mail.listen(0, "127.0.0.1", resolve));
Object.assign(process.env, {
  NODE_ENV: "test", LIHUO_DB_DRIVER: "sqlite", LIHUO_DATA_DIR: mkdtempSync(join(tmpdir(), "movra-boundaries-")),
  LIHUO_DB_FILE: "test.db", LIHUO_LOG_LEVEL: "silent", STORAGE_DRIVER: "local",
  LIHUO_PUBLIC_ORIGIN: "http://127.0.0.1", LIHUO_CSRF_ENFORCE: "true",
  MAIL_DRIVER: "webhook", MAIL_WEBHOOK_URL: `http://127.0.0.1:${mail.address().port}`, MAIL_WEBHOOK_TOKEN: "",
  NEW_API_BASE_URL: `http://127.0.0.1:${mail.address().port}`, NEW_API_KEY: "local-fixture", LIHUO_MOCK_GATEWAY: "false",
});
const { env, prepareDirs } = await import("../src/env.ts");
const { buildApp } = await import("../src/app.ts");
const { rawDb, closeDb } = await import("../src/db.ts");
const { createSession } = await import("../src/core/session.ts");
prepareDirs();
const app = await buildApp();
try {
  const db = rawDb();
  const user = db.prepare("INSERT INTO users (username, password_hash, email, created_at, updated_at) VALUES (?, 'fixture', ?, 1, 1)")
    .run("owner", "owner@example.test").lastInsertRowid;
  const token = await createSession(Number(user), null, null);
  const headers = { cookie: `${env.sessionCookieName}=${token}; ${env.csrf.cookieName}=fixture`,
    [env.csrf.headerName]: "fixture", origin: env.publicOrigin };
  const call = (method, url, payload) => app.inject({ method, url, headers, payload });
  const post = (url, payload) => call("POST", url, payload);
  for (let i = 0; i < 4; i++) {
    const result = await post("/api/auth/forgot-password", { email: "owner@example.test" });
    assert.equal(result.statusCode, 200);
  }
  assert.equal(deliveries, 3);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM password_resets WHERE expires_at >= unixepoch() AND used_at IS NULL").get().n, 1);
  console.log("PASS reset issuance and hourly budget");

  assert.equal((await post("/api/projects", { id: "own-project", title: "Project" })).statusCode, 201);
  const created = await post("/api/asset-center", { assetType: "text", title: "Asset", projectId: "own-project" });
  assert.equal(created.statusCode, 201);
  const url = "/api/asset-center/" + created.json().data.assetId;
  assert.equal((await call("PATCH", url, { projectId: "absent" })).statusCode, 404);
  assert.equal((await call("PATCH", url, { coverMediaKey: "absent" })).statusCode, 404);
  assert.equal((await call("GET", url)).json().data.projectId, "own-project");
  for (const dryRun of [true, false]) {
    const migration = await post("/api/asset-center/migrate", { dryRun, items: [
      { localId: "missing", content: { projectId: "absent" } }, { localId: "valid", content: { projectId: "own-project" } },
    ] });
    assert.deepEqual(migration.json().data.items.map(item => item.action), ["failed", "created"]);
  }
  console.log("PASS asset references and migration");

  const { createModel, setGenerationPrice, setModelEnabled } = await import("../src/core/registry.ts");
  const modelId = "fixture-image";
  await createModel({ modelId, displayName: "Fixture", provider: "fixture", capability: "image", centsPerCall: 5 });
  db.prepare("UPDATE models SET supported_parameters = ?, constraints = ? WHERE model_id = ?")
    .run('["n"]', '{"n":{"type":"range","min":1,"max":3}}', modelId);
  await setGenerationPrice(modelId, 5, true);
  await setModelEnabled(modelId, true);
  db.prepare("UPDATE users SET quota_cents = 10 WHERE id = ?").run(user);
  const endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
  const form = new FormData();
  form.set("model", modelId);
  form.set("keySource", "platform");
  form.set("n", "02");
  form.set("image", new Blob(["fixture"], { type: "image/png" }), "sample.png");
  const generated = await fetch(endpoint + "/api/generate/image-edits", { method: "POST", headers, body: form });
  assert.equal(generated.status, 200, (await generated.text()).slice(0, 300));
  assert.equal(forwarded.get("n"), "2");
  assert.equal(forwarded.has("keySource"), false);
  assert.equal(forwarded.get("image").name, "sample.png");
  assert.equal(db.prepare("SELECT quota_cents FROM users WHERE id = ?").get(user).quota_cents, 5);
  console.log("PASS normalized multipart forwarding and SQLite charge");
} finally {
  await app.close();
  closeDb();
  await new Promise(resolve => mail.close(resolve));
}
