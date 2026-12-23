import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as C from "../../public/app/js/vault/crypto.js";

const FAST = { [C.TEST_KDF]: { iterations: 1000 } };
const PW = "tortue violette 77 lampadaires";
const PW2 = "un autre secret assez long";
const T = 1700000000000;
const entry = (over = {}) => ({ id: "e1", host: "example.com", username: "alice", password: "S3CRET-value", note: "", createdAt: T, updatedAt: T, ...over });
const DATA = { entries: [entry()], profiles: [{ id: "p1", label: "Maison", fields: { ville: "Lyon" }, createdAt: T, updatedAt: T }] };
const code = (expected, reason) => (e) => {
  assert.ok(e instanceof C.VaultError, `VaultError expected, got ${e}`);
  assert.equal(e.code, expected);
  if (reason !== undefined) assert.equal(e.reason, reason);
  assert.equal(e.cause, undefined);
  return true;
};
const filled = async () => {
  const made = await C.createVault(PW, FAST);
  return { ...made, record: await C.seal(made.session, DATA, 2) };
};
const flip = (s, i) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);

// Builds a correctly encrypted export file around arbitrary contents, as an attacker who knows the password could.
async function forgeExport(json, password = PW) {
  const file = JSON.parse(await C.exportFile({ entries: [], profiles: [] }, password, FAST));
  const enc = new TextEncoder();
  const unb = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const base = await crypto.subtle.importKey("raw", enc.encode(password.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  const kek = await crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: unb(file.kdf.salt), iterations: 1000 },
    base, { name: "AES-GCM", length: 256 }, false, ["unwrapKey"]);
  const head = [file.format, file.v, file.id, file.kdf.name, file.kdf.iterations, file.kdf.salt];
  const key = await crypto.subtle.unwrapKey("raw", unb(file.wrappedKey), kek,
    { name: "AES-GCM", iv: unb(file.wrapIv), additionalData: enc.encode(JSON.stringify([...head, "key"])) }, "AES-GCM", false, ["encrypt"]);
  const aad = enc.encode(JSON.stringify([...head, "data", file.wrapIv, file.wrappedKey, file.rev]));
  const out = await crypto.subtle.encrypt({ name: "AES-GCM", iv: unb(file.iv), additionalData: aad }, key, enc.encode(json));
  file.data = Buffer.from(out).toString("base64");
  return JSON.stringify(file);
}

test("create, seal, unlock round trip", async () => {
  const { record } = await filled();
  const { data } = await C.unlock(record, PW, FAST);
  assert.deepEqual(data, DATA);
  assert.ok(!JSON.stringify(record).includes("S3CRET"));
});

test("public default: 600,000 iterations, 16-byte salt, and cheap records are refused", async () => {
  const { record } = await C.createVault(PW);
  assert.equal(record.kdf.name, "PBKDF2-SHA-256");
  assert.equal(record.kdf.iterations, 600000);
  assert.equal(atob(record.kdf.salt).length, 16);
  await C.unlock(record, PW);
  const cheap = await C.createVault(PW, FAST);
  await assert.rejects(C.unlock(cheap.record, PW), code("corrupt", "kdf"));
  // Look-alike string options change nothing.
  const { record: r2 } = await C.createVault(PW, { iterations: 1, TEST_KDF: { iterations: 1 } });
  assert.equal(r2.kdf.iterations, 600000);
});

test("the data key cannot be exported and a closed session is unusable", async () => {
  const original = crypto.subtle.unwrapKey;
  const keys = [];
  crypto.subtle.unwrapKey = async function (...args) { const k = await original.apply(this, args); keys.push(k); return k; };
  try {
    const { session, record } = await C.createVault(PW, FAST);
    await C.unlock(record, PW, FAST);
    assert.equal(keys.length, 2);
    for (const k of keys) {
      assert.equal(k.extractable, false);
      await assert.rejects(crypto.subtle.exportKey("raw", k));
    }
    C.closeSession(session);
    await assert.rejects(C.seal(session, DATA), code("locked"));
    await assert.rejects(C.unseal(session, record), code("locked"));
  } finally { crypto.subtle.unwrapKey = original; }
});

test("wrong password", async () => {
  const { record } = await filled();
  for (const bad of [PW + " ", PW.toUpperCase(), "", null, undefined, 12, "x".repeat(100000)]) {
    await assert.rejects(C.unlock(record, bad, FAST), code("wrong-password"));
  }
});

test("Unicode passwords are normalised (NFKC)", async () => {
  const { record } = await C.createVault("e\u0301te\u0301 a\u0300 la plage", FAST);
  await C.unlock(record, "\u00e9t\u00e9 \u00e0 la plage", FAST);
});

test("password rules", () => {
  for (const [pw, reason] of [
    ["court", "too-short"], ["", "too-short"], [null, "too-short"], ["🦊".repeat(6), "too-short"], ["12345678901", "too-short"],
    ["123456789012", "common"], ["motdepasse123", "common"], ["Password2024!", "common"], ["passwordpassword", "common"],
    ["aaaaaaaaaaaaaa", "common"], ["abcabcabcabc", "common"], ["azertyuiop12", "common"], ["Mot De Passe 2024", "common"],
    ["correct horse battery staple", "common"], ["            ", "common"], ["x".repeat(5000), "too-long"],
  ]) assert.equal(C.checkPassword(pw), reason, JSON.stringify(pw));
  for (const pw of [PW, PW2, "lgkwmqpzrtvn", "832749105627", "🦊🌍🎈🚲🍋🧲🪁🎻🥝🧭🛶🌵"]) assert.equal(C.checkPassword(pw), null, pw);
});

test("weak passwords are refused by create, change and export", async () => {
  const { record } = await filled();
  await assert.rejects(C.createVault("court", FAST), code("weak-password", "too-short"));
  await assert.rejects(C.changePassword(record, PW, "motdepasse123", FAST), code("weak-password", "common"));
  await assert.rejects(C.exportFile(DATA, "court", FAST), code("weak-password", "too-short"));
});

test("tampering with any field is detected", async () => {
  const { record } = await filled();
  const bad = async (label, change, codes = ["corrupt", "wrong-password"]) => {
    const copy = structuredClone(record);
    change(copy);
    await assert.rejects(C.unlock(copy, PW, FAST), (e) => {
      assert.ok(e instanceof C.VaultError && codes.includes(e.code), `${label}: ${e}`);
      return true;
    }, label);
  };
  for (const name of ["wrapIv", "wrappedKey", "iv"]) {
    for (let i = 0; i < record[name].length; i++) await bad(`${name}[${i}]`, (r) => { r[name] = flip(r[name], i); });
  }
  for (let i = 0; i < record.kdf.salt.length; i++) await bad(`salt[${i}]`, (r) => { r.kdf.salt = flip(r.kdf.salt, i); });
  for (let i = 0; i < record.data.length; i += 397) await bad(`data[${i}]`, (r) => { r.data = flip(r.data, i); }, ["corrupt"]);
  await bad("data end", (r) => { r.data = flip(r.data, r.data.length - 3); }, ["corrupt"]);
  await bad("data cut", (r) => { r.data = r.data.slice(0, -4); }, ["corrupt"]);
  await bad("rev", (r) => { r.rev++; }, ["corrupt"]);
  await bad("id", (r) => { r.id = crypto.randomUUID(); });
  await bad("iterations", (r) => { r.kdf.iterations++; });
  await bad("format", (r) => { r.format = "navio-export"; }, ["corrupt"]);
  await bad("version", (r) => { r.v = 2; }, ["unsupported-version"]);
  await bad("kdf name", (r) => { r.kdf.name = "argon2id"; }, ["unsupported-version"]);
  await bad("kdf inherited name", (r) => { r.kdf.name = "constructor"; }, ["unsupported-version"]);
  await bad("extra field", (r) => { r.hint = "x"; }, ["corrupt"]);
  await bad("extra kdf field", (r) => { r.kdf.x = 1; }, ["corrupt"]);
  for (const name of Object.keys(record)) {
    await bad(`missing ${name}`, (r) => { delete r[name]; }, ["corrupt"]);
    for (const junk of [null, 0, -1, 1.5, "", "é", [], {}, true]) await bad(`${name}=${JSON.stringify(junk)}`, (r) => { r[name] = junk; }, ["corrupt"]);
  }
  for (const junk of [null, undefined, "x", 1, []]) await assert.rejects(C.unlock(junk, PW, FAST), code("corrupt"));
});

test("pieces of two states of the same vault cannot be mixed", async () => {
  const { session, record } = await filled();
  const newer = await C.seal(session, { entries: [], profiles: [] }, 3);
  await assert.rejects(C.unlock({ ...newer, data: record.data, iv: record.iv }, PW, FAST), code("corrupt"));
});

test("1,000 writes use 1,000 distinct IVs", async () => {
  const { session } = await C.createVault(PW, FAST);
  const ivs = new Set();
  for (let i = 1; i <= 1000; i++) {
    const r = await C.seal(session, DATA, i);
    assert.equal(atob(r.iv).length, 12);
    ivs.add(r.iv);
  }
  assert.equal(ivs.size, 1000);
});

test("password change: new salt, new data key, old record untouched", async () => {
  const { session, record } = await filled();
  const before = structuredClone(record);
  const next = await C.changePassword(record, PW, PW2, FAST);
  assert.deepEqual(record, before);
  assert.notEqual(next.record.kdf.salt, record.kdf.salt);
  assert.equal(next.record.rev, record.rev + 1);
  assert.equal(next.record.id, record.id);
  assert.deepEqual((await C.unlock(next.record, PW2, FAST)).data, DATA);
  await assert.rejects(C.unlock(next.record, PW, FAST), code("wrong-password"));
  assert.deepEqual((await C.unlock(record, PW, FAST)).data, DATA);
  // The old data key opens nothing new, even with the key check bypassed.
  await assert.rejects(C.unseal(session, next.record), code("conflict"));
  await assert.rejects(C.unseal(session, { ...next.record, wrapIv: record.wrapIv, wrappedKey: record.wrappedKey }), code("corrupt"));
  await assert.rejects(C.changePassword(record, "pas le bon mot", PW2, FAST), code("wrong-password"));
});

test("password change interrupted at every crypto step leaves the old vault usable", async () => {
  const { record } = await filled();
  const before = structuredClone(record);
  const names = ["importKey", "deriveKey", "generateKey", "wrapKey", "unwrapKey", "encrypt", "decrypt"];
  const saved = Object.fromEntries(names.map((n) => [n, crypto.subtle[n]]));
  let calls = 0, failAt = Infinity;
  for (const n of names) crypto.subtle[n] = function (...a) { if (++calls === failAt) return Promise.reject(new Error("power cut")); return saved[n].apply(this, a); };
  try {
    await C.changePassword(record, PW, PW2, FAST);
    const total = calls;
    assert.ok(total >= 9, `${total} steps`);
    for (let i = 1; i <= total; i++) {
      calls = 0; failAt = i;
      await assert.rejects(C.changePassword(record, PW, PW2, FAST));
      failAt = Infinity;
      assert.deepEqual(record, before);
      assert.deepEqual((await C.unlock(record, PW, FAST)).data, DATA);
    }
  } finally { for (const n of names) crypto.subtle[n] = saved[n]; }
});

test("export: own salt and key, nothing in clear, size does not reveal the count", async () => {
  const { record } = await filled();
  const text = await C.exportFile(DATA, PW, FAST);
  const file = JSON.parse(text);
  assert.notEqual(file.kdf.salt, record.kdf.salt);
  assert.notEqual(file.wrappedKey, record.wrappedKey);
  assert.notEqual(file.id, record.id);
  for (const word of ["example", "alice", "S3CRET", "Lyon", "Maison", "entries"]) assert.ok(!text.includes(word), word);
  const more = await C.exportFile({ entries: Array.from({ length: 20 }, (_, i) => entry({ id: `x${i}` })), profiles: [] }, PW, FAST);
  assert.equal(more.length, text.length);
  assert.deepEqual(await C.importFile(text, PW, FAST), DATA);
  await assert.rejects(C.importFile(text, PW2, FAST), code("wrong-password"));
  await assert.rejects(C.importFile(JSON.stringify(record), PW, FAST), code("corrupt"));
  await assert.rejects(C.unlock(file, PW, FAST), code("corrupt"));
});

test("import: malformed files", async () => {
  for (const text of ["", "{", "null", "[]", "42", '"x"', "{}", "\u0000", "[".repeat(200000), '{"format":"navio-export"}', '{"__proto__":{"format":"navio-export"}}', null, {}]) {
    await assert.rejects(C.importFile(text, PW, FAST), code("corrupt"));
  }
  await assert.rejects(C.importFile("x".repeat(C.MAX_IMPORT_BYTES + 1), PW, FAST), code("too-large", "file"));
});

test("import: KDF bounds are checked before any derivation", async () => {
  const file = JSON.parse(await C.exportFile(DATA, PW, FAST));
  const original = crypto.subtle.importKey;
  let derivations = 0;
  crypto.subtle.importKey = function (...a) { derivations++; return original.apply(this, a); };
  try {
    for (const iterations of [1, 1000, 599999, 10000001, 4294967295, 1e300, -600000, 600000.5, "600000", null]) {
      await assert.rejects(C.importFile(JSON.stringify({ ...file, kdf: { ...file.kdf, iterations } }), PW), code("corrupt", "kdf"));
    }
    assert.equal(derivations, 0);
  } finally { crypto.subtle.importKey = original; }
});

test("import: hostile decrypted contents", async () => {
  const ok = JSON.stringify(entry());
  const wrap = (entries, profiles = "[]") => `{"v":1,"entries":${entries},"profiles":${profiles}}`;
  assert.deepEqual(await C.importFile(await forgeExport(wrap(`[${ok}]`)), PW, FAST), { entries: [entry()], profiles: [] });
  const cases = [
    "not json", "[]", "null", '{"v":1}', wrap("{}"), wrap("[null]"), wrap("[[]]"), wrap(`[${ok},${ok}]`),
    wrap(`[${JSON.stringify(entry({ host: "javascript:alert(1)" }))}]`), wrap(`[${JSON.stringify(entry({ host: "a.com/x" }))}]`),
    wrap(`[${JSON.stringify(entry({ host: "" }))}]`), wrap(`[${JSON.stringify(entry({ id: "" }))}]`),
    wrap(`[${JSON.stringify(entry({ password: { a: 1 } }))}]`), wrap(`[${JSON.stringify(entry({ username: "x".repeat(2000) }))}]`),
    wrap(`[${JSON.stringify(entry({ createdAt: "now" }))}]`), wrap(`[${JSON.stringify(entry({ updatedAt: -1 }))}]`),
    wrap(`[${JSON.stringify(entry({ updatedAt: 1e300 }))}]`),
    wrap("[]", '[{"id":"p","label":"x","fields":{"__proto__":"polluted"}}]'), wrap("[]", '[{"id":"p","label":"x","fields":{"constructor":"y"}}]'),
    wrap("[]", '[{"id":"p","label":"x","fields":{"a":{"b":1}}}]'), wrap("[]", '[{"id":"p","label":"x","fields":[]}]'),
    wrap("[]", '[{"id":"p","label":"x"}]'), wrap("[]", '[{"id":"p","label":"x","fields":{},"updatedAt":-1}]'),
    wrap("[]", '[{"id":"p","label":"x","fields":{},"createdAt":"now"}]'), wrap("[]", '[{"id":"p","label":"x","fields":{},"updatedAt":null}]'),
  ];
  for (const json of cases) await assert.rejects(C.importFile(await forgeExport(json), PW, FAST), code("corrupt"), json);
  await assert.rejects(C.importFile(await forgeExport('{"v":2,"entries":[],"profiles":[]}'), PW, FAST), code("unsupported-version"));
  await assert.rejects(C.importFile(await forgeExport(wrap(JSON.stringify(Array(10001).fill(0)))), PW, FAST), code("too-large"));

  // __proto__ outside of a field name is dropped like any unknown property.
  const { entries: [e] } = await C.importFile(await forgeExport(wrap(`[${ok.replace("{", '{"__proto__":{"admin":true},"extra":1,')}]`)), PW, FAST);
  assert.equal(Object.getPrototypeOf(e), Object.prototype);
  assert.deepEqual(e, entry());
  assert.equal({}.admin, undefined);
  assert.equal({}.polluted, undefined);
});

test("merge keeps both sides of a conflict and is idempotent", () => {
  const mine = { entries: [entry()], profiles: [{ id: "p1", label: "Maison", fields: { ville: "Lyon" } }] };
  const theirs = {
    entries: [entry({ id: "z" }), entry({ password: "older" }), entry({ id: "n", host: "new.org" })],
    profiles: [{ id: "p1", label: "Maison", fields: { ville: "Nice" } }],
  };
  const { data, summary } = C.mergeData(mine, theirs);
  assert.deepEqual(summary, { added: 1, skipped: 1, conflicts: 2 });
  assert.deepEqual(data.entries[0], entry());
  assert.deepEqual(data.entries.map((e) => e.password), ["S3CRET-value", "older", "S3CRET-value"]);
  assert.deepEqual(data.profiles.map((p) => p.fields.ville), ["Lyon", "Nice"]);
  assert.equal(new Set(data.entries.map((e) => e.id)).size, 3);
  assert.equal(mine.entries.length, 1);
  C.validateData({ v: 1, ...data });
  assert.deepEqual(C.mergeData(data, theirs).summary, { added: 0, skipped: 4, conflicts: 0 });
});

test("the largest vault that can be saved can be exported and imported", async () => {
  const { session } = await C.createVault(PW, FAST);
  const big = (n) => ({ entries: Array.from({ length: n }, (_, i) => entry({ id: `b${i}`, note: "x".repeat(9800) })), profiles: [] });
  await assert.rejects(C.seal(session, big(375)), code("too-large", "vault"));
  const data = big(365);
  await C.seal(session, data);
  const text = await C.exportFile(data, PW, FAST);
  assert.ok(text.length < C.MAX_IMPORT_BYTES);
  assert.equal((await C.importFile(text, PW, FAST)).entries.length, 365);
});

test("host normalisation", () => {
  for (const [input, expected] of [
    ["Example.COM", "example.com"], ["example.com.", "example.com"], ["https://www.example.com/login?x=1", "www.example.com"],
    ["example.com:443", "example.com"], ["example.com:80", "example.com"], ["example.com:8443", "example.com:8443"],
    ["https://example.com:443/", "example.com"], ["bücher.de", "xn--bcher-kva.de"], ["[::1]:3000", "[::1]:3000"],
    ["", null], ["a b", null], ["user@example.com", null], ["example.com/path", null], ["javascript:alert(1)", null],
    ["ftp://example.com", null], [null, null], [{}, null], ["..", null],
  ]) assert.equal(C.normalizeHost(input), expected, String(input));
  assert.notEqual(C.normalizeHost("www.example.com"), C.normalizeHost("example.com"));
});

// Real files written by the version that gave profiles no dates (KDF cost 1000).
const LEGACY = JSON.parse(readFileSync(new URL("fixtures/before-profile-dates.json", import.meta.url), "utf8"));

test("vaults and exports made before profiles had dates still open; unknown dates are 0", async () => {
  const expected = [{ id: "p1", label: "Maison", fields: { ville: "Lyon" }, createdAt: 0, updatedAt: 0 }];
  const opened = await C.unlock(LEGACY.vault, PW, FAST);
  assert.deepEqual(opened.data.profiles, expected);
  assert.equal(opened.data.entries[0].password, "old-entry");
  const again = await C.seal(opened.session, opened.data, 3);
  assert.deepEqual((await C.unlock(again, PW, FAST)).data, opened.data);
  assert.deepEqual((await C.changePassword(LEGACY.vault, PW, PW2, FAST)).data, opened.data);
  const imported = await C.importFile(LEGACY.exportFile, PW, FAST);
  assert.deepEqual(imported, opened.data);
  // Dates alone never make a duplicate.
  const dated = { entries: imported.entries, profiles: [{ ...expected[0], createdAt: T, updatedAt: T }] };
  assert.deepEqual(C.mergeData(dated, imported), { data: dated, summary: { added: 0, skipped: 2, conflicts: 0 } });
});
