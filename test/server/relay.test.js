import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import { test } from "node:test";
import { packet } from "@mercuryworkshop/wisp-js/server";
import { PUBLIC_IP, WispClient, connectWisp, openSocket, requestToken, startNavio, startTcp, tokenPath } from "./helpers.js";

const { close_reasons: reasons, stream_types: streamTypes } = packet;
const echo = (socket) => socket.pipe(socket);
const sha = (data) => createHash("sha256").update(data).digest("hex");

test("upgrade: only /wisp/<valid token>/ from the content origin", async (t) => {
  const navio = await startNavio(t);
  const path = await tokenPath(navio);
  const status = async (...args) => (await openSocket(navio, ...args)).status;
  for (const bad of [
    "/", "/wisp/", "/wisp", path.slice(0, -1), `${path}?x=1`, `${path}example.com:443`, `/x${path}`, `/${path}`, "/wisp/example.com:443", "/example.com:443",
  ]) assert.equal(await status(bad), 404, bad);
  assert.equal(await status("/wisp/abc.def/"), 403);
  assert.equal(await status(path.replace(/.\/$/, (end) => (end[0] === "A" ? "B/" : "A/"))), 403);
  for (const origin of [null, "null", "https://evil.example", navio.config.appOrigin, `${navio.origin}.evil.example`]) {
    assert.equal(await status(path, { origin }), 403, String(origin));
  }
  // Reusable, so that libcurl can reconnect.
  for (let i = 0; i < 2; i++) {
    const { ws } = await openSocket(navio, path);
    assert.ok(ws);
    ws.close();
  }
});

test("a token only works for the address that asked for it", async (t) => {
  const navio = await startNavio(t, { env: { TRUST_PROXY_HOPS: "1" } });
  const path = await tokenPath(navio, { "x-forwarded-for": "5.5.5.5" });
  assert.equal((await openSocket(navio, path, { headers: { "x-forwarded-for": "5.5.5.5, 6.6.6.6" } })).status, 403);
  assert.ok((await openSocket(navio, path, { headers: { "x-forwarded-for": "6.6.6.6, 5.5.5.5" } })).ws);
});

test("an upgrade may carry a shorter proxy chain than the token request", async (t) => {
  const navio = await startNavio(t, { env: { TRUST_PROXY_HOPS: "3" } });
  const path = await tokenPath(navio, { "x-forwarded-for": "5.5.5.5, 10.0.0.1, 10.0.0.2" });
  assert.ok((await openSocket(navio, path, { headers: { "x-forwarded-for": "5.5.5.5" } })).ws);
  assert.equal((await openSocket(navio, path, { headers: { "x-forwarded-for": "6.6.6.6" } })).status, 403);
  assert.equal((await openSocket(navio, path, { headers: { "x-forwarded-for": "5.5.5.5, 6.6.6.6" } })).status, 403);
  assert.equal((await openSocket(navio, path)).status, 403);
});

test("relays data both ways and reports the end of a stream", async (t) => {
  const navio = await startNavio(t, { target: await startTcp(t, echo) });
  const client = await connectWisp(navio);
  client.open(1, "Echo-Basic.example.", 80);
  client.write(1, "bonjour");
  await client.until(() => client.data.get(1)?.toString() === "bonjour");
  assert.deepEqual(navio.connections, [`${PUBLIC_IP}:80`]);
});

test("Wisp v2 handshake works", async (t) => {
  const navio = await startNavio(t, { target: await startTcp(t, echo) });
  const { ws } = await openSocket(navio, await tokenPath(navio), { protocols: ["wisp-v2"] });
  assert.equal(ws.protocol, "wisp-v2");
  const client = new WispClient(ws);
  client.send(5, 0, new packet.InfoPayload({ major_ver: 2, minor_ver: 0, extensions: new packet.WispBuffer(0) }));
  client.open(1, "echo-v2.example");
  client.write(1, "v2");
  await client.until(() => client.data.get(1)?.toString() === "v2");
});

test("an oversized Wisp v2 handshake is refused without blocking the server", async (t) => {
  const navio = await startNavio(t);
  const { ws } = await openSocket(navio, await tokenPath(navio), { protocols: ["wisp-v2"] });
  const closed = new Promise((resolve) => ws.on("close", resolve));
  const attack = Buffer.alloc(3 * 1024 * 1024);
  attack[0] = 5; // INFO
  attack[5] = 2; // major version, then only empty extensions
  const start = performance.now();
  ws.send(attack);
  await closed;
  assert.equal((await fetch(`${navio.content}/healthz`)).status, 200);
  assert.ok(performance.now() - start < 1500, "the event loop was blocked");
});

test("safe mode: search engines are reached through their filtered hosts, unless turned off", async (t) => {
  const lookups = [];
  const navio = await startNavio(t, { target: await startTcp(t, echo), dns: async (hostname) => { lookups.push(hostname); return [PUBLIC_IP]; } });
  const visit = async (suffix, hosts) => {
    lookups.length = 0;
    const { ws } = await openSocket(navio, (await tokenPath(navio)).replace(/\/$/, suffix));
    const client = new WispClient(ws);
    hosts.forEach((host, i) => { client.open(i + 1, host); client.write(i + 1, "x"); });
    await client.until(() => hosts.every((_, i) => client.data.get(i + 1)?.length === 1));
    ws.close();
    return [...lookups];
  };
  const hosts = ["duckduckgo.com", "WWW.Google.co.uk", "www.bing.com", "www.youtube.com", "accounts.google.com", "www.google.com.evil.example", "example.com"];
  assert.deepEqual(await visit("/", hosts), [
    "safe.duckduckgo.com", "forcesafesearch.google.com", "strict.bing.com", "restrictmoderate.youtube.com",
    "accounts.google.com", "www.google.com.evil.example", "example.com",
  ]);
  assert.deepEqual(await visit("~open/", ["duckduckgo.com", "www.google.com"]), ["duckduckgo.com", "www.google.com"]);
});

test("a large download arrives complete, then the stream closes", async (t) => {
  const body = randomBytes(24 * 1024 * 1024);
  const navio = await startNavio(t, { target: await startTcp(t, (socket) => socket.end(body)) });
  const client = await connectWisp(navio);
  client.open(1, "download.example");
  await client.until(() => client.closed.has(1), 20_000);
  assert.equal(client.closed.get(1), reasons.Voluntary);
  assert.equal(sha(client.data.get(1)), sha(body));
});

test("a large upload arrives complete", async (t) => {
  const body = randomBytes(8 * 1024 * 1024);
  const hash = createHash("sha256");
  let received = 0;
  const navio = await startNavio(t, {
    target: await startTcp(t, (socket) => socket.on("data", (chunk) => {
      hash.update(chunk);
      received += chunk.length;
      if (received === body.length) socket.end("ok");
    })),
  });
  const client = await connectWisp(navio);
  client.open(1, "upload.example");
  for (let i = 0; i < body.length; i += 65_536) client.write(1, body.subarray(i, i + 65_536));
  await client.until(() => client.data.get(1)?.toString() === "ok", 20_000);
  assert.equal(hash.digest("hex"), sha(body));
});

test("refuses UDP, other ports, addresses, local and blocked names, without any lookup", async (t) => {
  const lookups = [];
  const navio = await startNavio(t, {
    env: { BLOCKED_HOSTS: "bad.example *.worse.example", APP_ORIGIN: "navio-app.example", CONTENT_ORIGIN: "navio-content.example", HOST: "127.0.0.1" },
    dns: async (hostname) => { lookups.push(hostname); return [PUBLIC_IP]; },
  });
  const client = await connectWisp(navio);
  const refused = [
    ["ok.example", 443, streamTypes.UDP], ["ok.example", 22], ["ok.example", 8080], ["ok.example", 0], ["8.8.8.8", 443], ["127.0.0.1", 80],
    ["[::1]", 80], ["::1", 80], ["2130706433", 80], ["0x7f.1", 80], ["localhost", 80], ["x.localhost", 80], ["navio-content", 80],
    ["metadata.google.internal", 80], ["bad.example", 443], ["www.BAD.example.", 443], ["a.worse.example", 443],
    ["navio-app.example", 443], ["navio-content.example", 443], ["", 443],
  ];
  refused.forEach(([hostname, port, type], index) => client.open(index + 1, hostname, port, type));
  await client.until(() => client.closed.size === refused.length);
  for (const reason of client.closed.values()) assert.equal(reason, reasons.HostBlocked);
  assert.deepEqual([lookups, navio.connections], [[], []]);
});

test("names that resolve to non-public addresses are never connected to", async (t) => {
  const addresses = [
    ["127.0.0.1"], ["10.0.0.1"], ["169.254.169.254"], ["::1"], ["::ffff:127.0.0.1"], ["::7f00:1"], ["64:ff9b::a9fe:a9fe"], ["64:ff9b:1::a00:1"],
    ["2002:7f00:1::"], ["2001::1"], ["fec0::1"], ["fd00:ec2::254"], ["fe80::1"], [], ["not-an-address"],
  ];
  const navio = await startNavio(t, { dns: async (hostname) => addresses[Number(/\d+/.exec(hostname)[0])] });
  const client = await connectWisp(navio);
  addresses.forEach((_, index) => client.open(index + 1, `private-${index}.example`));
  await client.until(() => client.closed.size === addresses.length);
  assert.deepEqual(navio.connections, []);
});

test("the address checked is the address connected to, even if DNS changes its answer", async (t) => {
  let calls = 0;
  const navio = await startNavio(t, {
    target: await startTcp(t, echo),
    dns: async () => (++calls === 1 ? ["10.0.0.1", "1.2.3.4"] : ["127.0.0.1"]),
  });
  const client = await connectWisp(navio);
  client.open(1, "rebinding.example");
  client.write(1, "x");
  await client.until(() => client.data.has(1));
  assert.deepEqual([calls, navio.connections], [1, ["1.2.3.4:443"]]);
});

test("connection limit per client, freed on close", async (t) => {
  const navio = await startNavio(t, { env: { RELAY_CONNECTIONS_PER_IP: "2" } });
  const path = await tokenPath(navio);
  const first = await openSocket(navio, path);
  assert.ok((await openSocket(navio, path)).ws);
  assert.equal((await openSocket(navio, path)).status, 429);
  assert.equal((await requestToken(navio)).status, 429);
  first.ws.close();
  await new Promise((resolve) => first.ws.on("close", resolve));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok((await openSocket(navio, path)).ws);
});

test("connection limit in total", async (t) => {
  const navio = await startNavio(t, { env: { RELAY_CONNECTIONS_TOTAL: "1", TRUST_PROXY_HOPS: "1" } });
  const headers = { "x-forwarded-for": "6.6.6.6" };
  const path = await tokenPath(navio, headers);
  await connectWisp(navio, { "x-forwarded-for": "5.5.5.5" });
  assert.equal((await openSocket(navio, path, { headers })).status, 503);
  assert.equal((await requestToken(navio, headers)).status, 503);
});

test("the daily byte cap ends the connection and refuses new ones", async (t) => {
  let closed = 0;
  const navio = await startNavio(t, {
    env: { RELAY_MB_PER_IP_PER_DAY: "1" },
    target: await startTcp(t, (socket) => {
      socket.on("close", () => closed++);
      const timer = setInterval(() => socket.write(Buffer.alloc(100_000)), 1);
      socket.on("close", () => clearInterval(timer));
    }),
  });
  const client = await connectWisp(navio);
  client.open(1, "quota-a.example");
  client.open(2, "quota-b.example");
  assert.equal(await client.socketClosed, 1008);
  assert.ok((client.data.get(1)?.length ?? 0) + (client.data.get(2)?.length ?? 0) <= 1024 * 1024);
  await client.until(() => closed === 2);
  const refused = await requestToken(navio);
  assert.equal(refused.status, 429);
  assert.equal((await refused.json()).code, "client");
});

test("streams per connection are limited", async (t) => {
  const navio = await startNavio(t, { env: { RELAY_STREAMS_PER_CONNECTION: "3" }, dns: () => new Promise(() => {}) });
  const client = await connectWisp(navio);
  for (let id = 1; id <= 5; id++) client.open(id, `many-${id}.example`);
  await client.until(() => client.closed.size === 2);
  assert.deepEqual([...client.closed], [[4, reasons.ConnThrottled], [5, reasons.ConnThrottled]]);
});

test("uploads to a destination that does not read are cut, not kept in memory", async (t) => {
  const navio = await startNavio(t, { target: await startTcp(t, (socket) => socket.pause()) });
  const client = await connectWisp(navio);
  client.open(1, "slow-reader.example");
  const chunk = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 60; i++) client.write(1, chunk);
  await client.until(() => client.closed.has(1), 15_000);
  assert.equal(client.closed.get(1), reasons.ConnThrottled);
});

test("malformed and oversized messages do not stop the server", async (t) => {
  const navio = await startNavio(t, { target: await startTcp(t, echo) });
  const client = await connectWisp(navio);
  for (const bytes of [[], [1], [9, 1, 0, 0, 0], [1, 1, 0, 0, 0, 1], [2, 7, 0, 0, 0, 1], [4, 1, 0, 0, 0], [1, 0, 0, 0, 0, 1, 80, 0, 97]]) {
    client.ws.send(Buffer.from(bytes));
  }
  client.ws.send("text");
  client.open(1, "after-garbage.example");
  client.write(1, "ok");
  await client.until(() => client.data.has(1));
  client.ws.send(Buffer.alloc(5 * 1024 * 1024));
  assert.equal(await client.socketClosed, 1009);
  // A raw protocol error, then a normal client.
  const { port } = new URL(navio.content);
  const path = await tokenPath(navio);
  const raw = net.connect(Number(port), "127.0.0.1");
  raw.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nOrigin: ${navio.origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
  await new Promise((resolve) => raw.once("data", resolve));
  raw.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  await new Promise((resolve) => raw.once("close", resolve));
  assert.ok(await connectWisp(navio));
});
