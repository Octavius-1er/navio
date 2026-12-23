// Runs the real shell in Chrome (headless, throw-away profile) against local fixtures. Skipped without Chrome.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setUp } from "./chrome.js";
import { startServers } from "./server.js";

const { browserTest, open, shared } = setUp({ appPort: 4200, contentPort: 4201 });

browserTest("loads a page and reports address, title, icon and loading", async (t) => {
  const app = await open(t);
  await app.go("a", "/one.html");
  await app.wait("tab:title", { title: "Page one" });
  const icon = await app.wait("tab:icon");
  assert.match(icon.url, /^data:image\/png;base64,/);
  const log = await app.log();
  assert.deepEqual(log.filter((m) => m.type === "tab:url").map((m) => m.url), [`${shared.servers.site}/one.html`]);
  assert.deepEqual(log.filter((m) => m.type === "tab:loading").map((m) => m.loading), [true, false]);
});

browserTest("keeps standards mode when the structure of a page is unusual", async (t) => {
  const app = await open(t);
  for (const [kind, mode] of [["late", "CSS1Compat"], ["bare", "CSS1Compat"], ["none", "BackCompat"]]) {
    const frame = await app.go("a", `/doctype/${kind}`);
    assert.equal(await frame.evaluate(() => document.compatMode), mode, kind);
  }
});

browserTest("follows links and redirects, and handles pages without HTML", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/one.html");
  await app.clear();
  await frame.click("#next");
  await app.wait("tab:url", { url: `${shared.servers.site}/two.html` });
  await app.wait("tab:loading", { loading: false });
  await app.go("a", "/redirect", false);
  await app.wait("tab:url", { url: `${shared.servers.site}/one.html?redirected` });
  await app.go("a", "/text", false);
  await app.wait("tab:url", { url: `${shared.servers.site}/text` });
  await app.go("a", "/nothing", false); // 204: the page stays and loading ends
  await app.go("a", "/file", false); // download: same
  assert.ok(!(await app.log()).some((m) => m.type === "tab:url"));
});

browserTest("shows a French error page, without interpreting the address, and retries", async (t) => {
  const app = await open(t);
  await app.go("a", "/drop?<img src=x onerror=alert(1)>");
  const error = await app.wait("tab:error");
  assert.ok(error.message.length > 10);
  const frame = app.page.frames().find((f) => f.url().includes("drop"));
  assert.equal(await frame.locator("img").count(), 0);
  assert.match(await frame.locator("code").textContent(), /drop\?/);
  await app.clear();
  await frame.click("text=Réessayer");
  await app.wait("tab:loading", { loading: true });
  await app.wait("tab:error");
});

browserTest("keeps hidden tabs, removes closed ones", async (t) => {
  const app = await open(t);
  const a = await app.go("a", "/one.html");
  await a.fill("#text", "kept");
  await a.evaluate(() => scrollTo(0, 500));
  await app.go("b", "/two.html");
  await app.send("tab:select", { tabId: "a" });
  assert.equal(await a.inputValue("#text"), "kept");
  assert.equal(await a.evaluate(() => scrollY), 500);
  const shell = app.page.frames().find((f) => f.url().endsWith("/shell.html"));
  assert.equal(await shell.locator("#tabs > iframe").count(), 2);
  await app.send("tab:close", { tabId: "a" });
  await app.page.waitForTimeout(100);
  assert.equal(await shell.locator("#tabs > iframe").count(), 1);
});

browserTest("back and forward never move another tab", async (t) => {
  const app = await open(t);
  await app.go("a", "/one.html");
  await app.go("a", "/two.html", false);
  await app.go("b", "/one.html");
  await app.go("b", "/two.html", false);
  await app.clear();
  await app.send("tab:back", { tabId: "a" }); // must load again: b moved since
  await app.wait("tab:url", { tabId: "a", url: `${shared.servers.site}/one.html` });
  await app.wait("tab:loading", { tabId: "a", loading: false });
  await app.send("tab:forward", { tabId: "a" });
  await app.wait("tab:url", { tabId: "a", url: `${shared.servers.site}/two.html` });
  await app.wait("tab:loading", { tabId: "a", loading: false });
  assert.ok(!(await app.log()).some((m) => m.tabId === "b"));
  await app.send("tab:back", { tabId: "b" });
  await app.wait("tab:url", { tabId: "b", url: `${shared.servers.site}/one.html` });
  assert.equal((await app.log()).filter((m) => m.tabId === "a" && m.type === "tab:url").length, 2);
});

browserTest("follows addresses changed by scripts, and the page's own back", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/one.html");
  await frame.click("#push");
  await app.wait("tab:url", { url: `${shared.servers.site}/pushed` });
  await app.clear();
  await frame.click("#back");
  await app.wait("tab:url", { url: `${shared.servers.site}/one.html` });
  await app.wait("tab:title", { title: "popstate" }); // same document: nothing was loaded again
});

browserTest("new windows become tabs, once per gesture", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/one.html");
  const opened = async (action) => {
    await app.clear();
    await action();
    await app.page.waitForTimeout(500);
    return (await app.log()).filter((m) => m.type === "tab:open").map((m) => m.url.split("?")[1]);
  };
  assert.deepEqual(await opened(() => frame.click("#blank")), ["blank"]);
  assert.deepEqual(await opened(() => frame.click("#cancelled")), []);
  assert.deepEqual(await opened(() => frame.click("#stopped")), ["stopped"]);
  assert.deepEqual(await opened(() => frame.click("#stopcancel")), []);
  assert.deepEqual(await opened(() => frame.click("#open")), ["open"]);
  assert.deepEqual(await opened(() => frame.click("#doublelink")), ["double"]);
  await app.page.waitForTimeout(10_000); // the limit per ten seconds
  assert.deepEqual(await opened(() => frame.click("#later")), ["later"]);
  assert.deepEqual(await opened(() => frame.click("#detached")), ["detached"]);
  assert.deepEqual(await opened(() => frame.click("#many")), ["many0"]);
  assert.deepEqual(await opened(() => frame.click("#blank", { modifiers: ["ControlOrMeta"] })), ["blank"]);
  await app.page.waitForTimeout(5_000);
  assert.deepEqual(await opened(() => frame.evaluate(() => { window.open("/two.html?quiet"); })), []); // no gesture
  assert.equal(app.context.pages().length, 1);
});

browserTest("links to a frame of the page stay in the page", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/one.html");
  await frame.click("#named");
  await app.page.waitForTimeout(500);
  assert.ok(!(await app.log()).some((m) => m.type === "tab:open"));
  assert.ok(frame.childFrames()[0].url().includes("two.html"));
  assert.equal((await app.log()).filter((m) => m.type === "tab:url").length, 1);
});

browserTest("a sign-in window can answer the page that opened it", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/one.html");
  const popup = app.context.waitForEvent("page");
  await frame.click("#popup");
  await popup;
  await frame.waitForFunction(() => document.getElementById("out").textContent.includes("signed-in"), null, { timeout: 10_000 });
  assert.equal(await frame.textContent("#out"), `${shared.servers.site} signed-in`);
  await frame.waitForFunction(() => window.pop.closed);
});

browserTest("a page opened outside Navio goes back to the app", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/one.html");
  const page = await app.context.newPage();
  await page.goto(frame.url());
  assert.equal(page.url(), `${shared.servers.appOrigin}/#open=${encodeURIComponent(`${shared.servers.site}/one.html`)}`);
});

browserTest("reads submitted forms, and only what it may", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/forms.html");
  const forms = async () => { await app.page.waitForTimeout(200); const all = (await app.log()).filter((m) => m.type === "form:submitted"); await app.clear(); return all; };
  await app.clear();

  // No form element, sent with fetch, field emptied by the page's own handler.
  await frame.fill("#user", "alice"); await frame.fill("#pass", "pw-1");
  await frame.click("#show");
  assert.deepEqual(await forms(), []);
  await frame.click("#fetch");
  assert.deepEqual(await forms(), [{ navio: 1, type: "form:submitted", tabId: "a", username: "alice", password: "pw-1", fields: {} }]);
  await frame.fill("#pass", "pw-2"); await frame.press("#pass", "Enter");
  assert.deepEqual((await forms()).map((m) => m.password), ["pw-2"]);

  // Card data in every disguise.
  for (const [name, value] of Object.entries({ fullname: "Alice Martin", phone: "0600000000", adresse: "1 rue des Tests", cardNumber: "4242424242424242", cvc: "123", ref: "4242 4242 4242 4242", "cc-name": "ALICE M", n1: "4242" })) await frame.fill(`#pay [name="${name}"]`, value);
  await frame.click("#pay button");
  assert.deepEqual(await forms(), []); // nothing at all from a form that takes cards

  await frame.fill("#search input", "weather"); await frame.click("#search button");
  assert.deepEqual(await forms(), []);

  for (const [name, value] of Object.entries({ firstName: "Alice", lastName: "Martin", mail: "alice@example.test", p1: "new", p2: "new" })) await frame.fill(`#signup [name="${name}"]`, value);
  await frame.press("#signup [name=p2]", "Enter"); // keydown, click and submit: one message
  assert.deepEqual((await forms()).map(({ username, password, fields }) => ({ username, password, fields })), [{ username: "alice@example.test", password: "new", fields: { "given-name": "Alice", "family-name": "Martin", email: "alice@example.test" } }]);

  await frame.fill("#step1 input", "bob@example.test"); await frame.click("#step1 button");
  assert.deepEqual(await forms(), []);
  await frame.fill("#step2 input", "two-steps"); await frame.click("#step2 button");
  assert.deepEqual((await forms()).map(({ username, password }) => ({ username, password })), [{ username: "bob@example.test", password: "two-steps" }]);

  // A real submission, which leaves the page.
  await frame.fill("#login [name=email]", "carol@example.test"); await frame.fill("#login [name=pw]", "pw-3"); await frame.fill("#login [name=otp]", "654321");
  await frame.click("#go");
  await app.wait("tab:title", { title: "Signed in" });
  const [sent, ...more] = await forms();
  assert.deepEqual(more, []);
  assert.deepEqual([sent.username, sent.password], ["carol@example.test", "pw-3"]);
  assert.ok(!/HIDDEN|654321/.test(JSON.stringify(sent)));
});

browserTest("ignores forms of nested frames", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/one.html");
  await frame.childFrames()[0].click("button");
  await app.page.waitForTimeout(300);
  assert.ok(!(await app.log()).some((m) => m.type === "form:submitted"));
});

browserTest("shortcuts work from a page and typing does not trigger them", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/one.html");
  await frame.click("#text");
  await app.clear();
  await app.page.keyboard.type("Hello tlw 12");
  assert.equal(await frame.inputValue("#text"), "Hello tlw 12");
  assert.ok(!(await app.log()).some((m) => m.type === "shortcut"));
  await app.page.keyboard.press("Alt+PageDown");
  await app.page.keyboard.press("Alt+PageUp");
  await app.page.keyboard.press("ControlOrMeta+l");
  await app.page.keyboard.press("F5");
  await app.page.waitForTimeout(200);
  assert.deepEqual((await app.log()).filter((m) => m.type === "shortcut").map((m) => m.name), ["nexttab", "prevtab", "focusurl", "reload"]);
});

browserTest("cookie updates do not hold requests", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/one.html");
  const { times, last } = await frame.evaluate(async () => {
    const times = []; let last;
    for (let i = 0; i < 5; i++) { const at = performance.now(); last = await (await fetch("/cookie")).json(); times.push(Math.round(performance.now() - at)); }
    return { times, last };
  });
  t.diagnostic(`cookie requests: ${times.join(", ")} ms`);
  assert.ok(Math.max(...times) < 900, times.join());
  assert.match(last.cookie, /seen=1/);
});

browserTest("recovers when the relay restarts and forgets its tokens", async (t) => {
  const app = await open(t);
  await app.go("a", "/one.html");
  const before = shared.servers.knobs.tokens;
  await shared.servers.restart();
  await app.go("a", "/two.html", false);
  await app.wait("tab:title", { title: "Page two" });
  assert.ok(shared.servers.knobs.tokens > before);
});

browserTest("survives a relay that is away for a few seconds", async (t) => {
  const app = await open(t);
  await app.go("a", "/one.html");
  shared.servers.knobs.refuseSockets = true;
  await shared.servers.restart();
  setTimeout(() => { shared.servers.knobs.refuseSockets = false; }, 2500);
  await app.send("tab:navigate", { tabId: "a", url: `${shared.servers.site}/two.html` });
  await app.wait("tab:title", { title: "Page two" }, 20_000);
});

browserTest("renews the token before it expires", async (t) => {
  shared.servers.knobs.tokenLife = 5000;
  t.after(() => { shared.servers.knobs.tokenLife = 6 * 3600_000; });
  const app = await open(t);
  const before = shared.servers.knobs.tokens;
  await app.page.waitForTimeout(5500);
  assert.ok(shared.servers.knobs.tokens > before);
  await app.go("a", "/one.html");
});

browserTest("reports a relay that never answers", async (t) => {
  shared.servers.knobs.tokenAnswer = { status: 502, body: "bad gateway" };
  t.after(() => { shared.servers.knobs.tokenAnswer = null; });
  const before = shared.servers.knobs.tokens;
  const app = await open(t, { ready: false });
  const fatal = await app.wait("fatal", {}, 50_000);
  assert.equal(fatal.code, "relay");
  assert.equal(shared.servers.knobs.tokens - before, 6);
});

browserTest("does not insist when the server explains its refusal", async (t) => {
  shared.servers.knobs.tokenAnswer = { status: 503, body: { error: "x", code: "disabled" } };
  t.after(() => { shared.servers.knobs.tokenAnswer = null; });
  const before = shared.servers.knobs.tokens;
  const app = await open(t, { ready: false });
  const fatal = await app.wait("fatal");
  assert.deepEqual([fatal.code, /désactivé/.test(fatal.message)], ["relay", true]);
  assert.equal(shared.servers.knobs.tokens - before, 1);
});

browserTest("tells the user when the quota is reached, and stops asking", async (t) => {
  const small = await startServers({ appPort: 4203, contentPort: 4204, env: { RELAY_MB_PER_IP_PER_DAY: "1" } });
  t.after(() => small.close());
  const app = await open(t, { servers: small });
  const before = small.knobs.tokens;
  await app.send("tab:create", { tabId: "a", url: "http://site.test/big" });
  const fatal = await app.wait("fatal");
  assert.deepEqual([fatal.code, /limite/.test(fatal.message)], ["relay", true]);
  await app.send("tab:navigate", { tabId: "a", url: "http://site.test/one.html" });
  assert.match((await app.wait("tab:error", { url: "http://site.test/one.html" })).message, /limite/);
  await app.page.waitForTimeout(2000);
  assert.equal(small.knobs.tokens, before);
});

browserTest("refuses a browser that cannot transfer streams", async (t) => {
  const context = await shared.browser.newContext();
  await context.addInitScript(() => {
    const original = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (data, transfer) {
      if (transfer?.some?.((item) => item instanceof ReadableStream)) throw new DOMException("no", "DataCloneError");
      return original.call(this, data, transfer);
    };
  });
  const app = await open(t, { context, ready: false });
  assert.equal((await app.wait("fatal")).code, "unsupported");
});

browserTest("ignores messages that do not come from the app", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/one.html");
  await app.clear();
  await app.send("tab:navigate", { tabId: "a", url: "javascript:alert(1)" });
  // From a page of the content origin, straight to the real shell window.
  const shell = app.page.frames().find((f) => f.url().endsWith("/shell.html"));
  await shell.evaluate(() => postMessage({ navio: 1, type: "tab:close", tabId: "a" }, "*"));
  await app.page.waitForTimeout(300);
  assert.equal(await shell.locator("#tabs > iframe").count(), 1);
  assert.deepEqual((await app.log()).filter((m) => m.type !== "tab:icon"), []);
  assert.equal(await frame.title(), "Page one");
});

browserTest("erases everything and starts again", async (t) => {
  const app = await open(t);
  const other = await open(t, { context: app.context }); // a second window of Navio, which also holds the database
  await other.go("z", "/one.html");
  const frame = await app.go("a", "/one.html");
  await frame.evaluate(async () => {
    localStorage.setItem("k", "v"); sessionStorage.setItem("k", "v"); document.cookie = "c=1";
    await new Promise((r) => { const q = indexedDB.open("site"); q.onsuccess = () => r(); });
    await (await caches.open("site")).put("/x", new Response("x"));
    await fetch("/cookie");
  });
  await app.clear(); await other.clear();
  await app.send("data:clear", {});
  await app.wait("data:cleared", {}, 15_000);
  await app.wait("ready", {}, 30_000);
  await other.wait("ready", {}, 30_000);
  const again = await app.go("a", "/one.html");
  assert.deepEqual(await again.evaluate(async () => ({ local: localStorage.getItem("k"), session: sessionStorage.getItem("k"), cookie: document.cookie })), { local: null, session: null, cookie: "" });
  const shell = app.page.frames().find((f) => f.url().endsWith("/shell.html"));
  assert.deepEqual(await shell.evaluate(async () => ({ databases: (await indexedDB.databases()).map((d) => d.name), caches: await caches.keys(), local: localStorage.length })),
    { databases: ["__scramjet_controller"], caches: [], local: 0 });
});

browserTest("keeps working when another window installs a new service worker", async (t) => {
  t.after(() => { shared.servers.knobs.workerVersion = 1; });
  const app = await open(t);
  await app.go("a", "/one.html");
  shared.servers.knobs.workerVersion = 2;
  await app.go("a", "/two.html", false); // the browser may look for updates here: the old worker must stay in charge
  await open(t, { context: app.context }); // takes the new version
  await app.go("a", "/one.html", false);
  await app.wait("tab:title", { title: "Page one" });
});

browserTest("keeps working when the browser stops the service worker", async (t) => {
  const app = await open(t);
  await app.go("a", "/one.html");
  await app.page.waitForTimeout(5500); // Scramjet ignores restarts during its first seconds
  const cdp = await app.context.newCDPSession(app.page);
  await cdp.send("ServiceWorker.enable");
  await cdp.send("ServiceWorker.stopAllWorkers");
  await app.go("a", "/two.html", false);
  await app.wait("tab:title", { title: "Page two" });
});

browserTest("tells when the tab can go back and forward", async (t) => {
  const app = await open(t);
  const told = async () => (await app.log()).filter((m) => m.type === "tab:history").map(({ tabId, canBack, canForward }) => [tabId, canBack, canForward]);
  await app.go("a", "/one.html");
  assert.deepEqual(await told(), [["a", false, false]]);
  await app.go("a", "/two.html", false);
  assert.deepEqual(await told(), [["a", true, false]]);
  await app.clear();
  await app.send("tab:back", { tabId: "a" });
  await app.wait("tab:history", { tabId: "a", canBack: false, canForward: true });
  await app.wait("tab:loading", { tabId: "a", loading: false });
  await app.frame("/one.html").click("#push"); // a new address removes the way forward
  await app.wait("tab:history", { tabId: "a", canBack: true, canForward: false });
  assert.equal((await told()).length, 2);
});

browserTest("links opened aside stay in the background, and twenty in a row all open", async (t) => {
  const app = await open(t);
  const frame = await app.go("a", "/one.html");
  const opened = async () => { await app.page.waitForTimeout(400); const all = (await app.log()).filter((m) => m.type === "tab:open"); await app.clear(); return all; };
  await app.clear();
  await frame.click("#blank");
  assert.deepEqual((await opened()).map((m) => m.background), [undefined]);
  await frame.click("#next", { modifiers: ["ControlOrMeta"] });
  assert.deepEqual((await opened()).map((m) => m.background), [true]);
  await frame.click("#stopped", { button: "middle" });
  assert.deepEqual((await opened()).map((m) => m.background), [true]);
  await frame.click("#next", { modifiers: ["ControlOrMeta", "Shift"] });
  assert.deepEqual((await opened()).map((m) => m.background), [undefined]);
  await frame.evaluate(() => {
    const list = document.createElement("div");
    for (let i = 0; i < 20; i++) list.innerHTML += `<a class="many" href="/two.html?n${i}">n${i}</a> `;
    document.body.prepend(list);
  });
  for (let i = 0; i < 20; i++) await frame.click(`.many >> nth=${i}`, { modifiers: ["ControlOrMeta"] });
  assert.equal(new Set((await opened()).map((m) => m.url)).size, 20);
  // Scripts keep the strict limit, even with a real click each time.
  for (let i = 0; i < 8; i++) { await frame.evaluate((n) => { document.getElementById("open").onclick = () => window.open(`/two.html?s${n}`); }, i); await frame.click("#open"); }
  assert.ok((await opened()).length <= 5);
});

browserTest("the Back button around Navio does not move a hidden tab", async (t) => {
  const app = await open(t);
  await app.go("a", "/one.html");
  await app.go("a", "/two.html", false);
  await app.go("b", "/one.html?b");
  await app.clear();
  for (let i = 0; i < 2; i++) {
    await app.page.evaluate(() => history.back());
    await app.page.waitForTimeout(1500);
    assert.ok(app.frame("/two.html"), "the hidden tab is back on its page");
  }
  assert.deepEqual((await app.log()).filter((m) => m.type === "tab:url" || m.type === "tab:history"), []);
  await app.send("tab:select", { tabId: "a" });
  await app.send("tab:back", { tabId: "a" }); // its own history still works
  await app.wait("tab:url", { tabId: "a", url: `${shared.servers.site}/one.html` });
});

browserTest("retries at once when the user asks, even after a failed recovery", async (t) => {
  const app = await open(t);
  const { knobs } = shared.servers;
  t.after(() => { knobs.tokenAnswer = null; });
  await app.go("a", "/one.html");
  knobs.tokenAnswer = { status: 502, body: "restarting" };
  await shared.servers.restart();
  await app.clear();
  await app.send("tab:navigate", { tabId: "a", url: `${shared.servers.site}/two.html` });
  await app.wait("tab:error", {}, 50_000);
  await app.wait("tab:loading", { loading: false });
  knobs.tokenAnswer = null;
  await app.clear();
  await app.frame("/two.html").click("text=Réessayer");
  await app.wait("tab:title", { title: "Page two" }, 4000);

  // The same during the pauses of a recovery: they grow to 15 seconds.
  knobs.tokenAnswer = { status: 502, body: "restarting" };
  await shared.servers.restart();
  await app.send("tab:navigate", { tabId: "a", url: `${shared.servers.site}/one.html` });
  await app.page.waitForTimeout(4500);
  knobs.tokenAnswer = null;
  await app.clear();
  await app.send("tab:navigate", { tabId: "a", url: `${shared.servers.site}/one.html` });
  await app.wait("tab:title", { title: "Page one" }, 1500);
});

browserTest("explains a first page that was stopped, and loads it on request", async (t) => {
  const app = await open(t);
  const url = `${shared.servers.site}/slow?ms=1500`;
  await app.send("tab:select", { tabId: "a" });
  await app.send("tab:create", { tabId: "a", url });
  await app.wait("tab:loading", { loading: true });
  await app.page.waitForTimeout(300);
  await app.send("tab:stop", { tabId: "a" });
  await app.wait("tab:loading", { loading: false });
  await app.wait("tab:title", { title: "Chargement arrêté" });
  const shell = app.page.frames().find((f) => f.url().endsWith("/shell.html"));
  const tab = shell.childFrames()[0];
  assert.match(await tab.textContent("main"), /Vous avez arrêté le chargement/);
  await app.page.waitForTimeout(1800);
  assert.equal(await tab.locator("h1").textContent(), "Chargement arrêté"); // the late answer changes nothing
  await app.clear();
  await tab.click("text=Réessayer");
  await app.wait("tab:title", { title: "Slow page" });

  await app.send("tab:create", { tabId: "b", url });
  await app.wait("tab:loading", { tabId: "b", loading: true });
  await app.send("tab:stop", { tabId: "b" });
  await app.wait("tab:title", { tabId: "b", title: "Chargement arrêté" });
  await app.send("tab:reload", { tabId: "b" });
  await app.wait("tab:title", { tabId: "b", title: "Slow page" });
});

browserTest("saves files under their real name, and stops loading", async (t) => {
  const app = await open(t);
  const { site } = shared.servers;
  await app.go("a", "/one.html");
  const save = async (path, limit = 5000) => {
    const download = app.page.waitForEvent("download", { timeout: limit });
    await app.clear();
    await app.send("tab:navigate", { tabId: "a", url: site + path });
    const file = await download;
    await app.wait("tab:loading", { loading: false }, 12_000);
    assert.ok(!(await app.log()).some((m) => m.type === "tab:url"), "the page stays");
    return file.suggestedFilename();
  };
  assert.equal(await save("/data.bin"), "data.bin");
  assert.equal(await save("/files/r%C3%A9sum%C3%A9%20final.zip"), "résumé final.zip");
  assert.equal(await save("/unnamed"), "unnamed");
  assert.equal(await save("/table.csv"), "table.csv");
  assert.equal(await save("/file"), "file.txt");
  await save("/odd"); // said to be text, but the browser finds it binary
  // The first page of a tab, and a link.
  await app.page.waitForTimeout(100);
  const first = app.page.waitForEvent("download");
  await app.send("tab:create", { tabId: "b", url: `${site}/data.bin` });
  await first;
  await app.wait("tab:loading", { tabId: "b", loading: false });
});

browserTest("offers a PDF as a file, since the sandbox stops the viewer", async (t) => {
  const app = await open(t);
  await app.go("a", "/one.html");
  const frame = await app.go("a", "/docs/r%C3%A9sum%C3%A9.pdf", false) ?? app.frame("résumé.pdf");
  await app.wait("tab:title", { title: "résumé.pdf" });
  await app.wait("tab:url", { url: `${shared.servers.site}/docs/r%C3%A9sum%C3%A9.pdf` });
  assert.equal(await frame.textContent("h1"), "Document PDF");
  assert.equal(await frame.textContent("code"), "résumé.pdf");
  for (let i = 0; i < 2; i++) {
    const download = app.page.waitForEvent("download", { timeout: 5000 });
    await frame.click("a >> text=Télécharger");
    const file = await download;
    assert.equal(file.suggestedFilename(), "résumé.pdf");
    assert.equal(await readFile(await file.path(), "utf8"), "%PDF-1.4 test");
  }
  await app.send("tab:back", { tabId: "a" });
  await app.wait("tab:title", { title: "Page one" });
});

browserTest("sends the icon and the title again after an error page", async (t) => {
  const app = await open(t);
  await app.go("a", "/one.html");
  await app.wait("tab:icon");
  await app.go("a", "/drop?1", false);
  await app.wait("tab:title", { title: "Page inaccessible" });
  await app.go("a", "/drop?2", false);
  await app.wait("tab:title", { title: "Page inaccessible" }); // the same title, but another page
  await app.clear();
  await app.send("tab:back", { tabId: "a" });
  await app.wait("tab:url", { url: `${shared.servers.site}/drop?1` });
  await app.wait("tab:loading", { loading: false });
  await app.clear();
  await app.send("tab:back", { tabId: "a" });
  await app.wait("tab:title", { title: "Page one" });
  await app.wait("tab:icon");
});

browserTest("pauses every video and sound of one tab", async (t) => {
  const app = await open(t);
  const { pages } = shared.servers;
  pages.set("/sound", `<title>Sound</title><audio id=one src=/tone.wav loop></audio><x-player></x-player><iframe src=/sound-inside></iframe><button>play</button><script>
    document.querySelector("x-player").attachShadow({ mode: "open" }).append(Object.assign(document.createElement("video"), { src: "/tone.wav", loop: true }));
    window.all = () => [one, document.querySelector("x-player").shadowRoot.querySelector("video"), frames[0].document.querySelector("audio"), window.loose];
    document.querySelector("button").onclick = () => { window.loose = new Audio("/tone.wav"); for (const media of all()) { media.pauses = 0; media.onpause = () => media.pauses++; media.play(); } };</script>`);
  pages.set("/sound-inside", "<audio src=/tone.wav loop></audio>");
  const states = (frame) => frame.evaluate(() => all().map((media) => media.paused));
  const frames = [];
  for (const id of ["a", "b"]) {
    const frame = await app.go(id, "/sound");
    frames.push(app.page.frames().filter((f) => f.url().endsWith("/sound") || decodeURIComponent(f.url()).endsWith("/sound")).at(-1) ?? frame);
    await frames.at(-1).click("button");
    await app.page.waitForTimeout(500);
    assert.deepEqual(await states(frames.at(-1)), [false, false, false, false], `playing in ${id}`);
  }
  await app.clear();
  await app.send("tab:pause", { tabId: "a" });
  await app.page.waitForTimeout(500);
  assert.deepEqual(await states(frames[0]), [true, true, true, true]);
  assert.deepEqual(await frames[0].evaluate(() => all().map((media) => media.pauses)), [1, 1, 1, 1]);
  assert.deepEqual(await states(frames[1]), [false, false, false, false]); // the other tab goes on
  assert.deepEqual((await app.log()).filter((m) => m.type !== "tab:icon"), []);
  await frames[0].evaluate(() => all()[0].play());
  assert.equal((await states(frames[0]))[0], false); // the user can start it again
  assert.equal(frames[0].isDetached(), false);
});

browserTest("saves the files of <a download>, and only those of the same origin", async (t) => {
  const app = await open(t);
  const { pages, site } = shared.servers;
  const html = "<title>Saved</title><a href=/x>as it is</a>";
  pages.set("/page.html", html);
  pages.set("/files", `<title>Files</title>
    <a id=empty href="/data.bin#part" download>1</a><a id=named href=/data.bin download="résumé 2026.bin">2</a><a id=path href=/data.bin download="../../evil.bin">3</a>
    <a id=text href=/referer download=referer.txt>4</a><a id=given href=/file download=ignored.txt>5</a><a id=html href=/page.html download=copy.html>6</a>
    <a id=pdf href=/docs/r%C3%A9sum%C3%A9.pdf download>7</a><a id=moved href=/moved-file download=moved.bin>8</a><a id=stopped href=/data.bin download=stopped.bin>9</a>
    <a id=blank href=/data.bin download=blank.bin target=_blank>10</a><a id=broken href=/drop download=broken.bin>11</a><a id=cancelled href=/data.bin download>12</a><a id=missing href=/nowhere download=missing.bin>19</a>
    <a id=blob download=blob.txt>13</a><a id=data href="data:text/plain,hello" download=data.txt>14</a><button id=script>15</button><button id=library>18</button>
    <a id=away href=http://other.test/two.html download=away.html>16</a><a id=redirected href=/moved-away download=away.html>17</a>
    <script>document.cookie = "who=me"; blob.href = URL.createObjectURL(new Blob(["blobbed"]));
    stopped.onclick = (e) => e.stopPropagation(); cancelled.onclick = (e) => e.preventDefault();
    script.onclick = () => { const a = document.createElement("a"); a.href = "/data.bin"; a.download = "script.bin"; a.click(); };
    library.onclick = () => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["made"])); a.download = "made.txt"; a.dispatchEvent(new MouseEvent("click")); URL.revokeObjectURL(a.href); };
    onbeforeunload = () => { document.title = "leaving"; };</script>`);
  const frame = await app.go("a", "/files");
  await app.wait("tab:title", { title: "Files" });
  await app.page.waitForTimeout(1200); // the last messages of the page
  await app.clear();
  const save = async (id) => {
    const download = app.page.waitForEvent("download", { timeout: 8000 }).catch(() => assert.fail(`no download for ${id}`));
    await frame.click(`#${id}`);
    const file = await download;
    return { name: file.suggestedFilename(), failure: await file.failure(), text: await file.path().then((path) => readFile(path, "utf8"), () => null) };
  };
  const names = {};
  for (const id of ["empty", "named", "path", "given", "pdf", "moved", "stopped", "blank", "script", "blob", "data", "library"]) {
    const { name, failure } = await save(id);
    assert.equal(failure, null, id);
    names[id] = name;
  }
  assert.deepEqual(names, { empty: "data.bin", named: "résumé 2026.bin", path: "_.._evil.bin", given: "file.txt", pdf: "résumé.pdf", moved: "moved.bin",
    stopped: "stopped.bin", blank: "blank.bin", script: "script.bin", blob: "blob.txt", data: "data.txt", library: "made.txt" });
  assert.deepEqual([(await save("blob")).text, (await save("data")).text, (await save("library")).text], ["blobbed", "hello", "made"]);
  assert.equal((await save("text")).text, `${site}/files who=me`);
  assert.equal((await save("html")).text, `<!doctype html><meta charset="utf-8">${html}`); // not rewritten for the proxy

  let extra = 0;
  app.page.on("download", () => { extra++; });
  const toast = app.page.frames().find((f) => f.url().endsWith("/shell.html")).locator(".toast");
  for (const id of ["broken", "missing"]) {
    await frame.click(`#${id}`);
    await toast.filter({ hasText: `Le téléchargement de « ${id}.bin » a échoué.` }).waitFor({ timeout: 8000 });
  }
  await frame.click("#cancelled");
  await app.page.waitForTimeout(500);
  assert.equal(extra, 0);
  assert.deepEqual(await app.log(), []); // no loading, address, title or new tab in all this
  assert.equal(await frame.title(), "Files");

  await frame.click("#away"); // another origin: an ordinary link
  await app.wait("tab:url", { url: "http://other.test/two.html" });
  await app.wait("tab:loading", { loading: false });
  const again = await app.go("a", "/files", false);
  await app.clear();
  await again.click("#redirected");
  await app.wait("tab:url", { url: "http://other.test/two.html" });
  await app.wait("tab:loading", { loading: false });
  assert.equal(extra, 0);
});
