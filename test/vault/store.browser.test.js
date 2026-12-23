// Drives store.js in a real Chrome (fresh context, never the user's profile). Skipped when Chrome is absent.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const PORT = 4400;
const ORIGIN = `http://localhost:${PORT}`;
const ROOT = new URL("../../public/app/js/vault/", import.meta.url);
const PW = "tortue violette 77 lampadaires";
const PW2 = "un autre secret assez long";

let server, browser, unavailable;
before(async () => {
  server = http.createServer(async (req, res) => {
    const name = new URL(req.url, ORIGIN).pathname.slice(1);
    if (name === "crypto.js" || name === "store.js") {
      res.setHeader("content-type", "text/javascript");
      res.end(await readFile(new URL(name, ROOT)));
    } else {
      res.setHeader("content-type", "text/html");
      res.end("<!doctype html><title>t</title><button>b</button>");
    }
  });
  await new Promise((ok, no) => server.once("error", no).listen(PORT, "localhost", ok));
  try { browser = await chromium.launch({ channel: "chrome", headless: true }); } catch (e) { unavailable = `Chrome unavailable: ${e.message.split("\n")[0]}`; }
});
after(async () => { await browser?.close(); server?.closeAllConnections(); server?.close(); });

/** Opens a tab with `vault` ready. `options` are the internal test options; null = the real public constructor. */
async function tab(context, options = { iterations: 1000 }) {
  const page = await context.newPage();
  await page.goto(ORIGIN);
  await load(page, options);
  return page;
}
const load = (page, options) => page.evaluate(async (options) => {
  const S = await import("/store.js");
  window.S = S;
  window.events = [];
  window.vault = new S.Vault(options ? { [S.TEST_OPTIONS]: options } : undefined);
  vault.onchange((e) => events.push(`${e.reason}:${e.status}`));
  window.attempt = async (fn) => { try { return { ok: await fn() }; } catch (e) { return { code: e.code, reason: e.reason, text: String(e) }; } };
  await vault.ready;
}, options);
const status = (page) => page.evaluate(() => vault.status());
const until = (page, fn, arg) => page.waitForFunction(fn, arg, { timeout: 8000, polling: 25 });

function browserTest(name, fn) {
  test(name, async (t) => {
    if (unavailable) return t.skip(unavailable);
    const context = await browser.newContext();
    try { await fn(context, t); } finally { await context.close(); }
  });
}

browserTest("full life with the real KDF cost: page stays responsive, no secret leaks", async (context, t) => {
  const page = await context.newPage();
  const seen = [];
  page.on("console", (m) => seen.push(m.text()));
  page.on("pageerror", (e) => seen.push(String(e)));
  context.on("request", (r) => seen.push(r.url() + (r.postData() ?? "")));
  await page.goto(ORIGIN);
  await load(page, null);
  assert.equal(await status(page), "none");
  assert.equal((await page.evaluate(() => attempt(() => vault.unlock("nothing here yet")))).code, "not-found");

  const timing = await page.evaluate(async (pw) => {
    let last = performance.now(), gap = 0;
    const timer = setInterval(() => { const n = performance.now(); gap = Math.max(gap, n - last); last = n; }, 5);
    const start = performance.now();
    await vault.create(pw);
    clearInterval(timer);
    return { total: performance.now() - start, gap };
  }, PW);
  t.diagnostic(`create: ${timing.total.toFixed(0)} ms, longest freeze ${timing.gap.toFixed(0)} ms`);
  assert.ok(timing.gap < 100, `froze for ${timing.gap} ms`);

  const saved = await page.evaluate(() => vault.save({ host: "WWW.Example.com.", username: "alice", password: "S3CRET-value" }));
  assert.equal(saved.host, "www.example.com");
  await page.evaluate(() => vault.profiles.save({ label: "Maison", fields: { ville: "Lyonville" } }));
  assert.deepEqual(await page.evaluate(() => ["www.example.com", "https://www.example.com/a", "example.com", "a.www.example.com", "bad host"].map((h) => vault.list(h).length)), [1, 1, 0, 0, 0]);
  assert.equal((await page.evaluate((pw) => attempt(() => vault.create(pw)), PW)).code, "conflict");
  await until(page, () => vault.persisted !== null);
  t.diagnostic(`persisted: ${await page.evaluate(() => vault.persisted)}`);

  const updated = await page.evaluate((e) => vault.save({ ...e, password: "S3CRET-two" }), saved);
  assert.equal(updated.createdAt, saved.createdAt);
  assert.ok(updated.updatedAt > saved.updatedAt);
  assert.equal((await page.evaluate((e) => attempt(() => vault.save({ ...e, password: "stale" })), saved)).code, "conflict");
  assert.equal((await page.evaluate(() => attempt(() => vault.save({ host: "a/b", password: "S3CRET-x" })))).code, "invalid-input");

  await page.evaluate(() => vault.lock());
  assert.equal(await status(page), "locked");
  for (const call of ["vault.list()", "vault.profiles.list()", "vault.save({host:'a.b'})", "vault.exportText('x')", "vault.importText('','x')", "vault.changePassword('a','b')"]) {
    assert.equal((await page.evaluate((c) => attempt(() => (0, eval)(c)), call)).code, "locked", call);
  }
  const wrong = await page.evaluate((pw) => attempt(() => vault.unlock(pw)), "S3CRET mauvais mot");
  assert.equal(wrong.code, "wrong-password");
  assert.ok(!wrong.text.includes("S3CRET"));

  await page.reload();
  await load(page, null);
  assert.equal(await status(page), "locked");
  await page.evaluate((pw) => vault.unlock(pw), PW);
  assert.deepEqual(await page.evaluate(() => vault.list().map((e) => e.password)), ["S3CRET-two"]);

  const traces = await page.evaluate(async () => {
    const db = await new Promise((ok) => { const r = indexedDB.open("navio-app"); r.onsuccess = () => ok(r.result); });
    const rows = await new Promise((ok) => { const r = db.transaction("vault").objectStore("vault").getAll(); r.onsuccess = () => ok(r.result); });
    db.close();
    return JSON.stringify([rows, { ...localStorage }, { ...sessionStorage }, location.href, document.documentElement.outerHTML, document.cookie]);
  });
  for (const word of ["S3CRET", "alice", "example.com", "Lyonville", "tortue"]) {
    assert.ok(!traces.includes(word), `stored in clear: ${word}`);
    assert.ok(!seen.join("\n").includes(word), `logged or sent: ${word}`);
  }
  assert.ok(seen.every((s) => s.startsWith(ORIGIN)), seen.join("\n"));

  await page.evaluate(() => vault.destroy());
  assert.equal(await status(page), "none");
  await page.reload();
  await load(page, null);
  assert.equal(await status(page), "none");
});

browserTest("two tabs: live updates and 60 crossed writes without a loss", async (context) => {
  const a = await tab(context), b = await tab(context);
  await a.evaluate((pw) => vault.create(pw), PW);
  await until(b, () => vault.status() === "locked");
  await b.evaluate((pw) => vault.unlock(pw), PW);
  const id = await a.evaluate(async () => (await vault.save({ host: "one.com", username: "u", password: "1" })).id);
  await until(b, () => vault.list("one.com").length === 1);

  const burst = (page, name) => page.evaluate((name) => Promise.all(Array.from({ length: 30 }, (_, i) => vault.save({ host: `${name}${i}.com`, username: name, password: "x" }))), name);
  await Promise.all([burst(a, "a"), burst(b, "b")]);
  for (const page of [a, b]) await until(page, () => vault.list().length === 61);

  // Same entry edited from an outdated form in the other tab.
  const stale = await b.evaluate((id) => { window.form = vault.list().find((e) => e.id === id); return form; }, id);
  await a.evaluate((e) => vault.save({ ...e, password: "newer" }), stale);
  assert.equal((await b.evaluate(() => attempt(() => vault.save({ ...form, password: "older" })))).code, "conflict");
  assert.equal(await b.evaluate(() => vault.list("one.com")[0].password), "newer");
});

browserTest("two windows edit or delete the same item: no lost edit, no resurrection, import included", async (context) => {
  const a = await tab(context), b = await tab(context);
  await a.evaluate((pw) => vault.create(pw), PW);
  await b.evaluate((pw) => vault.unlock(pw), PW);
  const kinds = {
    entry: { save: (p, x) => p.evaluate((x) => attempt(() => vault.save(x)), x), list: (p) => p.evaluate(() => vault.list()),
      remove: (p, id) => p.evaluate((id) => vault.remove(id), id), fresh: { host: "one.com", username: "u", password: "1" }, first: { password: "first" }, second: { password: "second" } },
    profile: { save: (p, x) => p.evaluate((x) => attempt(() => vault.profiles.save(x)), x), list: (p) => p.evaluate(() => vault.profiles.list()),
      remove: (p, id) => p.evaluate((id) => vault.profiles.remove(id), id), fresh: { label: "Maison", fields: { ville: "1" } }, first: { fields: { ville: "first" } }, second: { fields: { ville: "second" } } },
  };
  for (const [kind, k] of Object.entries(kinds)) {
    const { ok: form } = await k.save(a, k.fresh); // both windows show this version
    assert.ok(form.createdAt > 0 && form.updatedAt === form.createdAt, kind);
    const { ok: first } = await k.save(a, { ...form, ...k.first });
    assert.ok(first.updatedAt > form.updatedAt && first.createdAt === form.createdAt, kind);
    const late = await k.save(b, { ...form, ...k.second });
    assert.deepEqual([late.code, late.reason], ["conflict", `${kind}-changed`]);
    assert.deepEqual(await k.list(b), [first]);
    const { ok: second } = await k.save(b, { ...first, ...k.second }); // reloaded, then saved
    assert.ok(second.updatedAt > first.updatedAt, kind);

    // A backup of an older state never overwrites, and brings a deleted item back only because the user imports it.
    const backup = await b.evaluate((pw) => vault.exportText(pw), PW2);
    const load = (p) => p.evaluate(([t, pw]) => vault.importText(t, pw), [backup, PW2]);
    const { ok: third } = await k.save(b, { ...second, ...k.first });
    assert.equal((await load(a)).conflicts, 1, kind);
    const both = await k.list(a);
    assert.equal(both.length, 2);
    assert.deepEqual(both[0], third);
    assert.notEqual(both[1].id, third.id);
    for (const x of both) assert.equal(await k.remove(a, x.id), true);

    for (const gone of [third, { ...third, updatedAt: undefined }]) {
      const r = await k.save(b, { ...gone, ...k.second });
      assert.deepEqual([r.code, r.reason], ["not-found", kind]);
    }
    assert.deepEqual(await k.list(b), []);
    assert.equal(await k.remove(b, third.id), false);
    assert.equal((await load(b)).added, 1, kind);
    assert.deepEqual(await k.list(b), [second]);
    assert.equal((await k.save(b, { ...third, ...k.second })).code, "conflict"); // form older than the import
    // "Save it anyway" after not-found: same content without the id.
    const { ok: kept } = await k.save(b, { ...third, id: undefined, updatedAt: undefined });
    assert.notEqual(kept.id, third.id);
    for (const x of await k.list(b)) await k.remove(b, x.id);
  }
});

browserTest("a stored vault from before profile dates opens, and its profiles get the conflict check", async (context) => {
  const legacy = JSON.parse(await readFile(new URL("fixtures/before-profile-dates.json", import.meta.url), "utf8"));
  const a = await context.newPage();
  await a.goto(ORIGIN);
  await a.evaluate((record) => new Promise((ok, no) => {
    const r = indexedDB.open("navio-app");
    r.onupgradeneeded = () => r.result.createObjectStore("vault");
    r.onsuccess = () => {
      const tx = r.result.transaction("vault", "readwrite");
      tx.objectStore("vault").put(record, "main");
      tx.oncomplete = () => { r.result.close(); ok(); };
      tx.onabort = no;
    };
  }), legacy.vault);
  await load(a, { iterations: 1000 });
  const b = await tab(context);
  for (const p of [a, b]) await p.evaluate((pw) => vault.unlock(pw), PW);
  const [form] = await b.evaluate(() => vault.profiles.list());
  assert.equal(form.updatedAt, 0);
  const saved = await a.evaluate((p) => vault.profiles.save({ ...p, fields: { ville: "Nice" } }), form);
  assert.ok(saved.updatedAt > 0);
  assert.equal((await b.evaluate((p) => attempt(() => vault.profiles.save({ ...p, label: "x" })), form)).code, "conflict");
  assert.deepEqual((await b.evaluate(([t, pw]) => vault.importText(t, pw), [legacy.exportFile, PW])), { added: 0, skipped: 1, conflicts: 1 });
});

browserTest("two tabs without BroadcastChannel: the revision check alone protects the data", async (context) => {
  await context.addInitScript(() => { delete window.BroadcastChannel; });
  const a = await tab(context), b = await tab(context);
  await a.evaluate((pw) => vault.create(pw), PW);
  await b.evaluate((pw) => vault.unlock(pw), PW);
  await a.evaluate(() => vault.save({ host: "a.com", password: "1" }));
  await b.evaluate(() => vault.save({ host: "b.com", password: "2" }));
  assert.deepEqual(await b.evaluate(() => vault.list().map((e) => e.host)), ["a.com", "b.com"]);
  await a.evaluate(([o, n]) => vault.changePassword(o, n), [PW, PW2]);
  assert.equal((await b.evaluate(() => attempt(() => vault.save({ host: "c.com", password: "3" })))).code, "locked");
  await a.evaluate(() => vault.destroy());
  assert.equal((await b.evaluate((pw) => attempt(() => vault.unlock(pw)), PW2)).code, "not-found");
});

browserTest("two tabs: lock, password change and erase reach the other tab", async (context) => {
  const a = await tab(context), b = await tab(context);
  const both = await Promise.all([a, b].map((p) => p.evaluate((pw) => attempt(() => vault.create(pw)), PW)));
  assert.deepEqual(both.map((r) => r.code ?? "ok").sort(), ["conflict", "ok"]);
  for (const p of [a, b]) await p.evaluate((pw) => vault.unlock(pw), PW);
  await a.evaluate(() => vault.lock());
  await until(b, () => vault.status() === "locked");
  for (const p of [a, b]) await p.evaluate((pw) => vault.unlock(pw), PW);
  await b.evaluate(() => vault.save({ host: "b.com", password: "from b" }));
  await a.evaluate(([o, n]) => vault.changePassword(o, n), [PW, PW2]);
  await until(b, () => events.includes("password-changed:locked"));
  assert.equal((await b.evaluate((pw) => attempt(() => vault.unlock(pw)), PW)).code, "wrong-password");
  await b.evaluate((pw) => vault.unlock(pw), PW2);
  assert.equal(await b.evaluate(() => vault.list("b.com")[0].password), "from b");
  await a.evaluate(() => vault.destroy());
  await until(b, () => vault.status() === "none");
});

browserTest("password change interrupted: failed write, lock, closed tab", async (context) => {
  let page = await tab(context);
  await page.evaluate(async (pw) => { await vault.create(pw); await vault.save({ host: "keep.com", password: "kept" }); }, PW);
  const usable = async () => {
    const other = await tab(context);
    await other.evaluate((pw) => vault.unlock(pw), PW);
    assert.equal(await other.evaluate(() => vault.list("keep.com")[0].password), "kept");
    await other.close();
  };
  for (const kind of ["throw", "abort"]) {
    const r = await page.evaluate(async ([o, n, kind]) => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (kind === "throw") throw new DOMException("full", "QuotaExceededError");
        put.apply(this, args); // written, then rolled back
        this.transaction.abort();
      };
      try { return await attempt(() => vault.changePassword(o, n)); } finally { IDBObjectStore.prototype.put = put; }
    }, [PW, PW2, kind]);
    assert.equal(r.code, "storage-unavailable", kind);
    assert.equal(await status(page), "unlocked");
    await usable();
  }
  const r = await page.evaluate(([o, n]) => { const p = attempt(() => vault.changePassword(o, n)); setTimeout(() => vault.lock(), 0); return p; }, [PW, PW2]);
  assert.equal(r.code, "locked");
  await usable();

  // Real cost, tab closed in the middle of the derivation.
  const context2 = await browser.newContext();
  try {
    page = await tab(context2, null);
    await page.evaluate((pw) => vault.create(pw), PW);
    await page.evaluate(([o, n]) => { vault.changePassword(o, n); }, [PW, PW2]);
    await page.close();
    page = await tab(context2, null);
    await page.evaluate((pw) => vault.unlock(pw), PW);
  } finally { await context2.close(); }
});

browserTest("idle lock, computer sleep, pagehide", async (context) => {
  const page = await tab(context, { iterations: 1000, idleMs: 600 });
  await page.evaluate((pw) => vault.create(pw), PW);
  for (let i = 0; i < 5; i++) { await page.waitForTimeout(250); await page.keyboard.press("Shift"); }
  assert.equal(await status(page), "unlocked"); // activity keeps it open
  await until(page, () => events.includes("idle:locked"));

  const other = await tab(context); // real 5 minutes
  await other.evaluate((pw) => vault.unlock(pw), PW);
  const jump = (ms) => other.evaluate((ms) => { const real = Date.now; Date.now = () => real.call(Date) + ms; }, ms);
  await jump(4 * 60000);
  assert.equal(await status(other), "unlocked");
  await jump(61000);
  await other.keyboard.press("Shift"); // waking up with a key press must not renew the delay
  assert.equal(await other.evaluate(() => events.at(-1)), "idle:locked");

  await other.evaluate((pw) => vault.unlock(pw), PW);
  await other.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  assert.equal(await status(other), "locked");
  assert.equal(await other.evaluate(() => events.at(-1)), "pagehide:locked");
  // Locking during an unlock wins.
  assert.equal((await other.evaluate((pw) => { const p = attempt(() => vault.unlock(pw)); setTimeout(() => vault.lock(), 0); return p; }, PW)).code, "locked");
  assert.equal(await status(other), "locked");
});

browserTest("export and import between two browsers", async (context) => {
  const page = await tab(context);
  const text = await page.evaluate(async ([pw, pw2]) => {
    await vault.create(pw);
    await vault.save({ host: "x.com", username: "u", password: "imported" });
    await vault.profiles.save({ label: "Maison", fields: { ville: "Lyon" } });
    return vault.exportText(pw2);
  }, [PW, PW2]);
  const context2 = await browser.newContext();
  try {
    const p2 = await tab(context2);
    await p2.evaluate(async (pw) => { await vault.create(pw); await vault.save({ host: "x.com", username: "u", password: "mine" }); }, PW);
    const run = (t, pw) => p2.evaluate(([t, pw]) => attempt(() => vault.importText(t, pw)), [t, pw]);
    assert.equal((await run(text, PW)).code, "wrong-password");
    assert.equal((await run("{", PW2)).code, "corrupt");
    assert.deepEqual((await run(text, PW2)).ok, { added: 1, skipped: 0, conflicts: 1 });
    assert.deepEqual(await p2.evaluate(() => vault.list("x.com").map((e) => e.password)), ["mine", "imported"]);
    assert.deepEqual((await run(text, PW2)).ok, { added: 0, skipped: 2, conflicts: 0 });
  } finally { await context2.close(); }
});

browserTest("IndexedDB unavailable, blocked, or already created by something else", async (context) => {
  const broken = await browser.newContext();
  try {
    await broken.addInitScript(() => Object.defineProperty(window, "indexedDB", { get() { throw new DOMException("denied", "SecurityError"); } }));
    const page = await tab(broken);
    assert.equal(await status(page), "none");
    assert.equal(await page.evaluate(() => vault.error), "storage-unavailable");
    assert.equal((await page.evaluate((pw) => attempt(() => vault.create(pw)), PW)).code, "storage-unavailable");
  } finally { await broken.close(); }

  const page = await context.newPage();
  await page.goto(ORIGIN);
  // An old connection that refuses to close blocks the upgrade; once it is gone everything works.
  await page.evaluate(() => new Promise((ok) => { const r = indexedDB.open("navio-app"); r.onsuccess = () => { window.old = r.result; ok(); }; }));
  await load(page, { iterations: 1000 });
  const blocked = await page.evaluate((pw) => attempt(() => vault.create(pw)), PW);
  assert.equal(blocked.code, "storage-unavailable");
  assert.equal(blocked.reason, "blocked");
  await page.evaluate(() => old.close());
  await page.evaluate((pw) => vault.create(pw), PW);
  assert.equal(await status(page), "unlocked");
});
