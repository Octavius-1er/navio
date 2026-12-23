// In-memory limits, per client key and for the whole server. Days are UTC days.
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WRONG_CODES_PER_MINUTE = 5;

export class Limits {
  #clients = new Map(); // least recently used first
  #total = { connections: 0, bytes: 0, day: 0 };

  constructor(config, now = Date.now) {
    this.config = config;
    this.now = now;
  }

  get trackedClients() { return this.#clients.size; }
  get connections() { return this.#total.connections; }

  /** True if this client may be given one more token this minute. */
  takeToken(key) {
    return this.#take(this.#client(key), "tokens", this.config.tokensPerMinute);
  }

  /** False once this client has sent too many wrong access codes this minute. */
  mayGuess(key) {
    const client = this.#client(key);
    return client.minute !== Math.floor(this.now() / MINUTE) || !(client.guesses >= WRONG_CODES_PER_MINUTE);
  }

  wrongGuess(key) { this.#take(this.#client(key), "guesses", WRONG_CODES_PER_MINUTE); }

  /** Why the client may not use the relay right now: "client", "total" or null. */
  refusal(key) {
    if (this.#bytes(this.#total) >= this.config.bytesTotalPerDay) return "total";
    if (this.#total.connections >= this.config.connectionsTotal) return "total";
    const client = this.#clients.get(key);
    if (!client) return null;
    if (this.#bytes(client) >= this.config.bytesPerIpPerDay) return "client";
    if (client.connections >= this.config.connectionsPerIp) return "client";
    return null;
  }

  /** Takes a connection slot. Null if there is none; call release() once it is over. */
  open(key) {
    if (this.refusal(key)) return null;
    const client = this.#client(key);
    client.connections++;
    this.#total.connections++;
    let open = true;
    return {
      release: () => {
        if (!open) return;
        open = false;
        client.connections--;
        this.#total.connections--;
      },
      /** Counts relayed bytes. False once a daily cap is reached. */
      addBytes: (count) => {
        client.bytes = this.#bytes(client) + count;
        this.#total.bytes = this.#bytes(this.#total) + count;
        return client.bytes < this.config.bytesPerIpPerDay && this.#total.bytes < this.config.bytesTotalPerDay;
      },
      takeStream: () => this.#take(client, "streams", this.config.streamsPerMinute),
    };
  }

  /** Forgets clients that no longer have anything to count. */
  sweep() {
    const minute = Math.floor(this.now() / MINUTE);
    for (const [key, client] of this.#clients) {
      if (client.connections === 0 && this.#bytes(client) === 0 && client.minute !== minute) this.#clients.delete(key);
    }
  }

  #take(client, counter, max) {
    const minute = Math.floor(this.now() / MINUTE);
    if (client.minute !== minute) Object.assign(client, { minute, tokens: 0, streams: 0, guesses: 0 });
    if (client[counter] >= max) return false;
    client[counter]++;
    return true;
  }

  #bytes(counter) {
    const day = Math.floor(this.now() / DAY);
    if (counter.day !== day) Object.assign(counter, { day, bytes: 0 });
    return counter.bytes;
  }

  #client(key) {
    let client = this.#clients.get(key);
    if (client) {
      this.#clients.delete(key);
    } else {
      client = { connections: 0, bytes: 0, day: 0, minute: 0, tokens: 0, streams: 0, guesses: 0 };
      if (this.#clients.size >= this.config.trackedIps) this.#evict();
    }
    this.#clients.set(key, client);
    return client;
  }

  // Full table: drop the client idle for longest. Those with an open connection stay,
  // and there are at most connectionsTotal of them.
  #evict() {
    for (const [key, client] of this.#clients) {
      if (client.connections === 0) return this.#clients.delete(key);
    }
  }
}
