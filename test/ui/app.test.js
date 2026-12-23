// Essais de l’interface dans un vrai Chrome (profil neuf), avec une fausse coquille.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { startServers } from "./server.js";

let servers, browser;
try { browser = await chromium.launch({ channel: "chrome", headless: true }); } catch { /* Chrome absent */ }
const options = { skip: !browser && "Chrome n’est pas installé" };
before(async () => { if (browser) servers = await startServers({ appPort: 4300, contentPort: 4301 }); });
after(async () => { await browser?.close(); servers?.close(); });

/** Ouvre Navio. `behaviour` règle la fausse coquille, `route` prépare la page. */
async function open({ behaviour = {}, path = "/", prepare = async () => {}, context: given = null, ...contextOptions } = {}) {
  const context = given ?? await browser.newContext({ viewport: { width: 1100, height: 760 }, ...contextOptions });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await page.addInitScript((value) => { globalThis.presetBehaviour = value; }, behaviour);
  await prepare(page);
  await page.goto(servers.appOrigin + path);
  await page.waitForSelector("[role=tab]");
  const shell = () => page.frames().find((frame) => frame.url().startsWith(servers.contentOrigin));
  const ui = {
    page, context, errors, shell,
    async ready() {
      for (let i = 0; i < 100 && !shell(); i++) await page.waitForTimeout(50);
      await shell().waitForFunction(() => globalThis.say);
      await page.waitForTimeout(60);
    },
    async go(text) { await page.fill("#address", text); await page.press("#address", "Enter"); await page.waitForTimeout(120); },
    tabs: () => page.locator("[role=tab]").allInnerTexts(),
    active: () => page.locator("[role=tab][aria-selected=true]").innerText(),
    host: () => page.locator("#address-host").innerText(),
    log: (type) => shell().evaluate((wanted) => log.filter((m) => !wanted || m.type === wanted), type),
    say: async (type, data) => { await shell().evaluate(([t, d]) => say(t, { tabId: current(), ...d }), [type, data ?? {}]); await page.waitForTimeout(60); },
    menu: async (name) => { await page.click("#menu-button"); await page.getByRole("menuitem", { name }).click(); await page.waitForTimeout(80); },
    stored: (key) => page.evaluate((k) => localStorage.getItem(k), key),
    toast: () => page.locator("#toasts").innerText(),
  };
  return ui;
}
const run = (name, fn) => test(name, { ...options, timeout: 50_000 }, async () => {
  const contexts = [];
  try {
    await fn(async (value) => { const ui = await open(value); contexts.push(ui.context); return ui; });
  } finally { for (const context of contexts) await context.close(); }
});

run("navigation, adresse, retour, accueil, favori", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready();
  assert.equal(await page.locator("#start").isVisible(), true);
  await page.fill("#start-input", "exemple.fr");
  await page.press("#start-input", "Enter");
  await page.waitForTimeout(120);
  assert.match(await ui.active(), /Titre de exemple\.fr/);
  assert.equal(await ui.host(), "exemple.fr");
  assert.equal(await page.title(), "Titre de exemple.fr – Navio");
  await ui.go("deux mots");
  assert.equal(await ui.host(), "duckduckgo.com");
  await page.click("#back"); await page.waitForTimeout(120);
  assert.equal(await ui.host(), "exemple.fr");
  await page.click("#forward"); await page.waitForTimeout(120);
  assert.equal(await ui.host(), "duckduckgo.com");
  await page.click("#bookmark");
  assert.equal(await page.getAttribute("#bookmark", "aria-pressed"), "true");
  assert.match(await ui.stored("navio.bookmarks"), /duckduckgo/);
  await page.click("#home"); await page.waitForTimeout(80);
  assert.equal(await page.locator("#start").isVisible(), true);
  assert.equal((await ui.log("tab:close")).length, 0);
  assert.equal(await page.locator("#view").evaluate((node) => node.inert), true);
  await page.click("#back"); await page.waitForTimeout(120);
  assert.equal(await ui.host(), "duckduckgo.com");
  assert.equal((await ui.log("tab:create")).length, 1);
  await page.click("#back"); await page.waitForTimeout(120);
  assert.equal(await ui.host(), "exemple.fr", "l’historique de l’onglet a survécu à la page de démarrage");
  assert.deepEqual(ui.errors, []);
});

run("adresses refusées et suggestions", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready();
  await ui.go("javascript:alert(1)");
  assert.match(await page.locator("#address-form .omnibox-problem").innerText(), /javascript:/);
  assert.equal((await ui.log("tab:create")).length, 0);
  await ui.go("https://phare.example/nord");
  await page.click("#new-tab");
  await page.fill("#start-input", "phar");
  assert.equal(await page.locator("#start-form [role=option]").count(), 2);
  await page.press("#start-input", "ArrowDown"); await page.press("#start-input", "ArrowDown");
  assert.match(await page.locator("#start-form [aria-selected=true]").innerText(), /phare\.example/);
  await page.press("#start-input", "Enter"); await page.waitForTimeout(120);
  assert.equal(await ui.host(), "phare.example");
});

run("onglets : création, clavier, glisser, clic du milieu, débordement", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready();
  for (const name of ["un", "deux", "trois"]) { if (name !== "un") await page.click("#new-tab"); await ui.go(`${name}.example`); }
  const names = async () => (await ui.tabs()).map((text) => /(\w+)\.example/.exec(text)?.[1]);
  assert.deepEqual(await names(), ["un", "deux", "trois"]);
  await page.locator("[role=tab]").nth(2).focus();
  await page.keyboard.press("ArrowLeft");
  assert.match(await page.evaluate(() => document.activeElement.innerText), /deux/);
  await page.keyboard.press("Enter");
  assert.match(await ui.active(), /deux/);
  await page.keyboard.press("Alt+Shift+ArrowLeft");
  assert.deepEqual(await names(), ["deux", "un", "trois"]);
  assert.match(await page.evaluate(() => document.activeElement.innerText), /deux/);

  const from = await page.locator(".tab").nth(0).boundingBox();
  const to = await page.locator(".tab").nth(2).boundingBox();
  await page.mouse.move(from.x + 40, 25); await page.mouse.down();
  await page.mouse.move(from.x + 80, 25, { steps: 3 }); await page.mouse.move(to.x + 60, 25, { steps: 12 });
  await page.mouse.up(); await page.waitForTimeout(60);
  assert.deepEqual(await names(), ["un", "trois", "deux"]);

  await page.locator(".tab").nth(1).click({ button: "middle" });
  assert.deepEqual(await names(), ["un", "deux"]);
  await page.locator("[role=tab][aria-selected=true]").focus();
  await page.keyboard.press("Delete");
  assert.deepEqual(await names(), ["un"]);
  await page.keyboard.press("Alt+w");
  assert.match(await ui.active(), /Nouvel onglet/);
  for (let i = 0; i < 12; i++) await page.keyboard.press("Alt+t");
  assert.equal(await page.locator("#tabs-previous").isVisible(), true);
  const box = await page.locator(".tab.active").boundingBox();
  const strip = await page.locator("#tabs").boundingBox();
  assert.ok(box.x >= strip.x - 1 && box.x + box.width <= strip.x + strip.width + 1, "l’onglet actif est visible");
});

run("rechargement : onglets rendus, un seul chargé", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready();
  await ui.go("un.example"); await page.click("#new-tab"); await ui.go("deux.example");
  await page.locator("[role=tab]").nth(0).click();
  await page.reload(); await ui.ready(); await page.waitForTimeout(150);
  assert.equal((await ui.tabs()).length, 2);
  assert.match(await ui.active(), /un\.example/);
  assert.equal((await ui.log("tab:create")).length, 1);
  await page.locator("[role=tab]").nth(1).click(); await page.waitForTimeout(100);
  assert.equal((await ui.log("tab:create")).length, 2);
});

run("messages hostiles", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready();
  await ui.go("https://vrai.example/connexion");
  await page.evaluate(async () => {
    const { bus } = await import("/js/bus.js");
    globalThis.forms = [];
    bus.on("form:submitted", (detail) => forms.push(detail));
  });
  await ui.say("form:submitted", { username: "u", password: "essai", previousPassword: "ancien", fields: { ville: "Brest" }, host: "faux.example", url: "https://faux.example" });
  assert.deepEqual(await page.evaluate(() => forms), [{ host: "vrai.example", username: "u", password: "essai", previousPassword: "ancien", fields: { ville: "Brest" } }]);
  await ui.say("form:submitted", { tabId: "inconnu", username: "u", password: "essai" });
  await ui.say("form:submitted", { username: 3, password: "essai" });
  await ui.say("tab:url", { url: "javascript:alert(1)" });
  await ui.say("tab:url", { url: "https://faux.example", tabId: "inconnu" });
  await ui.say("tab:title", { title: "<img src=x onerror=globalThis.hacked=1>\u202e" });
  await ui.say("tab:icon", { url: "https://vrai.example/favicon.ico" });
  assert.equal(await page.evaluate(() => forms.length), 1);
  assert.equal(await ui.host(), "vrai.example");
  assert.match(await ui.active(), /<img src=x onerror=globalThis\.hacked=1>$/);
  assert.equal(await page.locator(".tab.active .tab-mark img").count(), 0);
  assert.equal(await page.evaluate(() => globalThis.hacked), undefined);
  await ui.say("tab:icon", { url: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" });
  assert.equal(await page.locator(".tab.active .tab-mark img").count(), 1);
  // Une adresse demandée mais pas atteinte ne change pas le site des mots de passe.
  await ui.go("lent.example");
  await ui.say("form:submitted", { username: "u", password: "essai2" });
  assert.equal(await page.evaluate(() => forms.at(-1).host), "vrai.example");
  await page.click("#reload");
  assert.equal(await ui.host(), "vrai.example");
  // Rafale d’onglets.
  await ui.shell().evaluate(() => { for (let i = 0; i < 30; i++) say("tab:open", { url: `https://pub-${i}.example/`, openerTabId: current() }); });
  await page.waitForTimeout(200);
  assert.ok((await ui.tabs()).length <= 11);
  assert.match(await ui.toast(), /beaucoup d’onglets/);
  assert.deepEqual(ui.errors, []);
});

run("message venu d’une autre source ignoré", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready(); await ui.go("vrai.example");
  await page.evaluate(() => window.postMessage({ navio: 1, type: "shortcut", name: "closetab" }, location.origin));
  await ui.shell().evaluate(async () => {
    const inner = document.createElement("iframe"); inner.src = "/shell.html?interne";
    document.body.append(inner); await new Promise((r) => { inner.onload = r; });
    inner.contentWindow.eval(`top.postMessage({navio:1,type:"shortcut",name:"closetab"}, ${JSON.stringify("http://localhost:4300")})`);
  });
  await page.waitForTimeout(100);
  assert.equal(await ui.host(), "vrai.example");
});

run("pannes : chaque code a son message et un nouvel essai", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready(); await ui.go("site.example");
  const expected = { unsupported: /Chrome, Edge ou Firefox/, sw: /cookies/, relay: /pour l’instant\s+détail relay/, unknown: /problème[^]*détail unknown/, inconnu: /problème/ };
  for (const [code, text] of Object.entries(expected)) {
    await ui.say("fatal", { code, message: `détail ${code}` });
    assert.match(await page.locator("#status").innerText(), text, code);
    await page.locator("#status").getByRole("button", { name: "Réessayer" }).click();
    await page.waitForTimeout(350);
    assert.equal(await page.locator("#status").isHidden(), true, `${code} : reprise`);
    assert.equal(await ui.host(), "site.example");
  }
  await ui.go("panne.example");
  assert.match(await page.locator("#status").innerText(), /panne\.example ne s’affiche pas/);
  await ui.go("site.example");
  assert.equal(await page.locator("#status").isHidden(), true);
});

run("réveil lent : message d’attente, puis reprise automatique", async (start) => {
  const ui = await start({ behaviour: { silent: true } }); const { page } = ui;
  await ui.go("site.example");
  assert.match(await page.locator("#status").innerText(), /Navio démarre/);
  await page.waitForTimeout(4300);
  assert.match(await page.locator("#status").innerText(), /attend le serveur/);
  await ui.shell().evaluate(() => say("ready")); await page.waitForTimeout(150);
  assert.equal(await page.locator("#status").isHidden(), true);
  assert.match(await ui.active(), /Titre de site\.example/);
});

run("tout effacer", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready(); await ui.go("secret.example"); await page.click("#bookmark");
  await page.evaluate(() => { localStorage.setItem("navio.autre", "1"); localStorage.setItem("tiers", "1"); });
  await ui.menu("Tout effacer");
  const erase = page.locator("dialog").getByRole("button", { name: "Tout effacer" });
  await erase.click();
  assert.match(await page.locator("dialog .field-problem").innerText(), /EFFACER/);
  assert.match(await ui.host(), /secret/);
  assert.equal((await ui.log("data:clear")).length, 0);
  await page.fill("#confirm-word", "effacer"); await erase.click();
  await page.waitForFunction(() => document.querySelector("#toasts").innerText.includes("Tout est effacé"));
  assert.equal((await ui.log("data:clear")).length, 1);
  assert.equal(await page.locator("#start").isVisible(), true);
  await page.waitForTimeout(600);
  const keys = await page.evaluate(() => Object.keys(localStorage));
  assert.ok(keys.includes("tiers") && !keys.includes("navio.autre"));
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /secret/);
  // La vraie coquille redémarre après l’effacement : Navio attend « ready ».
  await ui.go("neuf.example");
  assert.match(await page.locator("#status").innerText(), /Navio démarre/);
  await ui.shell().evaluate(() => say("ready")); await page.waitForTimeout(150);
  assert.match(await ui.active(), /neuf\.example/);
});

run("tout effacer : la coquille ne répond pas", async (start) => {
  const ui = await start({ behaviour: { clear: false } }); const { page } = ui;
  await ui.ready(); await ui.go("secret.example");
  await page.evaluate(async () => (await import("/js/bus.js")).bus.emit("data:clear-all", {}));
  await page.waitForFunction(() => document.querySelector("#toasts").innerText.includes("Réessayer"), null, { timeout: 30_000 });
  assert.match(await ui.toast(), /cookies/);
  assert.equal(await page.locator("dialog").count(), 0);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /secret/);
});

run("session temporaire", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready(); await ui.go("habituel.example"); await page.waitForTimeout(500);
  await ui.menu("Session temporaire");
  await page.locator("dialog").getByRole("button", { name: "Ouvrir" }).click();
  await page.waitForURL("**/?temporaire"); await ui.ready();
  assert.equal(await page.locator("#start-temporary").isVisible(), true);
  await page.evaluate(async () => { globalThis.forms = 0; (await import("/js/bus.js")).bus.on("form:submitted", () => { forms++; }); });
  await ui.go("discret.example"); await page.click("#bookmark");
  await ui.say("form:submitted", { username: "u", password: "essai" });
  assert.equal(await page.evaluate(() => forms), 0);
  await page.waitForTimeout(500);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /discret/);
  await page.reload(); await ui.ready();
  assert.match(await ui.active(), /Nouvel onglet/);
  await ui.menu("Quitter la session temporaire");
  await page.locator("dialog").getByRole("button", { name: "Quitter" }).click();
  await page.waitForURL(servers.appOrigin + "/"); await ui.ready();
  assert.match(await ui.active(), /habituel/);
});

run("stockage bloqué ou plein", async (start) => {
  const blocked = await start({ prepare: (page) => page.addInitScript(() => Object.defineProperty(window, "localStorage", { get() { throw new DOMException("non", "SecurityError"); } })) });
  await blocked.ready(); await blocked.go("site.example"); await blocked.page.click("#bookmark");
  assert.match(await blocked.active(), /site\.example/);
  assert.match(await blocked.toast(), /bloque le stockage/);
  const full = await start({ prepare: (page) => page.addInitScript(() => { Storage.prototype.setItem = () => { throw new DOMException("plein", "QuotaExceededError"); }; }) });
  await full.ready(); await full.go("site.example"); await full.page.click("#bookmark");
  assert.match(await full.toast(), /est plein/);
  assert.equal(await full.page.getAttribute("#bookmark", "aria-pressed"), "true");
});

run("coffre absent : le navigateur marche et le dit", async (start) => {
  const ui = await start({ prepare: (page) => page.route("**/js/vault/store.js", (route) => route.abort()) });
  await ui.ready(); await ui.go("site.example");
  assert.match(await ui.active(), /site\.example/);
  assert.match(await ui.toast(), /coffre de mots de passe est indisponible/);
  await ui.menu("Mots de passe");
  assert.match(await ui.toast(), /n’a pas pu être chargé/);
});

run("vrai coffre : proposition d’enregistrement et panneaux", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready(); await ui.go("https://vrai.example/connexion"); await page.waitForTimeout(300);
  await ui.say("form:submitted", { username: "marin", password: "essai-seulement", fields: {} });
  await page.waitForSelector("#prompt:not([hidden])");
  assert.match(await page.locator("#prompt").innerText(), /vrai\.example/);
  await ui.menu("Mots de passe");
  assert.equal(await page.locator("#panel").isVisible(), true);
  await ui.menu("Historique");
  assert.equal(await page.locator("#panel").isVisible(), false);
  assert.equal(await page.locator("#side").isVisible(), true);
  await ui.menu("Réglages");
  assert.equal(await page.locator("#side").isVisible(), false);
  assert.equal(await page.locator("#panel").isVisible(), true);
  assert.deepEqual(ui.errors, []);
});

run("panneaux : recherche et suppression", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready(); for (const name of ["alpha", "bravo", "charlie"]) await ui.go(`${name}.example`);
  await page.click("#home"); await page.keyboard.press("Alt+h");
  assert.equal(await page.locator("#side .row").count(), 3);
  await page.fill(".side-search", "BRAVO");
  assert.equal(await page.locator("#side .row").count(), 1);
  await page.locator("#side .row > .icon-button").click();
  await page.fill(".side-search", "");
  assert.equal(await page.locator("#side .row").count(), 2);
  await page.getByRole("button", { name: "Tout supprimer" }).click();
  await page.locator("dialog").getByRole("button", { name: "Supprimer" }).click();
  await page.waitForTimeout(80);
  assert.equal(await page.locator("#side .row").count(), 0);
  assert.equal(await ui.stored("navio.history"), "[]");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#side").isVisible(), false);
});

run("raccourcis de la page de démarrage et moteur", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready();
  await page.getByRole("button", { name: "Ajouter", exact: true }).click();
  await page.fill("#shortcut-url", "deux mots"); await page.press("#shortcut-url", "Enter");
  assert.match(await page.locator(".field-problem").innerText(), /exemple\.fr/);
  await page.fill("#shortcut-url", "phare.example"); await page.fill("#shortcut-name", "Phare"); await page.press("#shortcut-name", "Enter");
  assert.match(await page.locator("#start-tiles").innerText(), /Phare/);
  await page.selectOption("#start-engine", "qwant");
  await page.reload(); await ui.ready();
  assert.match(await page.locator("#start-tiles").innerText(), /Phare/);
  await ui.go("un phare"); assert.equal(await ui.host(), "www.qwant.com");
});

run("deux fenêtres : l’effacement se voit dans l’autre", async (start) => {
  const one = await start(); await one.ready(); await one.go("partage.example"); await one.page.waitForTimeout(500);
  const two = await open({ context: one.context }); await two.ready();
  assert.match(await two.active(), /partage/);
  await two.page.evaluate(async () => (await import("/js/bus.js")).bus.emit("data:clear-all", {}));
  await two.page.waitForFunction(() => document.querySelector("#toasts").innerText.includes("effacé"));
  await one.page.waitForTimeout(600);
  assert.match(await one.active(), /Nouvel onglet/);
  assert.doesNotMatch(await one.stored("navio.tabs") ?? "", /partage/);
});

run("lien #open", async (start) => {
  const ui = await start({ path: `/#open=${encodeURIComponent("https://ouvert.example/a?b=1")}` });
  await ui.ready();
  assert.equal(await ui.host(), "ouvert.example");
  assert.equal(new URL(ui.page.url()).hash, "");
  const bad = await start({ path: "/#open=javascript%3Aalert(1)" }); await bad.ready();
  assert.match(await bad.active(), /Nouvel onglet/);
});

run("360 px : rien ne dépasse, le site occupe toute la largeur", async (start) => {
  const ui = await start({ viewport: { width: 360, height: 640 } }); const { page } = ui;
  await ui.ready();
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector("#start-inner").getBoundingClientRect().right <= innerWidth);
  assert.ok(await fits());
  await ui.go("https://un-long-sous-domaine.connexion.banque.pirate-tres-long.example/x");
  assert.ok(await fits());
  assert.deepEqual(await ui.shell().evaluate(() => [innerWidth, innerHeight > 500]), [360, true]);
  await ui.menu("Page de démarrage");
  assert.equal(await page.locator("#start").isVisible(), true);
});

run("nouvel onglet : la page de démarrage est vide", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready();
  await page.fill("#start-input", "http://site.test/recherche"); await page.press("#start-input", "Enter"); await page.waitForTimeout(120);
  await page.click("#new-tab");
  assert.equal(await page.inputValue("#start-input"), "");
  await page.keyboard.type("autre.example"); await page.keyboard.press("Enter"); await page.waitForTimeout(120);
  assert.equal(await ui.host(), "autre.example");
  await page.click("#new-tab"); await page.keyboard.type("brouillon"); await page.click("#new-tab");
  assert.equal(await page.inputValue("#start-input"), "");
});

run("barre d’adresse : texte et sélection intacts si la page change d’adresse", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready(); await ui.go("https://site.example/un");
  await page.click("#address"); await page.waitForTimeout(60);
  await ui.say("tab:url", { url: "https://site.example/deux" });
  const state = () => page.$eval("#address", (n) => [n.value, n.selectionStart, n.selectionEnd]);
  const before = "https://site.example/un";
  assert.deepEqual(await state(), [before, 0, before.length]);
  await page.keyboard.press("Escape");
  assert.equal((await state())[0], "https://site.example/deux");
  await page.keyboard.type("tape"); await ui.say("tab:url", { url: "https://site.example/trois" });
  assert.equal((await state())[0], "tape");
  await page.$eval("#address", (n) => n.blur());
  assert.equal((await state())[0], "https://site.example/trois");
});

run("tab:open : arrière-plan, premier plan, blocage annoncé", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready(); await ui.go("site.example");
  const openPage = (url, extra) => ui.say("tab:open", { url, openerTabId: undefined, ...extra });
  const opener = await ui.shell().evaluate(() => current());
  await openPage("https://fond.example/", { openerTabId: opener, background: true });
  assert.equal((await ui.tabs()).length, 2);
  assert.match(await ui.active(), /site\.example/);
  await openPage("https://faux-type.example/", { openerTabId: opener, background: "oui" });
  assert.equal((await ui.tabs()).length, 2);
  await openPage("https://devant.example/", { openerTabId: opener, background: false });
  assert.match(await ui.active(), /devant\.example/);
  await ui.shell().evaluate((id) => { for (let i = 0; i < 12; i++) say("tab:open", { url: `https://p${i}.example/`, openerTabId: id, background: true }); }, opener);
  await page.waitForTimeout(150);
  assert.match(await ui.toast(), /a bloqué p11\.example/);
});

run("mode sécurisé : actif par défaut, réglable et gardé", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready();
  assert.equal((await ui.log("settings")).length, 0); // la coquille démarre en mode sécurisé
  await page.evaluate(async () => { (await import("/js/bus.js")).bus.emit("panel:open", { name: "settings" }); });
  const box = page.getByLabel("Filtrer les contenus pour adultes");
  assert.equal(await box.isChecked(), true);
  await box.uncheck(); await page.waitForTimeout(80);
  assert.deepEqual((await ui.log("settings")).map((m) => m.safe), [false]);
  assert.match(await ui.toast(), /désactivé/);
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("navio.settings"))).safe, false);
  await page.reload(); await ui.ready(); await page.waitForTimeout(80);
  assert.deepEqual((await ui.log("settings")).map((m) => m.safe), [false]);
});

run("code d’accès : demandé une fois, gardé, redemandé s’il est faux", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready();
  const refuse = async (message) => { await ui.say("fatal", { code: "access", message }); await page.waitForTimeout(80); };
  await refuse("Ce Navio est réservé.");
  await page.getByLabel("Code d’accès").fill("phare-à-la-mer");
  await page.getByRole("button", { name: "Valider" }).click();
  await page.waitForTimeout(400); await ui.ready(); // le cadre a été rechargé
  await refuse("Ce Navio est réservé.");
  assert.deepEqual((await ui.log("access")).map((m) => m.code), ["phare-à-la-mer"]);
  await refuse("Ce code d’accès n’est pas le bon.");
  assert.match(await page.locator("#start-status").innerText(), /pas le bon/);
  assert.equal((await ui.log("access")).length, 1);
});

run("tab:history : boutons, et carte d’erreur conservée", async (start) => {
  const ui = await start({ behaviour: { history: true } }); const { page } = ui;
  await ui.ready();
  const buttons = async () => [await page.isEnabled("#back"), await page.isEnabled("#forward")];
  await ui.go("panne.example");
  assert.deepEqual(await buttons(), [false, false]);
  await page.locator("#home").focus(); await page.keyboard.press("Alt+ArrowLeft"); await page.waitForTimeout(80);
  assert.match(await page.locator("#status").innerText(), /panne\.example ne s’affiche pas/);
  assert.equal((await ui.log("tab:back")).length, 0);
  await ui.go("deux.example"); assert.deepEqual(await buttons(), [true, false]);
  await ui.go("trois.example");
  await page.click("#back"); await page.waitForTimeout(100); assert.deepEqual(await buttons(), [true, true]);
  assert.equal((await ui.log("tab:pause")).length, 0);
  await page.click("#home"); assert.deepEqual(await buttons(), [true, false]);
  await page.waitForTimeout(60); assert.equal((await ui.log("tab:pause")).length, 1);
  await page.click("#back"); assert.equal(await ui.host(), "deux.example"); assert.deepEqual(await buttons(), [true, true]);
});

run("erreur sur la première page, coquille sans tab:history", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready(); await ui.go("panne.example");
  await page.click("#back"); await page.waitForTimeout(100);
  assert.equal(await page.locator("#status").isVisible(), true);
});

run("accueil : retour après un redémarrage de la coquille ou un chargement arrêté", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready(); await ui.go("site.example"); await page.click("#home");
  await ui.shell().evaluate(() => say("ready")); await page.waitForTimeout(80);
  assert.equal(await page.locator("#start").isVisible(), true);
  await page.click("#back"); await page.waitForTimeout(120);
  assert.equal(await ui.host(), "site.example"); assert.equal((await ui.log("tab:create")).length, 2);
  await page.click("#new-tab"); await ui.go("lent.example"); await page.click("#home"); await page.click("#back"); await page.waitForTimeout(60);
  assert.equal(await ui.host(), "lent.example"); assert.equal((await ui.log("tab:navigate")).length, 1);
});

run("session temporaire : favori et moteur annoncés comme non gardés", async (start) => {
  const ui = await start({ path: "/?temporaire" }); const { page } = ui;
  await ui.ready();
  await page.selectOption("#start-engine", "bing");
  assert.match(await ui.toast(), /ce réglage ne sera pas gardé/);
  await ui.go("site.example"); await page.click("#bookmark");
  assert.match(await ui.toast(), /favoris ne sera pas gardé/);
  assert.equal(await page.evaluate(() => localStorage.length), 0);
});

run("rétablir les raccourcis demande une confirmation", async (start) => {
  const ui = await start(); const { page } = ui;
  await ui.ready();
  await page.evaluate(() => localStorage.setItem("navio.shortcuts", JSON.stringify([{ u: "https://moi.example/", t: "Moi" }])));
  await page.reload(); await ui.ready();
  await page.click("#start-edit"); await page.click("#start-restore");
  await page.locator("dialog").getByRole("button", { name: "Annuler" }).click();
  assert.match(await page.locator("#start-tiles").innerText(), /Moi/);
  await page.click("#start-restore"); await page.locator("dialog").getByRole("button", { name: "Rétablir" }).click(); await page.waitForTimeout(60);
  assert.match(await page.locator("#start-tiles").innerText(), /YouTube/);
});

run("adresse collée sur deux lignes, et espaces insécables", async (start) => {
  const ui = await start({ permissions: ["clipboard-read", "clipboard-write"] }); const { page } = ui;
  await ui.ready();
  const paste = async (text) => { await page.evaluate((t) => navigator.clipboard.writeText(t), text); await page.click("#address"); await page.keyboard.press("ControlOrMeta+a"); await page.keyboard.press("ControlOrMeta+v"); return page.inputValue("#address"); };
  assert.equal(await paste("https://site.example/che\nmin?a=1"), "https://site.example/chemin?a=1");
  assert.equal(await paste("deux\nmots"), "deux mots");
  await page.fill("#address", "javascript:alert(1)");
  assert.match(await page.locator("#address-form .omnibox-problem").innerText(), /«\u00a0javascript:\u00a0»/);
});

run("deux fenêtres qui chargent en même temps gardent les deux visites", async (start) => {
  const one = await start(); await one.ready();
  const two = await open({ context: one.context }); await two.ready();
  await Promise.all([one.go("premier.example"), two.go("second.example")]);
  await one.page.waitForTimeout(900);
  const saved = await one.stored("navio.history");
  assert.match(saved, /premier/); assert.match(saved, /second/);
});
