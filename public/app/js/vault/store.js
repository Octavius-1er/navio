// Navio vault: storage in this browser (IndexedDB "navio-app", store "vault") and lock state.
// Nothing here talks to a server. Only the encrypted record is ever written to disk.
//
// Usage: const vault = new Vault(); await vault.ready; vault.status(); ...
// status() and list() are synchronous (awaiting them is harmless). Everything that writes is async.
// Every failure is a VaultError with a machine-readable `code`.

import {
  VaultError, TEST_KDF, createVault, unlock, seal, unseal, changePassword, exportFile, importFile,
  mergeData, cleanEntry, cleanProfile, normalizeHost, closeSession, sameKey, checkPassword,
} from "./crypto.js";

export { VaultError, checkPassword, normalizeHost };

export const IDLE_LOCK_MS = 5 * 60 * 1000;

/** TESTS ONLY. `new Vault({ [TEST_OPTIONS]: { iterations, idleMs, dbName } })`. */
export const TEST_OPTIONS = Symbol("navio-vault-test-options");

const DB_NAME = "navio-app";
const STORE = "vault";
const RECORD_KEY = "main";
const OPEN_TIMEOUT_MS = 10000;
const MAX_WRITE_ATTEMPTS = 25;
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"];

// ---------------------------------------------------------------- IndexedDB

function storageError(error) {
  if (error instanceof VaultError) return error;
  return new VaultError("storage-unavailable", error?.name === "QuotaExceededError" ? "quota" : null);
}

/** `onstuck(settled)` is called when we stop waiting for a request that the browser still holds. */
function openDatabase(name, version, onstuck) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let release;
    const answered = new Promise((ok) => { release = ok; });
    const fail = (reason) => { settled = true; clearTimeout(timer); reject(new VaultError("storage-unavailable", reason)); };
    const giveUp = (reason) => { if (!settled) { onstuck(answered); fail(reason); } };
    const timer = setTimeout(() => giveUp("timeout"), OPEN_TIMEOUT_MS);
    let request;
    try {
      // Reading `indexedDB` itself throws in some privacy modes.
      request = version ? globalThis.indexedDB.open(name, version) : globalThis.indexedDB.open(name);
    } catch { fail("no-indexeddb"); return; }
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onblocked = () => giveUp("blocked");
    request.onerror = (event) => { event.preventDefault?.(); release(); if (!settled) fail("open-failed"); };
    request.onsuccess = () => {
      release();
      if (settled) { request.result.close(); return; } // answered too late
      settled = true;
      clearTimeout(timer);
      resolve(request.result);
    };
  });
}

class RecordStore {
  #name;
  #db = null;
  #stuck = null;

  constructor(name) { this.#name = name; }

  async #open() {
    if (this.#db) return this.#db;
    if (this.#stuck) {
      // The browser queues a new request behind the stuck one: say so quickly instead of waiting again.
      const freed = await Promise.race([this.#stuck.then(() => true), new Promise((ok) => setTimeout(ok, 1000, false))]);
      if (!freed) throw new VaultError("storage-unavailable", "blocked");
      this.#stuck = null;
    }
    const onstuck = (answered) => { this.#stuck = answered; };
    let db = await openDatabase(this.#name, undefined, onstuck);
    if (!db.objectStoreNames.contains(STORE)) { // database created by something else
      const next = db.version + 1;
      db.close();
      db = await openDatabase(this.#name, next, onstuck);
    }
    const forget = () => { if (this.#db === db) this.#db = null; };
    db.onversionchange = () => { db.close(); forget(); }; // never block another tab
    db.onclose = forget;
    this.#db = db;
    return db;
  }

  /** Runs `work(store, setResult)` in ONE transaction; resolves only once it is committed. */
  async #transact(mode, work) {
    for (let attempt = 0; ; attempt++) {
      const db = await this.#open();
      let tx;
      try {
        tx = db.transaction(STORE, mode, { durability: "strict" });
      } catch (error) {
        // The connection was closed under us: open a new one, once.
        this.#db = null;
        if (attempt === 0) continue;
        throw storageError(error);
      }
      return new Promise((resolve, reject) => {
        let result;
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(storageError(tx.error));
        try { work(tx.objectStore(STORE), (value) => { result = value; }); } catch (error) { tx.abort(); reject(storageError(error)); }
      });
    }
  }

  read() {
    return this.#transact("readonly", (store, done) => {
      const get = store.get(RECORD_KEY);
      get.onsuccess = () => done(get.result ?? null);
    });
  }

  /** Writes `next` only if the stored record is still `expected` (null: none). -> boolean */
  replace(expected, next) {
    return this.#transact("readwrite", (store, done) => {
      const get = store.get(RECORD_KEY);
      get.onsuccess = () => {
        const current = get.result ?? null;
        const same = expected === null ? current === null
          : current !== null && current.id === expected.id && current.rev === expected.rev && current.iv === expected.iv;
        if (same) store.put(next, RECORD_KEY);
        done(same);
      };
    });
  }

  clear() {
    return this.#transact("readwrite", (store) => { store.delete(RECORD_KEY); });
  }
}

// ---------------------------------------------------------------- Vault

/**
 * The stored item an edit applies to; undefined for a new item (no id). An edit never recreates an item
 * deleted elsewhere, nor overwrites a version its author has not seen.
 */
function findForEdit(list, edit, kind) {
  if (edit.id === undefined || edit.id === null) return undefined;
  const old = list.find((x) => x.id === edit.id);
  if (!old) throw new VaultError("not-found", kind);
  if (edit.updatedAt !== undefined && edit.updatedAt !== old.updatedAt) throw new VaultError("conflict", `${kind}-changed`);
  return old;
}

/** Dates of a saved item. updatedAt always grows, even if the computer's clock goes back. */
function stamps(old) {
  const now = Date.now();
  return { createdAt: old?.createdAt ?? now, updatedAt: old ? Math.max(now, old.updatedAt + 1) : now };
}

const withItem = (list, old, saved) => (old ? list.map((x) => (x === old ? saved : x)) : [...list, saved]);

const copyProfile = (p) => ({ ...p, fields: { ...p.fields } });

export class Vault {
  #records;
  #cryptoOptions;
  #idleMs;
  #channel = null;
  #exists = false;
  #error = null;
  #persisted = null;
  #persistAsked = false;
  #session = null;
  #record = null;
  #data = null;
  #epoch = 0; // grows at every lock: work started before a lock can never unlock again
  #queue = Promise.resolve();
  #listeners = new Set();
  #lastWall = 0;
  #lastMono = 0;
  #timer = null;

  constructor(options = {}) {
    const test = options?.[TEST_OPTIONS] ?? {};
    const dbName = test.dbName ?? DB_NAME;
    this.#records = new RecordStore(dbName);
    this.#cryptoOptions = test.iterations ? { [TEST_KDF]: { iterations: test.iterations } } : undefined;
    this.#idleMs = test.idleMs ?? IDLE_LOCK_MS;

    /** Profiles, same rules as entries. Profile: { id, label, fields, createdAt, updatedAt } with `fields` a flat map name -> string.
     *  Dates are 0 (unknown) for profiles saved before Navio recorded them. */
    this.profiles = Object.freeze({
      list: () => this.#open().profiles.map(copyProfile),
      get: (id) => { const p = this.#open().profiles.find((x) => x.id === id); return p ? copyProfile(p) : null; },
      save: (profile) => this.#saveProfile(profile),
      remove: (id) => this.#removeFrom("profiles", id),
    });

    this.#listen(dbName);
    /** Resolves (never rejects) once the first status is known. */
    this.ready = this.#enqueue(() => this.#refresh("ready")).catch(() => {});
  }

  // ---- state

  /** "none" | "locked" | "unlocked". Before `ready` resolves it answers "none". */
  status() {
    this.#checkIdle();
    if (this.#session) return "unlocked";
    return this.#exists ? "locked" : "none";
  }

  /** null, or the code of the last storage failure ("storage-unavailable"). */
  get error() { return this.#error; }

  /** Result of navigator.storage.persist(): true, false, or null while unknown. */
  get persisted() { return this.#persisted; }

  /**
   * fn({ status, reason }) after every change. reason: ready | created | unlocked | locked | idle | pagehide |
   * changed | remote-change | password-changed | destroyed | persisted. Returns the unsubscribe function.
   */
  onchange(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #emit(reason) {
    const status = this.#session ? "unlocked" : this.#exists ? "locked" : "none";
    for (const fn of [...this.#listeners]) {
      // A faulty listener must not break a save. Its error is not logged: it could contain vault data.
      try { fn({ status, reason }); } catch { /* ignored on purpose */ }
    }
  }

  // ---- opening and closing

  /** Throws weak-password, conflict (a vault already exists), storage-unavailable. */
  create(password) {
    return this.#enqueue(async () => {
      const weak = checkPassword(password);
      if (weak) throw new VaultError("weak-password", weak);
      if (await this.#read()) { this.#emit("remote-change"); throw new VaultError("conflict", "exists"); }
      const epoch = this.#epoch;
      const made = await createVault(password, this.#cryptoOptions);
      if (!(await this.#records.replace(null, made.record))) {
        closeSession(made.session);
        await this.#read();
        throw new VaultError("conflict", "exists");
      }
      this.#exists = true;
      this.#post("changed");
      this.#adopt(epoch, made.session, made.record, made.data, "created");
    });
  }

  /** Throws wrong-password, not-found, corrupt, unsupported-version, storage-unavailable. */
  unlock(password) {
    return this.#enqueue(async () => {
      const epoch = this.#epoch;
      const record = await this.#read();
      if (!record) throw new VaultError("not-found", "vault");
      const opened = await unlock(record, password, this.#cryptoOptions);
      this.#adopt(epoch, opened.session, record, opened.data, "unlocked");
    });
  }

  /** Immediate. Locks the other Navio tabs too: "lock" should mean locked everywhere. */
  lock() {
    this.#lockNow("locked");
    this.#post("lock");
  }

  #adopt(epoch, session, record, data, reason) {
    if (epoch !== this.#epoch) { // locked while the key was being derived
      closeSession(session);
      this.#emit("locked");
      throw new VaultError("locked");
    }
    if (this.#session && this.#session !== session) closeSession(this.#session);
    this.#session = session;
    this.#record = record;
    this.#data = data;
    this.#touch();
    this.#startTimer();
    this.#emit(reason);
  }

  #lockNow(reason) {
    this.#epoch++;
    const wasOpen = this.#session !== null;
    closeSession(this.#session);
    this.#session = this.#record = this.#data = null;
    clearInterval(this.#timer);
    this.#timer = null;
    if (wasOpen) this.#emit(reason);
  }

  // ---- entries

  /**
   * Copies of the entries, all of them or those of one host. Throws locked.
   * Matching is exact after normalisation (see normalizeHost): www.example.com, example.com and
   * login.example.com are different hosts, and so are two ports of the same machine.
   */
  list(host) {
    const { entries } = this.#open();
    if (host === undefined || host === null) return entries.map((e) => ({ ...e }));
    const wanted = normalizeHost(host);
    return wanted ? entries.filter((e) => e.host === wanted).map((e) => ({ ...e })) : [];
  }

  /**
   * Adds (no id) or updates (id) an entry and resolves to the saved copy. Omitted fields keep their value.
   * Pass back the `updatedAt` obtained from list(): if the entry changed since, throws `conflict`
   * instead of overwriting. An id that no longer exists (deleted in another window) throws `not-found`;
   * to keep the text anyway, save it again without id. Throws locked, not-found, invalid-input, too-large, conflict, storage-unavailable.
   */
  save(entry) {
    return this.#mutate((data) => {
      if (typeof entry !== "object" || entry === null) throw new VaultError("invalid-input", "entry");
      const old = findForEdit(data.entries, entry, "entry");
      const pick = (name) => entry[name] ?? old?.[name] ?? "";
      const saved = cleanEntry({
        id: old?.id ?? crypto.randomUUID(),
        host: pick("host"), username: pick("username"), password: pick("password"), note: pick("note"),
        ...stamps(old),
      });
      return { data: { ...data, entries: withItem(data.entries, old, saved) }, result: { ...saved } };
    });
  }

  /** Resolves to true if the entry existed. */
  remove(id) { return this.#removeFrom("entries", id); }

  #removeFrom(kind, id) {
    return this.#mutate((data) => {
      const kept = data[kind].filter((x) => x.id !== id);
      return kept.length === data[kind].length ? { result: false } : { data: { ...data, [kind]: kept }, result: true };
    });
  }

  #saveProfile(profile) {
    return this.#mutate((data) => {
      if (typeof profile !== "object" || profile === null) throw new VaultError("invalid-input", "profile");
      const old = findForEdit(data.profiles, profile, "profile");
      const saved = cleanProfile({
        id: old?.id ?? crypto.randomUUID(),
        label: profile.label ?? old?.label ?? "",
        fields: profile.fields ?? old?.fields ?? {},
        ...stamps(old),
      });
      return { data: { ...data, profiles: withItem(data.profiles, old, saved) }, result: copyProfile(saved) };
    });
  }

  // ---- password, export, import, erase

  /**
   * Needs an unlocked vault. The new record replaces the old one in one transaction, so an interruption
   * leaves the old password working. Other tabs lock. Throws wrong-password, weak-password, locked, conflict.
   */
  changePassword(oldPassword, newPassword) {
    return this.#enqueue(async () => {
      this.#open();
      this.#touch();
      const weak = checkPassword(newPassword);
      if (weak) throw new VaultError("weak-password", weak);
      const epoch = this.#epoch;
      for (let attempt = 0; attempt < 5; attempt++) {
        // Starts from the stored record, so changes made by another tab are carried over.
        const record = await this.#read();
        if (!record) { this.#lockNow("destroyed"); throw new VaultError("not-found", "vault"); }
        const next = await changePassword(record, oldPassword, newPassword, this.#cryptoOptions);
        if (epoch !== this.#epoch) { closeSession(next.session); throw new VaultError("locked"); }
        if (await this.#records.replace(record, next.record)) {
          this.#post("changed");
          if (epoch === this.#epoch) this.#adopt(epoch, next.session, next.record, next.data, "password-changed");
          else closeSession(next.session); // committed, but locked meanwhile: stay locked
          return;
        }
        closeSession(next.session);
      }
      throw new VaultError("conflict", "busy");
    });
  }

  /** Encrypted file content protected by `password` (same strength rules). Throws locked, weak-password. */
  exportText(password) {
    return this.#enqueue(async () => {
      this.#open();
      this.#touch();
      await this.#refresh("remote-change");
      return exportFile(this.#open(), password, this.#cryptoOptions);
    });
  }

  /** Adds without overwriting; an item deleted since the export comes back. -> { added, skipped, conflicts }. Throws too-large, corrupt, wrong-password, unsupported-version, locked. */
  async importText(text, password) {
    this.#open();
    this.#touch();
    const imported = await importFile(text, password, this.#cryptoOptions);
    return this.#mutate((data) => {
      const { data: merged, summary } = mergeData(data, imported);
      return summary.added + summary.conflicts > 0 ? { data: merged, result: summary } : { result: summary };
    });
  }

  /** Erases the vault without asking for the password. The caller must confirm with the user first. */
  destroy() {
    this.#lockNow("locked");
    return this.#enqueue(async () => {
      try { await this.#records.clear(); } catch (error) { this.#error = "storage-unavailable"; throw error; }
      this.#lockNow("locked");
      this.#exists = false;
      this.#post("changed");
      this.#emit("destroyed");
    });
  }

  // ---- internals

  #open() {
    this.#checkIdle();
    if (!this.#session) throw new VaultError("locked");
    return this.#data;
  }

  /** One operation at a time in this tab; replace() settles races with other tabs. */
  #enqueue(task) {
    const run = this.#queue.then(task);
    this.#queue = run.catch(() => {});
    return run;
  }

  async #read() {
    try {
      const record = await this.#records.read();
      this.#error = null;
      this.#exists = record !== null;
      return record;
    } catch (error) {
      this.#error = "storage-unavailable";
      throw error;
    }
  }

  /** Brings this tab in line with what is stored. */
  async #refresh(reason) {
    const before = this.#exists;
    const session = this.#session;
    let record;
    try {
      record = await this.#read();
    } catch (error) {
      if (reason === "ready") this.#emit(reason);
      throw error;
    }
    if (session && session === this.#session) {
      if (!record) this.#lockNow("destroyed");
      else if (!sameKey(session, record)) this.#lockNow("password-changed");
      else if (record.iv !== this.#record.iv) {
        const data = await unseal(session, record);
        if (session === this.#session) {
          this.#record = record;
          this.#data = data;
          this.#emit("remote-change");
        }
      }
    } else if (reason === "ready" || before !== this.#exists) this.#emit(reason);
  }

  /** `change(data)` returns { data?, result }. It may run again on newer data if another tab wrote first. */
  #mutate(change) {
    return this.#enqueue(async () => {
      this.#open();
      this.#touch();
      const session = this.#session;
      for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, Math.random() * 10 * attempt));
        await this.#refresh("remote-change");
        if (session !== this.#session) throw new VaultError("locked");
        const { data, result } = change(this.#data);
        if (!data) return result;
        const base = this.#record;
        const record = await seal(session, data, base.rev + 1);
        if (session !== this.#session) throw new VaultError("locked");
        if (await this.#records.replace(base, record)) {
          this.#post("changed");
          if (session === this.#session) { // otherwise locked meanwhile: saved, but stay locked
            this.#record = record;
            this.#data = data;
            this.#emit("changed");
          }
          this.#askPersistence();
          return result;
        }
      }
      throw new VaultError("conflict", "busy");
    });
  }

  #askPersistence() {
    if (this.#persistAsked) return;
    this.#persistAsked = true;
    const storage = globalThis.navigator?.storage;
    if (!storage?.persist) { this.#persisted = false; return; }
    storage.persist().then((granted) => granted === true, () => false).then((granted) => {
      this.#persisted = granted;
      this.#emit("persisted");
    });
  }

  // ---- idle lock

  #touch() {
    this.#lastWall = Date.now();
    this.#lastMono = performance.now();
  }

  /** Two clocks: the wall clock keeps counting during sleep, the monotonic one resists clock changes. */
  #checkIdle() {
    if (!this.#session) return;
    if (Date.now() - this.#lastWall >= this.#idleMs || performance.now() - this.#lastMono >= this.#idleMs) this.#lockNow("idle");
  }

  #startTimer() {
    clearInterval(this.#timer);
    this.#timer = setInterval(() => this.#checkIdle(), Math.min(5000, Math.max(20, this.#idleMs / 4)));
    this.#timer.unref?.(); // Node only
  }

  // ---- page and other tabs

  #post(type) {
    try { this.#channel?.postMessage({ type }); } catch { /* channel closed: replace() still protects the data */ }
  }

  #listen(dbName) {
    if (typeof BroadcastChannel === "function") {
      this.#channel = new BroadcastChannel(`${dbName}:vault`);
      this.#channel.onmessage = ({ data }) => {
        // Messages are only hints, the stored record is what counts.
        if (data?.type === "lock") this.#lockNow("locked");
        else if (data?.type === "changed") this.#resync();
      };
      this.#channel.unref?.(); // Node only
    }
    if (typeof window === "undefined" || typeof document === "undefined") return;
    // Only actions in Navio's own toolbar count: what happens inside a proxied site cannot keep the vault open.
    const active = (event) => {
      if (!event.isTrusted) return;
      this.#checkIdle(); // first, so that waking the computer does not renew an expired delay
      if (this.#session) this.#touch();
    };
    for (const name of ACTIVITY_EVENTS) window.addEventListener(name, active, { capture: true, passive: true });
    window.addEventListener("pagehide", () => this.#lockNow("pagehide"));
    window.addEventListener("pageshow", (event) => { if (event.persisted) this.#resync(); });
    document.addEventListener("visibilitychange", () => {
      this.#checkIdle();
      if (document.visibilityState === "visible") this.#resync();
    });
  }

  #resync() {
    this.#enqueue(() => this.#refresh("remote-change")).catch(() => {});
  }
}
