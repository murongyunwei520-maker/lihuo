import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Browser credentials and the SQLite account exist only for this local HTTP test.
export async function createTestFactors(root, origin, directory) {
  assert(["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname), "Test factors require a loopback origin");
  const { chromium } = createRequire(join(root, "../desktop/package.json"))("playwright-core");
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const backend = (name) => import(pathToFileURL(join(root, name)).href);
  if (directory) Object.assign(process.env, { LIHUO_DB_DRIVER: "sqlite", LIHUO_DATA_DIR: directory, LIHUO_DB_FILE: "v1.db" });
  const { transaction } = await backend("src/dal/index.ts");
  const { bootstrapScope } = await backend("src/core/admin-login-factor.ts");
  const { issueAdminGrant } = await backend("src/core/admin-authorization.ts");
  return {
    close: () => browser.close(),
    async enroll(client, username, password) {
      const page = await browser.newPage();
      const dev = await page.context().newCDPSession(page);
      await dev.send("WebAuthn.enable");
      await dev.send("WebAuthn.addVirtualAuthenticator", { options: {
        protocol: "ctap2", transport: "internal", hasResidentKey: true,
        hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
      } });
      const fixtureUrl = new URL("/__test_authenticator", origin).href;
      await page.route(fixtureUrl, route => route.fulfill({ contentType: "text/html", body: "<title>Test authenticator</title>" }));
      await page.goto(fixtureUrl);
      const token = await transaction(async db => {
        const account = await db.queryOne("SELECT id, username, password_hash FROM users WHERE username=? AND role='admin'", [username]);
        assert(account);
        return issueAdminGrant(db, bootstrapScope(account));
      });
      const login = extra => client.post("/api/auth/login", { username, password, ...extra });
      const options = (await login({ initializationToken: token })).json.data.options;
      const registration = await page.evaluate(async options => (await navigator.credentials.create({
        publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
      })).toJSON(), options);
      assert.equal((await login({ initializationToken: token, registration, challenge: options.challenge })).status, 202);
      const assertion = options => page.evaluate(async options => (await navigator.credentials.get({
        publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
      })).toJSON(), options);
      const challenge = (await login({})).json.data.options;
      assert.equal((await login({ assertion: await assertion(challenge), challenge: challenge.challenge })).status, 200);
      client.adminProof = async options => Buffer.from(JSON.stringify({
        challenge: options.challenge, assertion: await assertion(options),
      })).toString("base64url");
      return page;
    },
  };
}


export async function enrollTestOperator(factors, account, username, password) {
  const authenticator = { post: (path, body) => account("POST", path, body) };
  const operatorPage = await factors.enroll(authenticator, username, password);
  let pendingAssertion = Promise.resolve();
  const admin = async (method, path, body) => {
    const first = await account(method, path, body);
    if (first.status !== 428) return first;
    // The virtual authenticator runs one ceremony at a time. Business requests remain concurrent.
    const proof = pendingAssertion.then(() => authenticator.adminProof(first.json.error.options));
    pendingAssertion = proof.then(() => {}, () => {});
    return account(method, path, body, await proof);
  };
  return { admin, operatorPage };
}
