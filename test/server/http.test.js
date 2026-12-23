import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../server/config.js";
import { openSocket, requestToken, startNavio, tokenPath } from "./helpers.js";

test("app: headers and config.json", async (t) => {
  const navio = await startNavio(t, { env: { SOURCE_URL: "https://git.example/navio", ABUSE_CONTACT: "abuse@navio.example" } });
  for (const path of ["/", "/config.json", "/missing"]) {
    const { headers } = await fetch(navio.app + path);
    assert.equal(
      headers.get("content-security-policy"),
      "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
        `frame-src ${navio.origin}; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    assert.equal(headers.get("cross-origin-opener-policy"), "same-origin-allow-popups");
    assert.equal(headers.get("x-content-type-options"), "nosniff");
    assert.equal(headers.get("referrer-policy"), "no-referrer");
    for (const absent of ["x-powered-by", "set-cookie", "access-control-allow-origin"]) assert.equal(headers.get(absent), null, absent);
  }
  const config = await (await fetch(`${navio.app}/config.json`)).json();
  assert.deepEqual(config, {
    contentOrigin: navio.origin, sourceUrl: "https://git.example/navio", abuseContact: "abuse@navio.example", version: loadConfig({}).version,
  });
  assert.equal((await fetch(`${navio.app}/healthz`)).status, 200);
  // The app origin has no relay and no proxy code.
  assert.equal((await fetch(`${navio.app}/relay-token`, { method: "POST" })).status, 404);
  assert.equal((await fetch(`${navio.app}/scramjet/scramjet.js`)).status, 404);
});

test("content: headers, config.json and the proxy's files", async (t) => {
  const navio = await startNavio(t);
  const { headers } = await fetch(`${navio.content}/shell.html`);
  assert.equal(headers.get("content-security-policy"), `frame-ancestors ${navio.config.appOrigin} 'self'`);
  assert.equal(headers.get("x-content-type-options"), "nosniff");
  assert.equal(headers.get("x-powered-by"), null);
  assert.deepEqual(await (await fetch(`${navio.content}/config.json`)).json(), { appOrigin: navio.config.appOrigin });
  assert.equal((await fetch(`${navio.content}/healthz`)).status, 200);
  for (const [path, type] of [
    ["/scramjet/scramjet.js", /javascript/], ["/scramjet/scramjet.wasm", /application\/wasm/], ["/controller/controller.sw.js", /javascript/],
    ["/controller/controller.api.js", /javascript/], ["/libcurl/index.js", /javascript/], ["/utils/scramjet-utils.js", /javascript/],
  ]) {
    const response = await fetch(navio.content + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), type, path);
    await response.arrayBuffer();
  }
  for (const path of ["/../package.json", "/%2e%2e/%2e%2e/package.json", "/.env", "/~/sj/x", "/%ff"]) {
    const response = await fetch(navio.content + path);
    assert.ok([400, 403, 404].includes(response.status), path);
    assert.doesNotMatch(await response.text(), /node_modules|at /);
  }
});

test("https origins get Strict-Transport-Security", async (t) => {
  const navio = await startNavio(t, { env: { APP_ORIGIN: "navio.example", CONTENT_ORIGIN: "navio-content.example", HOST: "127.0.0.1" } });
  assert.match((await fetch(`${navio.app}/healthz`)).headers.get("strict-transport-security"), /max-age/);
  assert.match((await fetch(`${navio.app}/`)).headers.get("content-security-policy"), /frame-src https:\/\/navio-content\.example;/);
});

test("access code: no token without it, a few guesses a minute, a new code voids old tokens", async (t) => {
  const code = "phare-à-la-mer-42";
  const navio = await startNavio(t, { env: { ACCESS_CODE: code } });
  const ask = async (value) => {
    const response = await requestToken(navio, value === undefined ? {} : { "x-navio-code": encodeURIComponent(value) });
    return [response.status, (await response.json()).code];
  };
  assert.deepEqual(await ask(), [401, "code_required"]);
  assert.deepEqual(await ask(code), [200, undefined]);
  for (let i = 0; i < 5; i++) assert.deepEqual(await ask(`essai-numero-${i}`), [401, "code_wrong"]);
  assert.deepEqual(await ask(code), [429, "rate"]); // even the right one, or guessing would still work
  assert.throws(() => loadConfig({ ACCESS_CODE: "court" }), /ACCESS_CODE/);
  const secret = { TOKEN_SECRET: "s".repeat(32) };
  assert.notEqual(loadConfig({ ...secret, ACCESS_CODE: code }).tokenSecret, loadConfig({ ...secret, ACCESS_CODE: `${code}!` }).tokenSecret);
});

test("relay-token: shape, origin and rate limit", async (t) => {
  const navio = await startNavio(t, { env: { RELAY_TOKENS_PER_MINUTE: "3" } });
  const response = await requestToken(navio);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { path, expiresAt } = await response.json();
  assert.match(path, /^\/wisp\/[A-Za-z0-9._-]+\/$/);
  assert.ok(Math.abs(expiresAt - Date.now() - 6 * 3600_000) < 60_000);

  for (const origin of ["https://evil.example", navio.config.appOrigin, "null"]) {
    assert.equal((await requestToken(navio, { origin })).status, 403, origin);
  }
  assert.equal((await fetch(`${navio.content}/relay-token`, { method: "POST" })).status, 403);

  assert.deepEqual([(await requestToken(navio)).status, (await requestToken(navio)).status], [200, 200]);
  // A forged header does not give a new allowance.
  const refused = await requestToken(navio, { "x-forwarded-for": "1.2.3.4" });
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "60");
  assert.equal(typeof (await refused.json()).error, "string");
});

test("behind a proxy, limits follow the entry the proxy added", async (t) => {
  const navio = await startNavio(t, { env: { TRUST_PROXY_HOPS: "1", RELAY_TOKENS_PER_MINUTE: "1" } });
  const status = async (forwarded) => (await requestToken(navio, { "x-forwarded-for": forwarded })).status;
  assert.equal(await status("5.5.5.5"), 200);
  assert.equal(await status("9.9.9.9, 5.5.5.5"), 429);
  assert.equal(await status("5.5.5.5, 6.6.6.6"), 200);
});

test("RELAY_ENABLED=false turns the relay off", async (t) => {
  const navio = await startNavio(t, { env: { RELAY_ENABLED: "false" } });
  assert.equal((await requestToken(navio)).status, 503);
  assert.equal((await openSocket(navio, "/wisp/abc/")).status, 503);
});

test("each role runs only its own server", async (t) => {
  const app = await startNavio(t, { env: { ROLE: "app", CONTENT_ORIGIN: "c.example", APP_ORIGIN: "a.example", HOST: "127.0.0.1" } });
  assert.equal(app.contentPort, null);
  assert.equal((await fetch(`${app.app}/config.json`)).status, 200);
  const content = await startNavio(t, { env: { ROLE: "content", CONTENT_ORIGIN: "c.example", APP_ORIGIN: "a.example", HOST: "127.0.0.1" } });
  assert.equal(content.appPort, null);
  assert.match(await tokenPath(content), /^\/wisp\//);
});

test("SIGTERM ends the process cleanly, with an open relay connection", async (t) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../server/index.js", import.meta.url))], {
    env: { PATH: process.env.PATH, PORT: "0", CONTENT_PORT: "0" },
  });
  t.after(() => child.kill("SIGKILL"));
  let output = "";
  const ports = await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const content = /content: \S+ \(port (\d+)\)/.exec(output);
      if (content) resolve({ content: `http://127.0.0.1:${content[1]}`, origin: `http://127.0.0.1:${content[1]}` });
    });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("exit", () => reject(new Error(output)));
  });
  const { ws } = await openSocket(ports, await tokenPath(ports));
  assert.ok(ws);
  const closed = new Promise((resolve) => ws.on("close", resolve));
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  child.kill("SIGTERM");
  assert.equal(await closed, 1001);
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.doesNotMatch(output, /127\.0\.0\.1(?!:\d+ \(port)/, "no client address in the logs");
});
