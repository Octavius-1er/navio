// Connection to the relay: tokens, renewal, and recovery when it drops or refuses us.
import { sleep, withTimeout } from "./util.js";

const BACKOFF = [0, 1000, 2000, 4000, 8000, 15_000];
const COOL_DOWN = 10_000; // after a failed recovery, fail at once for this long instead of piling up attempts
const REFUSAL_HOLD = 3000;
const QUOTA_REACHED = 1008, SERVER_RESTART = 1001; // close codes of server/relay.js

const NO_ANSWER = "Le relais de Navio ne répond pas. Vérifiez votre connexion, puis réessayez.";
/** What the user reads when the server refuses, by `code`. Trying again at once would not help. */
const REFUSALS = {
  disabled: "Le relais de Navio est désactivé pour le moment.",
  total: "Navio est saturé pour le moment. Réessayez plus tard.",
  client: "La limite d’utilisation de Navio est atteinte pour votre connexion. Fermez des onglets de Navio ou réessayez plus tard.",
  rate: "Trop de demandes en peu de temps. Réessayez dans une minute.",
  origin: "Le relais de Navio refuse cette adresse. Le site est mal configuré.",
  code_required: "Ce Navio est réservé. Écrivez son code d’accès. Ce n’est pas le mot de passe de votre coffre.",
  code_wrong: "Ce code d’accès n’est pas le bon. Réessayez.",
};
const DENIED = new Set(["code_required", "code_wrong"]);
const FIRST_PACKET = 10_000;
const REPEATABLE = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The relay failed, not the site. `message` is for the user. `unsent`: the request never left the browser.
 * `final`: do not try again before `pause` milliseconds.
 */
export class RelayDown extends Error {
  constructor(message = NO_ANSWER, { unsent = false, final = false, pause = COOL_DOWN, denied = false, cause } = {}) {
    super(message, { cause });
    Object.assign(this, { unsent, final, pause, denied });
  }
}
const quotaReached = () => new RelayDown(REFUSALS.client, { final: true, pause: 60_000 });

// libcurl opens its own WebSocket and does not report a refused one: requests would then wait for ever.
// This class only observes the sockets that go to a relay address.
const links = new Map();
const NativeWebSocket = globalThis.WebSocket;
globalThis.WebSocket = class WebSocket extends NativeWebSocket {
  constructor(url, protocols) {
    super(url, protocols);
    links.get(String(url))?.watch(this);
  }
};

async function requestToken(code) {
  let response, body;
  try {
    const headers = code ? { "x-navio-code": encodeURIComponent(code.toWellFormed()) } : {};
    response = await fetch("/relay-token", { method: "POST", headers, cache: "no-store", signal: AbortSignal.timeout(10_000) });
    body = await response.json();
  } catch (cause) { throw new RelayDown(NO_ANSWER, { cause }); } // offline, restarting, or a host's own error page
  if (!response.ok) {
    if (!Object.hasOwn(REFUSALS, body?.code)) throw new RelayDown(NO_ANSWER, { cause: response.status });
    const seconds = Number(response.headers.get("retry-after"));
    throw new RelayDown(REFUSALS[body.code], { final: true, pause: seconds > 0 ? Math.min(seconds, 120) * 1000 : COOL_DOWN, denied: DENIED.has(body.code) });
  }
  const { path } = body;
  const life = body.expiresAt - (Date.parse(response.headers.get("date")) || Date.now()); // the clock here may be wrong
  if (typeof path !== "string" || !/^\/wisp\/[\w.~-]+\/$/.test(path) || !(life > 0)) {
    throw new RelayDown(NO_ANSWER, { cause: "unexpected token" });
  }
  return { path, expiresAt: Date.now() + life };
}

/** One token, with the libcurl session that uses it. */
class Link {
  state = "ok"; // or "refused" (needs a new token), "restarted", "quota"
  channels = 0; // WebSockets of pages
  #live = false;
  #drops = 0;
  #sockets = new Set();
  #waiting = new Set();

  constructor({ path, expiresAt }, safe, onQuota) {
    this.onQuota = onQuota;
    this.safe = safe;
    this.url = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${safe ? path : path.replace(/\/$/, "~open/")}`; // server/relay.js, TOKEN_PATH
    this.expiresAt = expiresAt;
    this.renewAt = expiresAt - Math.min(300_000, (expiresAt - Date.now()) * 0.2);
    this.client = new LibcurlTransport.LibcurlClient({ wisp: this.url });
    links.set(this.url, this);
  }

  /** Checks that the relay accepts the token, then prepares libcurl. */
  async open() {
    await new Promise((resolve, reject) => {
      const probe = new WebSocket(this.url);
      const off = this.track(reject);
      probe.addEventListener("message", () => { off(); resolve(); probe.close(); }, { once: true });
    });
    await withTimeout(this.client.init(), 30_000, new Error("libcurl n’a pas démarré"));
  }

  watch(socket) {
    let accepted = false;
    this.#sockets.add(socket);
    const timer = setTimeout(() => socket.close(), FIRST_PACKET);
    socket.addEventListener("message", () => { accepted = this.#live = true; clearTimeout(timer); }, { once: true });
    socket.addEventListener("close", ({ code }) => {
      clearTimeout(timer);
      this.#sockets.delete(socket);
      if (accepted) { this.#live = false; this.#drops++; }
      if (code === QUOTA_REACHED) {
        this.state = "quota";
        this.onQuota(this);
      } else if (code === SERVER_RESTART) this.state = "restarted";
      else if (!accepted) this.state = "refused"; // browsers hide the status: the next token request explains it
      if (accepted && code !== QUOTA_REACHED) return; // libcurl ends its own requests
      for (const fail of [...this.#waiting]) fail(code === QUOTA_REACHED ? quotaReached() : new RelayDown());
    }, { once: true });
  }

  /** `fail` is called if the relay refuses us before the returned function is. */
  track(fail) {
    this.#waiting.add(fail);
    return () => this.#waiting.delete(fail);
  }

  async request(args) {
    const drops = this.#drops, live = this.#live;
    let off;
    try {
      return await new Promise((resolve, reject) => {
        off = this.track((error) => { error.unsent = !live; reject(error); });
        this.client.request(...args).then(resolve, reject);
      });
    } catch (error) {
      if (error instanceof RelayDown || this.#drops === drops) throw error;
      throw this.state === "quota" ? quotaReached() : new RelayDown(NO_ANSWER, { cause: error });
    } finally { off(); }
  }

  forget() { if (links.get(this.url) === this) links.delete(this.url); }

  /** Frees everything once its last download and WebSocket are over. */
  async retire() {
    this.forget();
    const limit = Date.now() + (this.state === "ok" ? 1_800_000 : 1000);
    while ((this.client.session?.active_requests > 0 || this.channels > 0) && Date.now() < limit) await sleep(5000);
    try { this.client.session?.close(); } catch { /* already closed */ }
    for (const socket of this.#sockets) socket.close();
  }
}

export class Relay {
  #link = null;
  #recovering = null;
  #failure = null;
  #timer = 0;
  #safe = true;
  #code = "";
  #wake = () => {};
  transport = null;

  /** `onTransport(transport)`: the connection was replaced. `onQuota(message)`: nothing more can be loaded for now. */
  constructor({ onTransport, onQuota, onDenied }) {
    this.onDenied = onDenied;
    this.onTransport = onTransport;
    this.onQuota = onQuota;
    addEventListener("online", () => { this.#failure = null; this.#wake(); });
  }

  /** The user asks again: forget the last failure and end the current pause. A clear refusal holds for a moment. */
  retry() {
    if (this.#failure && (!this.#failure.error.final || Date.now() - this.#failure.at > REFUSAL_HOLD)) this.#failure = null;
    this.#wake();
  }

  start() { return this.#recover(); }

  /** The access code of a private Navio, kept in memory only. */
  setCode(code) {
    this.#code = code;
    this.#failure = null;
  }

  /** Safe mode: the relay locks adult results out of search engines. Nothing new uses the previous connection. */
  setSafe(safe) {
    if (safe === this.#safe) return;
    this.#safe = safe;
    this.#failure = null;
    this.healthy().catch(() => {}); // the next request reports the failure
  }

  /** A usable link. Waits for a recovery in progress and starts one when needed. */
  async healthy() {
    if (this.#recovering) {
      const link = await this.#recovering;
      return link.safe === this.#safe ? link : this.healthy(); // the setting changed meanwhile
    }
    const link = this.#link;
    return link?.state === "ok" && link.safe === this.#safe && Date.now() < link.expiresAt ? link : this.#recover();
  }

  #recover() {
    if (this.#failure && Date.now() < this.#failure.until) return Promise.reject(this.#failure.error);
    // After a restart every shell comes back at the same time: skip the attempt without delay.
    this.#recovering ??= this.#connect(this.#link?.state === "restarted" ? BACKOFF.slice(1) : BACKOFF).then(
      (link) => { this.#failure = null; this.#adopt(link); return link; },
      (error) => { this.#fail(error); throw error; },
    ).finally(() => { this.#recovering = null; });
    return this.#recovering;
  }

  #fail(error) {
    this.#failure = { error, at: Date.now(), until: Date.now() + error.pause };
    if (error.denied) this.onDenied?.(error.message);
  }

  #quota(link) {
    if (link !== this.#link) return;
    const error = quotaReached();
    this.#fail(error);
    this.onQuota(error.message);
  }

  async #connect(delays) {
    let last;
    for (const delay of delays) {
      if (delay) await Promise.race([sleep(delay * (0.75 + Math.random() / 2)), new Promise((resolve) => { this.#wake = resolve; })]);
      let link;
      try {
        link = new Link(await requestToken(this.#code), this.#safe, (which) => this.#quota(which));
        await link.open();
        return link;
      } catch (error) {
        link?.forget();
        if (error.final) throw error;
        last = error;
      }
    }
    throw last instanceof RelayDown ? last : new RelayDown(NO_ANSWER, { cause: last });
  }

  #adopt(link) {
    const old = this.#link;
    this.#link = link;
    this.transport = new RelayTransport(this);
    this.onTransport(this.transport);
    if (old && old !== link) void old.retire();
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#renew(link), Math.max(link.renewAt - Date.now(), 1000));
  }

  /** Swaps the token early. On failure the current one still works, so try again later. */
  async #renew(link) {
    if (link !== this.#link || this.#recovering) return;
    try {
      const next = await this.#connect([0]);
      if (link === this.#link && next.safe === this.#safe) this.#adopt(next);
      else void next.retire();
    } catch {
      if (link === this.#link) this.#timer = setTimeout(() => this.#renew(link), Math.max((link.expiresAt - Date.now()) / 4, 5000));
    }
  }
}

/** What Scramjet talks to: libcurl, plus retries when the relay is at fault. */
class RelayTransport {
  ready = true;
  #relay;
  constructor(relay) { this.#relay = relay; }
  async init() {}

  async request(remote, method, body, headers, signal) {
    if (body instanceof ReadableStream) body = await new Response(body).arrayBuffer(); // a stream could not be sent twice
    for (let attempt = 0; ; attempt++) {
      const link = await this.#relay.healthy();
      try {
        return await link.request([remote, method, body, headers, signal]);
      } catch (error) {
        const again = error instanceof RelayDown && !error.final && (error.unsent || REPEATABLE.has(method.toUpperCase()));
        if (!again || attempt >= 2) throw error;
      }
    }
  }

  connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror) {
    let socket = null, closed = false, settled = false, off = () => {}, left = () => {};
    const settle = () => { off(); const first = !settled; settled = true; return first; };
    const fail = () => { if (settle()) onerror(""); };
    this.#relay.healthy().then((link) => {
      if (closed) return;
      off = link.track(fail);
      link.channels++;
      left = () => { left = () => {}; link.channels--; };
      socket = link.client.connect(url, protocols, requestHeaders,
        (...args) => { if (settle()) onopen(...args); }, onmessage,
        (...args) => { left(); fail(); onclose(...args); }, () => { left(); fail(); });
    }).catch(fail);
    return [(data) => socket?.[0](data), (code, reason) => { closed = true; off(); left(); socket?.[1](code, reason); }];
  }
}
