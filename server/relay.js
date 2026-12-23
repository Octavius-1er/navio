// The Wisp relay: wisp-js speaks the protocol, this file decides who may use it and for what.
import { createRequire } from "node:module";
import { Resolver, lookup } from "node:dns/promises";
import net from "node:net";
import { server as wisp, logging, packet } from "@mercuryworkshop/wisp-js/server";
import { isAllowedHostname, isPublicAddress, normalizeHostname } from "./addresses.js";
import { addressKey, cleanAddress, clientKey } from "./client-ip.js";
import { count, describeError, log } from "./log.js";
import { RelaySocket } from "./relay-socket.js";
import { safeHost } from "./safe-search.js";
import { verifyToken } from "./token.js";

// The `ws` that wisp-js itself depends on. Its own instance cannot be used: it accepts
// messages of 100 MB, enough to exhaust the memory of a small server.
const { WebSocketServer } = createRequire(import.meta.resolve("@mercuryworkshop/wisp-js/server"))("ws");

const { stream_types: streamTypes, close_reasons: closeReasons, packet_types: packetTypes } = packet;
const PORTS = [80, 443];
const MAX_MESSAGE = 4 * 1024 * 1024;
const MAX_HANDSHAKE = 4096;
const MAX_PENDING_PER_CONNECTION = 32 * 1024 * 1024;
const MAX_PENDING_TOTAL = 128 * 1024 * 1024;
const MAX_CLIENT_BUFFER = 4 * 1024 * 1024;
const PING_SECONDS = 25;
const DEAD_AFTER = 80_000;
// Helps to set up a new host: which X-Forwarded-For entry, if any, the token was made for. Never an address.
let badTokens = 0;
function reportBadToken(config, req, token) {
  if (badTokens >= 3) return;
  badTokens++;
  const header = req.headers["x-forwarded-for"];
  const entries = header ? header.split(",") : [];
  const matches = entries.map((_, i) => i + 1)
    .filter((hop) => verifyToken(config.tokenSecret, token, addressKey(cleanAddress(entries[entries.length - hop]))));
  const direct = verifyToken(config.tokenSecret, token, addressKey(cleanAddress(req.socket.remoteAddress)));
  log(`refused connection: X-Forwarded-For has ${entries.length} entries, token matches entry ${matches.join(",") || "none"} ` +
    `from the right, direct address ${direct ? "matches" : "differs"}`);
}

// "~open" is added by the shell when the visitor turned safe mode off. A preference, not a permission: not signed.
const TOKEN_PATH = /^\/wisp\/([A-Za-z0-9._-]{1,128})(~open)?\/$/;

/** Public addresses only, IPv4 first. Throws if there is none. */
export function createResolver() {
  const resolver = new Resolver({ timeout: 3000, tries: 2 });
  const query = async (hostname) => {
    const errors = [];
    for (const resolve of ["resolve4", "resolve6"]) {
      try {
        const address = (await resolver[resolve](hostname)).find(isPublicAddress);
        if (address) return [address];
      } catch (error) {
        errors.push(error.code);
      }
    }
    // No DNS server is configured for c-ares: use the system resolver.
    if (errors.includes("ECONNREFUSED")) {
      return (await lookup(hostname, { all: true, order: "ipv4first" })).map((entry) => entry.address);
    }
    return [];
  };
  return query;
}

const publicOnly = (resolve) => async (hostname) => {
  const address = (await resolve(hostname)).find(isPublicAddress);
  if (!address) throw new Error("no public address");
  return address;
};

function configureWisp(config, resolve) {
  logging.set_level(logging.NONE); // its messages contain destinations and addresses
  Object.assign(wisp.options, {
    allow_tcp_streams: true,
    allow_udp_streams: false,
    allow_direct_ip: false,
    allow_private_ips: false,
    allow_loopback_ips: false,
    port_whitelist: PORTS,
    stream_limit_total: config.limits.streamsPerConnection,
    stream_limit_per_host: 20,
    parse_real_ip: false,
    dns_method: publicOnly(resolve),
  });
}

class RelayConnection extends wisp.ServerConnection {
  constructor(ws, session, options) {
    super(ws, "/wisp/", options);
    this.session = session;
    this.ws.send_buffer_size = MAX_CLIENT_BUFFER;
  }

  // wisp-js copies the rest of the message for every extension it reads: a few MB of
  // tiny extensions would block the whole process. Real clients send a few bytes.
  async setup_wisp_v2() {
    const socket = this.ws;
    socket.recv = async () => {
      delete socket.recv; // only the first message
      const data = await socket.recv();
      if (data != null && (typeof data === "string" || data.byteLength > MAX_HANDSHAKE)) {
        count("handshake_refused");
        return null; // wisp-js then gives up and closes the connection
      }
      return data;
    };
    await super.setup_wisp_v2();
  }

  route_packet(buffer) {
    if (this.session.dead) return;
    if (buffer.size >= 5 && buffer.view.getUint8(0) === packetTypes.DATA) {
      const id = buffer.view.getUint32(1, true);
      const stream = this.streams[id];
      if (stream && !stream.socket.reserveUpload(buffer.size - 5)) {
        count("upload_overflow");
        this.close_stream(id, closeReasons.ConnThrottled);
        return;
      }
    }
    super.route_packet(buffer);
  }

  // Everything that can be decided without DNS is decided here, before any lookup.
  create_stream(id, type, rawHostname, port) {
    const hostname = normalizeHostname(rawHostname);
    let refusal = null;
    if (type !== streamTypes.TCP || !PORTS.includes(port) || !isAllowedHostname(hostname, this.session.blockedHosts)) {
      refusal = closeReasons.HostBlocked;
      count("stream_blocked");
    } else if (Object.keys(this.streams).length >= wisp.options.stream_limit_total || !this.session.slot.takeStream()) {
      refusal = closeReasons.ConnThrottled;
      count("stream_throttled");
    }
    if (refusal) this.send_close_packet(id, refusal);
    else super.create_stream(id, type, this.session.safe ? safeHost(hostname) : hostname, port);
  }
}

const STATUS = { 403: "Forbidden", 404: "Not Found", 429: "Too Many Requests", 503: "Service Unavailable" };

function refuse(socket, status, event) {
  count(event);
  socket.end(`HTTP/1.1 ${status} ${STATUS[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

/** `dns(hostname)` returns a list of addresses and `connect({host, port})` a socket; tests replace them. */
export function createRelay({ config, limits, dns = createResolver(), connect = net.connect }) {
  configureWisp(config, dns);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false, clientTracking: false });
  const blockedHosts = [
    ...config.blockedHosts.map((host) => normalizeHostname(host).replace(/^\*?\./, "")),
    ...[config.appOrigin, config.contentOrigin].map((origin) => new URL(origin).hostname),
  ];
  const sessions = new Set();
  let pendingTotal = 0;
  let closing = false;

  function createSession(slot, safe) {
    const session = {
      slot,
      safe,
      blockedHosts,
      connect,
      dead: false,
      lastSeen: Date.now(),
      pending: 0,
      addPending(size) {
        session.pending += size;
        pendingTotal += size;
        return session.pending <= MAX_PENDING_PER_CONNECTION && pendingTotal <= MAX_PENDING_TOTAL;
      },
      countBytes(size) {
        if (session.dead) return false;
        if (slot.addBytes(size)) return true;
        count("quota_reached");
        session.stop(1008, "quota");
        return false;
      },
      stop(code, reason) {
        if (session.dead) return;
        session.dead = true;
        for (const stream of Object.values(session.connection.streams)) stream.socket.close();
        session.ws.close(code, reason);
        setTimeout(() => session.ws.terminate(), 2000).unref();
      },
    };
    return session;
  }

  async function run(ws, slot, version, safe) {
    const session = createSession(slot, safe);
    session.ws = ws;
    const seen = () => { session.lastSeen = Date.now(); };
    ws.on("message", seen);
    ws.on("pong", seen);
    ws.on("error", () => {}); // "close" always follows
    const connection = new RelayConnection(ws, session, {
      wisp_version: version,
      ping_interval: PING_SECONDS,
      // A plain function on purpose: `new` then returns the RelaySocket.
      TCPSocket: function (hostname, port) { return new RelaySocket(hostname, port, session); },
    });
    session.connection = connection;
    sessions.add(session);
    try {
      await connection.setup();
      await connection.run();
    } catch (error) {
      count("connection_failed");
      if (error?.constructor?.name !== "HandshakeError") log(`relay connection failed: ${describeError(error)}`);
      await connection.cleanup();
    } finally {
      sessions.delete(session);
    }
  }

  const heartbeat = setInterval(() => {
    for (const session of sessions) {
      if (Date.now() - session.lastSeen > DEAD_AFTER) session.ws.terminate();
    }
  }, 30_000).unref();

  return {
    handleUpgrade(req, socket, head) {
      socket.on("error", () => {});
      const [, token, open] = TOKEN_PATH.exec(req.url) ?? [];
      if (!token) return refuse(socket, 404, "upgrade_bad_path");
      if (!config.relayEnabled || closing) return refuse(socket, 503, "upgrade_disabled");
      if (req.headers.origin !== config.contentOrigin) return refuse(socket, 403, "upgrade_bad_origin");
      const key = clientKey(req, config.trustProxyHops);
      if (!verifyToken(config.tokenSecret, token, key)) {
        reportBadToken(config, req, token);
        return refuse(socket, 403, "upgrade_bad_token");
      }
      const slot = limits.open(key);
      if (!slot) return refuse(socket, limits.refusal(key) === "client" ? 429 : 503, "upgrade_limited");
      socket.once("close", slot.release);
      if (socket.destroyed) return slot.release();
      count("connection_opened");
      // As in wisp-js: a client that offers a subprotocol speaks Wisp v2.
      const version = req.headers["sec-websocket-protocol"] ? 2 : 1;
      wss.handleUpgrade(req, socket, head, (ws) => run(ws, slot, version, !open));
    },
    close() {
      closing = true;
      clearInterval(heartbeat);
      for (const session of [...sessions]) session.stop(1001, "restart");
    },
  };
}
