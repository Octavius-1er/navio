import assert from "node:assert/strict";
import { test } from "node:test";
import { isAllowedHostname, isPublicAddress, normalizeHostname } from "../../server/addresses.js";
import { addressKey, clientAddress, clientKey } from "../../server/client-ip.js";
import { loadConfig } from "../../server/config.js";
import { Limits } from "../../server/limits.js";
import { describeError } from "../../server/log.js";
import { TOKEN_LIFETIME, createToken, verifyToken } from "../../server/token.js";

test("non-public addresses are refused", () => {
  const refused = [
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.100.100.200", "127.0.0.1", "127.9.9.9", "169.254.169.254",
    "172.16.0.1", "172.31.255.255", "192.0.0.192", "192.168.1.1", "198.18.0.1", "224.0.0.1", "240.0.0.1",
    "255.255.255.255", "168.63.129.16",
    "::", "::1", "::7f00:1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:8.8.8.8",
    "64:ff9b::7f00:1", "64:ff9b::808:808", "64:ff9b:1::1", "2002:7f00:1::", "2001:0:1:2::3", "2001:db8::1",
    "fec0::1", "feff::1", "fc00::1", "fd00:ec2::254", "fe80::1", "febf::1", "fe80::1%lo0", "ff02::1", "100::1",
    "", "example.com", "0x7f.1", "2130706433", null, undefined,
  ];
  for (const address of refused) assert.equal(isPublicAddress(address), false, String(address));
});

test("public addresses are accepted", () => {
  for (const address of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450:4007::e", "2001:4860:4860::8888"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test("hostnames: public DNS names only", () => {
  const blocked = ["navio-app.onrender.com", "bad.example"];
  const allowed = (name) => isAllowedHostname(normalizeHostname(name), blocked);
  for (const name of ["www.youtube.com", "EXAMPLE.com.", "xn--bcher-kva.example", "onrender.com", "notbad.example"]) {
    assert.equal(allowed(name), true, name);
  }
  for (const name of [
    "", ".", "localhost", "a.localhost", "printer.local", "metadata.google.internal", "navio-content", "8.8.8.8", "[::1]", "::1",
    "0x7f.1", "127.1", "2130706433", "8.8.2056", "1.2.3.0x4", "a..b", "a b.com", "evil.com/x", "a@b.com", "-a.com",
    "navio-app.onrender.com", "NAVIO-APP.onrender.com.", "bad.example", "x.bad.example", `${"a".repeat(64)}.com`, `${"a.".repeat(130)}com`,
  ]) assert.equal(allowed(name), false, name);
});

const request = (remoteAddress, forwarded) => ({
  socket: { remoteAddress },
  headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
});

test("client address: a forged leftmost entry changes nothing", () => {
  assert.equal(clientAddress(request("9.9.9.9", "1.1.1.1"), 0), "9.9.9.9");
  assert.equal(clientAddress(request("10.0.0.1", "5.5.5.5"), 1), "5.5.5.5");
  assert.equal(clientAddress(request("10.0.0.1", "6.6.6.6, 1.2.3.4, 5.5.5.5"), 1), "5.5.5.5");
  assert.equal(clientAddress(request("10.0.0.1", "6.6.6.6, 5.5.5.5, 172.64.0.1, 10.0.0.9"), 3), "5.5.5.5");
  // Too short or invalid: use the socket.
  assert.equal(clientAddress(request("10.0.0.1", "5.5.5.5"), 2), "10.0.0.1");
  assert.equal(clientAddress(request("10.0.0.1", "5.5.5.5, junk"), 1), "10.0.0.1");
  assert.equal(clientAddress(request("10.0.0.1"), 1), "10.0.0.1");
});

test("client key: one form per IPv4 address, /64 for IPv6", () => {
  assert.equal(clientKey(request("::ffff:5.5.5.5"), 0), "5.5.5.5");
  assert.equal(clientKey(request("x", "5.5.5.5:1234"), 1), "5.5.5.5");
  assert.equal(addressKey("2a01:e0a:1:2::1"), addressKey("2a01:0e0a:0001:0002:ffff:1:2:3"));
  assert.notEqual(addressKey("2a01:e0a:1:2::1"), addressKey("2a01:e0a:1:3::1"));
  assert.equal(addressKey("::1"), "0:0:0:0::/64");
  assert.equal(addressKey(null), "unknown");
});

test("tokens are bound to client, secret and time", () => {
  const { token, expiresAt } = createToken("secret", "5.5.5.5", 1000);
  assert.equal(expiresAt, 1000 + TOKEN_LIFETIME);
  assert.equal(verifyToken("secret", token, "5.5.5.5", 2000), true);
  assert.equal(verifyToken("secret", token, "5.5.5.5", expiresAt - 1), true);
  assert.equal(verifyToken("secret", token, "5.5.5.5", expiresAt), false);
  assert.equal(verifyToken("secret", token, "5.5.5.6", 2000), false);
  assert.equal(verifyToken("other", token, "5.5.5.5", 2000), false);
  const [expiry, signature] = token.split(".");
  assert.equal(verifyToken("secret", `${(expiresAt + 1).toString(36)}.${signature}`, "5.5.5.5", 2000), false);
  for (const bad of ["", ".", expiry, `${expiry}.`, `${token}x`, `-1.${signature}`]) {
    assert.equal(verifyToken("secret", bad, "5.5.5.5", 2000), false, bad);
  }
});

function createLimits(overrides = {}) {
  const clock = { now: Date.UTC(2026, 0, 1, 12) };
  const config = {
    tokensPerMinute: 2, connectionsPerIp: 2, connectionsTotal: 3, streamsPerMinute: 2,
    bytesPerIpPerDay: 100, bytesTotalPerDay: 150, trackedIps: 100, ...overrides,
  };
  return { clock, limits: new Limits(config, () => clock.now) };
}

test("limits: tokens and streams per minute", () => {
  const { clock, limits } = createLimits();
  assert.deepEqual([1, 2, 3].map(() => limits.takeToken("a")), [true, true, false]);
  assert.equal(limits.takeToken("b"), true);
  const slot = limits.open("a");
  assert.deepEqual([1, 2, 3].map(() => slot.takeStream()), [true, true, false]);
  clock.now += 60_000;
  assert.equal(limits.takeToken("a"), true);
  assert.equal(slot.takeStream(), true);
});

test("limits: connections per client and in total, released once", () => {
  const { limits } = createLimits();
  const first = limits.open("a");
  assert.ok(limits.open("a"));
  assert.equal(limits.open("a"), null);
  assert.equal(limits.refusal("a"), "client");
  assert.ok(limits.open("b"));
  assert.equal(limits.refusal("c"), "total");
  first.release();
  first.release();
  assert.equal(limits.connections, 2);
  assert.ok(limits.open("a"));
});

test("limits: daily bytes, per client and in total, until the next day", () => {
  const { clock, limits } = createLimits();
  const a = limits.open("a");
  const b = limits.open("b");
  assert.equal(a.addBytes(99), true);
  assert.equal(a.addBytes(1), false);
  assert.equal(limits.refusal("a"), "client");
  assert.equal(limits.refusal("b"), null);
  assert.equal(b.addBytes(50), false);
  assert.equal(limits.refusal("c"), "total");
  clock.now += 24 * 3600_000;
  assert.equal(limits.refusal("a"), null);
  assert.equal(a.addBytes(10), true);
});

test("limits: memory stays bounded", () => {
  const { clock, limits } = createLimits();
  const active = limits.open("active");
  active.addBytes(1);
  for (let i = 0; i < 1000; i++) limits.takeToken(`client-${i}`);
  assert.equal(limits.trackedClients, 100);
  assert.equal(limits.takeToken("client-999") && limits.takeToken("client-999"), false);
  clock.now += 61_000;
  limits.sweep();
  assert.equal(limits.trackedClients, 1);
  active.release();
  limits.sweep();
  assert.equal(limits.trackedClients, 1, "kept while its bytes count");
  clock.now += 24 * 3600_000;
  limits.sweep();
  assert.equal(limits.trackedClients, 0);
});

test("config: defaults and local addresses", () => {
  const config = loadConfig({});
  assert.deepEqual([config.role, config.port, config.contentPort, config.host], ["both", 3000, 3001, "127.0.0.1"]);
  assert.deepEqual([config.appOrigin, config.contentOrigin, config.relayEnabled], [null, null, true]);
  assert.notEqual(config.tokenSecret, loadConfig({}).tokenSecret);
});

test("config: bare hostnames, Render hostname and separate roles", () => {
  const app = loadConfig({ ROLE: "app", RENDER_EXTERNAL_HOSTNAME: "a.onrender.com", CONTENT_ORIGIN: "c.onrender.com" });
  assert.deepEqual([app.appOrigin, app.contentOrigin, app.host], ["https://a.onrender.com", "https://c.onrender.com", "0.0.0.0"]);
  const content = loadConfig({
    ROLE: "content", RENDER_EXTERNAL_HOSTNAME: "c.onrender.com", APP_ORIGIN: "https://navio.example/", RELAY_ENABLED: "false",
    BLOCKED_HOSTS: "a.example, b.example",
  });
  assert.deepEqual([content.appOrigin, content.contentOrigin], ["https://navio.example", "https://c.onrender.com"]);
  assert.equal(content.relayEnabled, false);
  assert.deepEqual(content.blockedHosts, ["a.example", "b.example"]);
});

test("config: mistakes stop the start", () => {
  for (const env of [
    { ROLE: "x" }, { ROLE: "app" }, { ROLE: "content" }, { PORT: "abc" }, { PORT: "70000" }, { TRUST_PROXY_HOPS: "-1" },
    { APP_ORIGIN: "a.example", CONTENT_ORIGIN: "https://a.example" }, { APP_ORIGIN: "https://a.example/path" },
    { APP_ORIGIN: "ftp://a.example" }, { APP_ORIGIN: "a b" }, { TOKEN_SECRET: "short" }, { SOURCE_URL: "javascript:alert(1)" },
  ]) assert.throws(() => loadConfig(env), Error, JSON.stringify(env));
});

test("logs keep no error message", () => {
  const error = Object.assign(new Error("connect to secret.example failed\nsecret.example"), { code: "ECONNRESET" });
  const described = describeError(error);
  assert.match(described, /^Error ECONNRESET\n\s+at /);
  assert.doesNotMatch(described, /secret\.example/);
});
