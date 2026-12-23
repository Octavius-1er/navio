// The TCP socket wisp-js uses for each stream, in place of its own NodeTCPSocket.
// It checks the address it connects to, counts bytes, and bounds memory and time.
import { isPublicAddress } from "./addresses.js";

const CONNECT_TIMEOUT = 15_000;
const IDLE_TIMEOUT = 10 * 60_000;
const LINGER = 5_000;
const MAX_QUEUED = 256 * 1024;

export class RelaySocket {
  #session;
  #socket = null;
  #chunks = [];
  #queued = 0;
  #ended = false;
  #closed = false;
  #wake = null;
  #pendingUpload = 0;

  constructor(hostname, port, session) {
    this.hostname = hostname; // wisp-js reads it to count streams per host
    this.port = port;
    this.#session = session;
  }

  // `address` is the one wisp-js resolved and checked; no other lookup happens after this.
  async connect(address) {
    if (this.#closed) throw new Error("closed before connecting");
    if (!isPublicAddress(address)) throw new Error("address not allowed");
    const socket = this.#session.connect({ host: address, port: this.port });
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.setTimeout(CONNECT_TIMEOUT, () => socket.destroy());
    socket.on("error", () => {}); // "close" always follows
    socket.on("data", (chunk) => this.#receive(chunk));
    socket.on("end", () => this.#finish());
    await new Promise((resolve, reject) => {
      socket.once("connect", () => {
        socket.setTimeout(IDLE_TIMEOUT);
        resolve();
      });
      socket.once("close", () => {
        this.#finish();
        reject(new Error("connection failed")); // no effect once connected
      });
    });
  }

  #receive(chunk) {
    if (this.#closed || !this.#session.countBytes(chunk.length)) return;
    this.#chunks.push(chunk);
    this.#queued += chunk.length;
    if (this.#queued >= MAX_QUEUED) this.#socket.pause();
    this.#wake?.();
  }

  #finish() {
    this.#ended = true;
    this.#wake?.();
  }

  /** Next chunk, or null once the remote side is done and everything was read. */
  async recv() {
    while (this.#chunks.length === 0) {
      if (this.#ended || this.#closed) return null;
      await new Promise((resolve) => { this.#wake = resolve; });
      this.#wake = null;
    }
    const chunk = this.#chunks.shift();
    this.#queued -= chunk.length;
    if (this.#queued < MAX_QUEUED / 2 && this.#socket.isPaused()) this.#socket.resume();
    return chunk;
  }

  /** Called when data for this stream arrives, before it is queued. False if too much is waiting. */
  reserveUpload(size) {
    this.#pendingUpload += size;
    return this.#session.addPending(size);
  }

  async send(data) {
    if (this.#closed || !this.#session.countBytes(data.length)) return;
    await new Promise((resolve) => this.#socket.write(data, resolve));
    if (this.#closed) return; // close() already gave everything back
    this.#pendingUpload -= data.length;
    this.#session.addPending(-data.length);
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#session.addPending(-this.#pendingUpload);
    this.#chunks = [];
    this.#wake?.();
    const socket = this.#socket;
    if (!socket || socket.destroyed) return;
    if (socket.connecting) return socket.destroy();
    // Let queued writes go out, but do not wait for ever.
    const timer = setTimeout(() => socket.destroy(), LINGER);
    socket.once("close", () => clearTimeout(timer));
    socket.end(() => socket.destroy());
  }

  // wisp-js calls these around each packet; recv() already does the work.
  pause() {}
  resume() {}
}
