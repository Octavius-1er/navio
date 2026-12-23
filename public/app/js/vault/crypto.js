// Navio vault: cryptography, data validation and merging.
// Pure module (WebCrypto only): runs unchanged in browsers and in Node 22.
//
// Envelope, used for the local record and for export files:
//   password --KDF(salt)--> wrapping key --AES-256-GCM--> random data key --AES-256-GCM--> JSON blob
// The header (format, version, id, KDF name, KDF parameters, salt) is additional
// authenticated data of both AES-GCM layers, so no field can be changed unnoticed.
//
// Errors never carry secrets, file excerpts or an underlying `cause`.

export class VaultError extends Error {
  /** @param {string} code machine-readable code  @param {string|null} reason optional detail, never secret */
  constructor(code, reason = null) {
    super(`vault: ${code}${reason ? ` (${reason})` : ""}`);
    this.name = "VaultError";
    this.code = code;
    this.reason = reason;
  }
}

export const FORMAT_VERSION = 1;
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 1024;
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
export const LIMITS = Object.freeze({
  entries: 10000, profiles: 500, fieldsPerProfile: 100,
  id: 100, host: 260, username: 1024, password: 4096, note: 10000,
  label: 200, fieldName: 200, fieldValue: 4096,
  // Chosen so that anything that can be stored can also be exported and re-imported.
  plaintextBytes: 3.5 * 1024 * 1024,
});

const FORMAT_VAULT = "navio-vault";
const FORMAT_EXPORT = "navio-export";
const DATA_VERSION = 1;
const PAD_BLOCK = 16384; // plaintext is padded so that its length says little about the contents
const HEADER_KEYS = ["format", "v", "id", "rev", "kdf", "wrapIv", "wrappedKey", "iv", "data"];

/**
 * TESTS ONLY. Symbol-keyed option `{ [TEST_KDF]: { iterations } }` that lowers the KDF cost.
 * A symbol cannot come from JSON, a form or a misspelt option.
 */
export const TEST_KDF = Symbol("navio-vault-test-kdf");

// ---------------------------------------------------------------- key derivation

// To add Argon2id: add an entry here and make it DEFAULT_KDF. Old vaults keep opening with
// their recorded KDF and move to the new one at the next password change.
const KDFS = {
  "PBKDF2-SHA-256": {
    params: { iterations: 600000 },
    checkParams(kdf, policy) {
      const min = policy ? policy.iterations : 600000;
      return Number.isSafeInteger(kdf.iterations) && kdf.iterations >= min && kdf.iterations <= 10000000;
    },
    // WebCrypto derives off the main thread, so the page stays responsive.
    async derive(passwordBytes, salt, kdf) {
      const base = await subtle().importKey("raw", passwordBytes, "PBKDF2", false, ["deriveKey"]);
      return subtle().deriveKey(
        { name: "PBKDF2", hash: "SHA-256", salt, iterations: kdf.iterations },
        base, { name: "AES-GCM", length: 256 }, false, ["wrapKey", "unwrapKey"]);
    },
  },
};
const DEFAULT_KDF = "PBKDF2-SHA-256";

function subtle() {
  const s = globalThis.crypto?.subtle;
  // Browsers only expose crypto.subtle on https and localhost.
  if (!s) throw new VaultError("storage-unavailable", "no-webcrypto");
  return s;
}

// ---------------------------------------------------------------- master password

const COMMON_WORDS = new Set(`password passw0rd p@ssw0rd p@ssword motdepasse motdepass monmotdepasse mypassword
  yourpassword thepassword masterpassword secretpassword passwordpassword changeme changemenow letmein
  letmeinplease azerty azertyuiop azertyuiopqsdfghjklm azertyuiopqsdf qwerty qwertyuiop qwertyuiopasdf
  qwertyuiopasdfghjkl qwertzuiop asdfghjkl asdfghjklzxcvbnm zxcvbnm qsdfghjklm wxcvbn iloveyou iloveyousomuch
  jetaime jetaimemonamour monamour doudou loulou chouchou soleil bonjour bienvenue welcome admin administrator
  administrateur superadmin root user utilisateur login secret test testtest testing default guest invite
  football baseball basketball princess sunshine dragon monkey superman batman pokemon starwars marseille
  france parisfrance computer ordinateur internet facebook instagram snapchat tiktok youtube google navio
  naviobrowser navionavio correcthorsebatterystaple trustno whatever master abcdefghijkl abcdefghijklm
  abcdefghijklmnopqrstuvwxyz unknown minecraft fortnite`.split(/\s+/));
const COMMON_STRINGS = new Set(`1q2w3e4r5t6y 1q2w3e4r5t6y7u 1q2w3e4r5t6y7u8i 1qaz2wsx3edc 1qaz2wsx3edc4rfv qazwsxedcrfv
  1a2z3e4r5t6y 1234qwerasdf 1234azerqsdf qwer1234asdf q1w2e3r4t5y6 a1z2e3r4t5y6 zaq12wsxcde3 azerty123456789
  qwerty123456789 abcd12345678 abcdef123456 abc123abc123 azerty0123456789`.split(/\s+/));
const SEQUENCES = ["01234567890123456789", "12345678901234567890", "abcdefghijklmnopqrstuvwxyz"];

function normalizePassword(password) {
  return password.normalize("NFKC");
}

/**
 * Rules for a new master or export password. Returns null when accepted, otherwise
 * "too-short" | "too-long" | "common". Nothing about character classes is required.
 */
export function checkPassword(password) {
  if (typeof password !== "string") return "too-short";
  if (password.length > MAX_PASSWORD_LENGTH * 4) return "too-long";
  const normalized = normalizePassword(password);
  const length = [...normalized].length;
  if (length < MIN_PASSWORD_LENGTH) return "too-short";
  if (length > MAX_PASSWORD_LENGTH) return "too-long";

  const compact = normalized.toLowerCase().replace(/\s+/gu, "");
  if (compact === "" || COMMON_STRINGS.has(compact) || COMMON_WORDS.has(compact)) return "common";
  if (/^(.{1,4}?)\1+.{0,3}$/su.test(compact)) return "common"; // aaaaaaaaaaaa, abcabcabcabc
  const reversed = [...compact].reverse().join("");
  if (SEQUENCES.some((s) => s.includes(compact) || s.includes(reversed))) return "common";
  // A common word dressed up with a few digits or signs: Password2024!!, 123motdepasse
  const word = compact.replace(/^[^\p{L}]{0,6}/u, "").replace(/[^\p{L}]{0,6}$/u, "");
  if (COMMON_WORDS.has(word)) return "common";
  return null;
}

function requireStrong(password) {
  const reason = checkPassword(password);
  if (reason) throw new VaultError("weak-password", reason);
}

// ---------------------------------------------------------------- encoding

function randomBytes(n) {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(text, exactLength) {
  if (typeof text !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new VaultError("corrupt");
  let binary;
  try { binary = atob(text); } catch { throw new VaultError("corrupt"); }
  if (exactLength !== undefined && binary.length !== exactLength) throw new VaultError("corrupt");
  // Only the canonical spelling is accepted, so every character counts.
  if (btoa(binary) !== text) throw new VaultError("corrupt");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const utf8 = new TextEncoder();

function encodeData(data) {
  const json = utf8.encode(JSON.stringify({ v: DATA_VERSION, entries: data.entries, profiles: data.profiles }));
  if (json.length > LIMITS.plaintextBytes) throw new VaultError("too-large", "vault");
  const padded = new Uint8Array(Math.ceil(json.length / PAD_BLOCK) * PAD_BLOCK).fill(0x20); // spaces: still valid JSON
  padded.set(json);
  return padded;
}

function decodeData(bytes) {
  let value;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { throw new VaultError("corrupt"); }
  return validateData(value);
}

// ---------------------------------------------------------------- envelope

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(value, k));
}

function headerAad(r, purpose, extra = []) {
  return utf8.encode(JSON.stringify(
    [r.format, r.v, r.id, r.kdf.name, r.kdf.iterations, r.kdf.salt, purpose, ...extra]));
}
const keyAad = (r) => headerAad(r, "key");
const dataAad = (r) => headerAad(r, "data", [r.wrapIv, r.wrappedKey, r.rev]);

/** Checks an envelope completely, before any derivation is attempted. */
function checkEnvelope(r, format, policy) {
  if (!isObject(r) || r.format !== format) throw new VaultError("corrupt", "format");
  if (!Number.isSafeInteger(r.v) || r.v < 1) throw new VaultError("corrupt", "format");
  if (r.v !== FORMAT_VERSION) throw new VaultError("unsupported-version", "format");
  if (!hasExactKeys(r, HEADER_KEYS) || !isObject(r.kdf)) throw new VaultError("corrupt", "format");
  if (typeof r.id !== "string" || !/^[0-9a-f-]{36}$/.test(r.id)) throw new VaultError("corrupt", "format");
  if (!Number.isSafeInteger(r.rev) || r.rev < 1) throw new VaultError("corrupt", "format");
  if (typeof r.kdf.name !== "string") throw new VaultError("corrupt", "kdf");
  if (!Object.hasOwn(KDFS, r.kdf.name)) throw new VaultError("unsupported-version", "kdf");
  if (!hasExactKeys(r.kdf, ["name", "iterations", "salt"]) || !KDFS[r.kdf.name].checkParams(r.kdf, policy)) {
    throw new VaultError("corrupt", "kdf");
  }
  fromBase64(r.kdf.salt, 16);
  fromBase64(r.wrapIv, 12);
  fromBase64(r.wrappedKey, 48);
  fromBase64(r.iv, 12);
}

const sessionKeys = new WeakMap(); // session -> non-extractable CryptoKey

function makeSession(record, key) {
  const { format, v, id, wrapIv, wrappedKey } = record;
  const session = Object.freeze({ header: Object.freeze({ format, v, id, kdf: Object.freeze({ ...record.kdf }), wrapIv, wrappedKey }) });
  sessionKeys.set(session, key);
  return session;
}

function sessionKey(session) {
  const key = sessionKeys.get(session);
  if (!key) throw new VaultError("locked");
  return key;
}

/** Drops the key of a session. Any later use throws `locked`. */
export function closeSession(session) {
  if (session) sessionKeys.delete(session);
}

/** True when `record` was written with this session's data key. */
export function sameKey(session, record) {
  const h = session?.header;
  return !!h && isObject(record) && record.id === h.id && record.wrappedKey === h.wrappedKey && record.wrapIv === h.wrapIv;
}

async function wrappingKey(password, kdf) {
  const bytes = utf8.encode(normalizePassword(password));
  try {
    return await KDFS[kdf.name].derive(bytes, fromBase64(kdf.salt, 16), kdf);
  } finally {
    bytes.fill(0);
  }
}

async function build(format, data, password, { id, rev, policy }) {
  const s = subtle();
  const clean = validateData({ v: DATA_VERSION, ...data }, "invalid-input");
  const header = {
    format, v: FORMAT_VERSION, id,
    kdf: { name: DEFAULT_KDF, ...KDFS[DEFAULT_KDF].params, ...(policy ? { iterations: policy.iterations } : {}), salt: toBase64(randomBytes(16)) },
  };
  const kek = await wrappingKey(password, header.kdf);
  const wrapIv = randomBytes(12);
  const wrapParams = { name: "AES-GCM", iv: wrapIv, additionalData: keyAad(header) };
  // Extractable only for the moment it takes to wrap it; raw bytes never reach JavaScript.
  const fresh = await s.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  const wrapped = await s.wrapKey("raw", fresh, kek, wrapParams);
  const key = await s.unwrapKey("raw", wrapped, kek, wrapParams, "AES-GCM", false, ["encrypt", "decrypt"]);
  const session = makeSession({ ...header, wrapIv: toBase64(wrapIv), wrappedKey: toBase64(new Uint8Array(wrapped)) }, key);
  return { record: await seal(session, clean, rev), session, data: clean };
}

async function open(format, record, password, policy) {
  checkEnvelope(record, format, policy);
  if (typeof password !== "string" || password === "" || password.length > MAX_PASSWORD_LENGTH * 4) throw new VaultError("wrong-password");
  const kek = await wrappingKey(password, record.kdf);
  let key;
  try {
    key = await subtle().unwrapKey("raw", fromBase64(record.wrappedKey, 48), kek,
      { name: "AES-GCM", iv: fromBase64(record.wrapIv, 12), additionalData: keyAad(record) },
      "AES-GCM", false, ["encrypt", "decrypt"]);
  } catch {
    // A wrong password and a tampered key header look exactly the same here, by design of AES-GCM.
    throw new VaultError("wrong-password");
  }
  const session = makeSession(record, key);
  return { session, data: await unseal(session, record) };
}

const testPolicy = (options) => options?.[TEST_KDF] ?? null;

// ---------------------------------------------------------------- public API

/** New empty vault. -> { record, session, data }. Throws weak-password. */
export async function createVault(password, options) {
  requireStrong(password);
  return build(FORMAT_VAULT, { entries: [], profiles: [] }, password,
    { id: globalThis.crypto.randomUUID(), rev: 1, policy: testPolicy(options) });
}

/** -> { session, data }. Throws wrong-password, corrupt, unsupported-version. */
export async function unlock(record, password, options) {
  return open(FORMAT_VAULT, record, password, testPolicy(options));
}

/** Encrypts `data` under a fresh random IV -> new record with revision `rev`. Throws locked, too-large, invalid-input. */
export async function seal(session, data, rev = 1) {
  const key = sessionKey(session);
  if (!Number.isSafeInteger(rev) || rev < 1) throw new VaultError("invalid-input", "rev");
  const { format, v, id, kdf, wrapIv, wrappedKey } = session.header;
  const iv = randomBytes(12);
  const record = { format, v, id, rev, kdf: { ...kdf }, wrapIv, wrappedKey, iv: toBase64(iv) };
  const plaintext = encodeData(validateData({ v: DATA_VERSION, ...data }, "invalid-input"));
  try {
    const sealed = await subtle().encrypt({ name: "AES-GCM", iv, additionalData: dataAad(record) }, key, plaintext);
    record.data = toBase64(new Uint8Array(sealed));
    return record;
  } finally {
    plaintext.fill(0);
  }
}

/** Decrypts a record written with this session's data key. Throws locked, conflict (other key), corrupt. */
export async function unseal(session, record) {
  const key = sessionKey(session);
  if (!sameKey(session, record)) throw new VaultError("conflict", "key-changed");
  let plaintext;
  try {
    plaintext = new Uint8Array(await subtle().decrypt(
      { name: "AES-GCM", iv: fromBase64(record.iv, 12), additionalData: dataAad(record) }, key, fromBase64(record.data)));
  } catch {
    throw new VaultError("corrupt");
  }
  try { return decodeData(plaintext); } finally { plaintext.fill(0); }
}

/**
 * New salt, new data key, everything re-encrypted, revision + 1. `record` is not modified: the old
 * vault stays usable until the caller has replaced it. -> { record, session, data }
 */
export async function changePassword(record, oldPassword, newPassword, options) {
  requireStrong(newPassword);
  const old = await unlock(record, oldPassword, options);
  closeSession(old.session);
  return build(FORMAT_VAULT, old.data, newPassword, { id: record.id, rev: record.rev + 1, policy: testPolicy(options) });
}

/** Encrypted export file (JSON text) with its own salt and key. Shows neither sites nor counts. */
export async function exportFile(data, password, options) {
  requireStrong(password);
  const { record, session } = await build(FORMAT_EXPORT, { entries: data.entries, profiles: data.profiles }, password,
    { id: globalThis.crypto.randomUUID(), rev: 1, policy: testPolicy(options) });
  closeSession(session);
  return JSON.stringify(record);
}

/** -> validated { entries, profiles }. Throws too-large, corrupt, unsupported-version, wrong-password. */
export async function importFile(text, password, options) {
  if (typeof text !== "string") throw new VaultError("corrupt", "format");
  if (text.length > MAX_IMPORT_BYTES) throw new VaultError("too-large", "file");
  let record;
  try { record = JSON.parse(text); } catch { throw new VaultError("corrupt", "format"); }
  const { session, data } = await open(FORMAT_EXPORT, record, password, testPolicy(options));
  closeSession(session);
  return data;
}

// ---------------------------------------------------------------- hosts

/**
 * Canonical host: lower case, punycode, no trailing dot, default ports (80, 443) dropped, other
 * ports kept. Accepts a bare host or an http(s) URL. Returns null when invalid.
 *
 * Matching is exact on this value. "www.example.com", "example.com" and "login.example.com" are
 * three different hosts: a password saved on one is not proposed on the others, because
 * subdomains can belong to different people (alice.example.com, bob.example.com).
 */
export function normalizeHost(input) {
  if (typeof input !== "string") return null;
  let text = input.trim();
  if (text === "" || text.length > 8192) return null;
  const isUrl = /^https?:\/\//i.test(text);
  if (!isUrl && /[\/\\@?#\s]/.test(text)) return null;
  if (!isUrl) text = `http://${text}`;
  let url;
  try { url = new URL(text); } catch { return null; }
  const name = url.hostname.replace(/\.$/, "");
  if (name === "" || name.endsWith(".")) return null;
  const port = url.port === "" || url.port === "443" || url.port === "80" ? "" : `:${url.port}`;
  const host = name + port;
  return host.length <= LIMITS.host ? host : null;
}

// ---------------------------------------------------------------- data schema

const FORBIDDEN_NAMES = new Set(["__proto__", "constructor", "prototype"]);

function str(value, max, code, field, { empty = true } = {}) {
  if (typeof value !== "string" || (!empty && value === "")) throw new VaultError(code, field);
  if (value.length > max) throw new VaultError(code === "corrupt" ? code : "too-large", field);
  return value;
}

function time(value, code, field) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 8.64e15) throw new VaultError(code, field);
  return value;
}

/** Copies an entry field by field; unknown properties are never carried over. */
export function cleanEntry(e, code = "invalid-input") {
  if (!isObject(e)) throw new VaultError(code, "entry");
  const host = normalizeHost(e.host);
  if (!host) throw new VaultError(code, "host");
  return {
    id: str(e.id, LIMITS.id, code, "id", { empty: false }),
    host,
    username: str(e.username, LIMITS.username, code, "username"),
    password: str(e.password, LIMITS.password, code, "password"),
    note: str(e.note, LIMITS.note, code, "note"),
    createdAt: time(e.createdAt, code, "createdAt"),
    updatedAt: time(e.updatedAt, code, "updatedAt"),
  };
}

/** `fields` is a flat map of name -> string. Profiles written before they had dates get 0 (unknown). */
export function cleanProfile(p, code = "invalid-input") {
  if (!isObject(p)) throw new VaultError(code, "profile");
  if (!isObject(p.fields)) throw new VaultError(code, "fields");
  const names = Object.keys(p.fields);
  if (names.length > LIMITS.fieldsPerProfile) throw new VaultError(code === "corrupt" ? code : "too-large", "fields");
  const fields = {};
  for (const name of names) {
    if (FORBIDDEN_NAMES.has(name)) throw new VaultError(code, "field-name");
    str(name, LIMITS.fieldName, code, "field-name", { empty: false });
    fields[name] = str(p.fields[name], LIMITS.fieldValue, code, "field-value");
  }
  return {
    id: str(p.id, LIMITS.id, code, "id", { empty: false }),
    label: str(p.label, LIMITS.label, code, "label"), fields,
    createdAt: time(p.createdAt === undefined ? 0 : p.createdAt, code, "createdAt"),
    updatedAt: time(p.updatedAt === undefined ? 0 : p.updatedAt, code, "updatedAt"),
  };
}

/** Full check of decrypted or outgoing data. Returns fresh objects only. */
export function validateData(value, code = "corrupt") {
  if (!isObject(value)) throw new VaultError(code, "data");
  if (Number.isSafeInteger(value.v) && value.v > DATA_VERSION) throw new VaultError("unsupported-version", "data");
  if (value.v !== DATA_VERSION || !Array.isArray(value.entries) || !Array.isArray(value.profiles)) throw new VaultError(code, "data");
  if (value.entries.length > LIMITS.entries) throw new VaultError("too-large", "entries");
  if (value.profiles.length > LIMITS.profiles) throw new VaultError("too-large", "profiles");
  const entries = value.entries.map((e) => cleanEntry(e, code));
  const profiles = value.profiles.map((p) => cleanProfile(p, code));
  for (const list of [entries, profiles]) {
    if (new Set(list.map((x) => x.id)).size !== list.length) throw new VaultError(code, "duplicate-id");
  }
  return { entries, profiles };
}

// ---------------------------------------------------------------- merge

const entryIdentity = (e) => JSON.stringify([e.host, e.username, e.password, e.note]);
const accountIdentity = (e) => JSON.stringify([e.host, e.username]);
const profileIdentity = (p) => JSON.stringify([p.label, Object.entries(p.fields).sort(([a], [b]) => (a < b ? -1 : 1))]);

/**
 * Adds imported data to existing data. Existing items are never changed or removed. Identical items
 * are skipped; an item that disagrees with an existing one is added beside it and counted as a conflict.
 * -> { data, summary: { added, skipped, conflicts } } ; `added` excludes conflicts.
 */
export function mergeData(current, imported) {
  const summary = { added: 0, skipped: 0, conflicts: 0 };
  const merge = (mine, theirs, identity, account) => {
    const result = [...mine];
    const ids = new Set(mine.map((x) => x.id));
    const seen = new Set(mine.map(identity));
    const accounts = new Set(mine.map(account));
    for (const item of theirs) {
      if (seen.has(identity(item))) { summary.skipped++; continue; }
      const conflict = ids.has(item.id) || accounts.has(account(item));
      const id = ids.has(item.id) ? globalThis.crypto.randomUUID() : item.id;
      result.push({ ...item, id });
      ids.add(id);
      seen.add(identity(item));
      accounts.add(account(item));
      if (conflict) summary.conflicts++; else summary.added++;
    }
    return result;
  };
  const data = {
    entries: merge(current.entries, imported.entries, entryIdentity, accountIdentity),
    profiles: merge(current.profiles, imported.profiles, profileIdentity, (p) => p.label),
  };
  if (data.entries.length > LIMITS.entries) throw new VaultError("too-large", "entries");
  if (data.profiles.length > LIMITS.profiles) throw new VaultError("too-large", "profiles");
  return { data, summary };
}
