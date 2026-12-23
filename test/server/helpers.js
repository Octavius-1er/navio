import { createRequire } from "node:module";
import net from "node:net";
import { packet } from "@mercuryworkshop/wisp-js/server";
import { loadConfig } from "../../server/config.js";
import { startServers } from "../../server/index.js";

const { WebSocket } = createRequire(import.meta.resolve("@mercuryworkshop/wisp-js/server"))("ws");
const { WispPacket, WispBuffer, ConnectPayload, DataPayload, stream_types: streamTypes } = packet;

export const PUBLIC_IP = "93.184.215.14";

/**
 * Navio on free ports. The checks are the real ones; only the network is replaced:
 * every name resolves through `dns`, and allowed connections go to `target` on this machine.
 */
export async function startNavio(t, { env = {}, dns = async () => [PUBLIC_IP], target } = {}) {
  const connections = [];
  const navio = await startServers(loadConfig({ PORT: "0", CONTENT_PORT: "0", ...env }), {
    dns,
    connect: ({ host, port }) => {
      connections.push(`${host}:${port}`);
      return net.connect({ host: "127.0.0.1", port: target });
    },
  });
  t.after(() => navio.close(100));
  return {
    ...navio,
    connections,
    app: `http://127.0.0.1:${navio.appPort}`,
    content: `http://127.0.0.1:${navio.contentPort}`,
    origin: navio.config.contentOrigin,
  };
}

export async function startTcp(t, onConnection) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    onConnection(socket);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return server.address().port;
}

export const requestToken = (navio, headers = {}) =>
  fetch(`${navio.content}/relay-token`, { method: "POST", headers: { origin: navio.origin, ...headers } });

export const tokenPath = async (navio, headers) => (await (await requestToken(navio, headers)).json()).path;

/** Opens a WebSocket. Resolves to {ws} or, when the upgrade is refused, {status}. */
export function openSocket(navio, path, { origin = navio.origin, headers = {}, protocols = [] } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(navio.content.replace("http", "ws") + path, protocols, {
      headers: { ...(origin === null ? {} : { origin }), ...headers },
    });
    ws.binaryType = "arraybuffer";
    ws.on("error", () => resolve({ status: 0 }));
    ws.on("unexpected-response", (req, res) => { res.resume(); resolve({ status: res.statusCode }); });
    ws.on("open", () => resolve({ ws }));
  });
}

/** A minimal Wisp v1 client. */
export class WispClient {
  constructor(ws) {
    this.ws = ws;
    this.data = new Map();
    this.closed = new Map();
    this.waiters = [];
    this.socketClosed = new Promise((resolve) => ws.on("close", (code) => { this.code = code; this.wake(); resolve(code); }));
    ws.on("message", (raw) => {
      const { type, stream_id: id, payload } = WispPacket.parse_all(new WispBuffer(new Uint8Array(raw)));
      if (type === DataPayload.type) this.data.set(id, Buffer.concat([this.data.get(id) ?? Buffer.alloc(0), payload.data.bytes]));
      if (type === 4) this.closed.set(id, payload.reason);
      this.wake();
    });
  }
  wake() { for (const waiter of this.waiters) waiter(); }
  send(type, id, payload) {
    this.ws.send(new WispPacket({ type, stream_id: id, payload }).serialize().bytes);
  }
  open(id, hostname, port = 443, streamType = streamTypes.TCP) {
    this.send(ConnectPayload.type, id, new ConnectPayload({ stream_type: streamType, port, hostname }));
  }
  write(id, data) {
    this.send(DataPayload.type, id, new DataPayload({ data: new WispBuffer(new Uint8Array(Buffer.from(data))) }));
  }
  async until(condition, timeout = 5000) {
    const deadline = Date.now() + timeout;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("timed out");
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 50);
        this.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
      this.waiters = [];
    }
  }
}

export async function connectWisp(navio, headers) {
  const { ws, status } = await openSocket(navio, await tokenPath(navio, headers), { headers });
  if (!ws) throw new Error(`upgrade refused: ${status}`);
  return new WispClient(ws);
}
