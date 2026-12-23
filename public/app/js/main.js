// Démarrage et état du navigateur : onglets, barre d’outils, coquille, coffre.
import { ENGINES, cleanText, describeUrl, normalizeUrl, shortHost, hostOf } from "./address.js";
import { bus } from "./bus.js";
import { $, debounce, h, icon, limiter } from "./dom.js";
import { Library } from "./library.js";
import { createOmnibox } from "./omnibox.js";
import { createPanels } from "./panels.js";
import { createShell } from "./shell-client.js";
import { createStartPage } from "./startpage.js";
import { PREFIX, Storage } from "./storage.js";
import { createTabStrip } from "./tabstrip.js";
import { announce, confirmDialog, createMenu, openDialog, toast, typedConfirm } from "./widgets.js";

const MAX_TABS = 40;
const SLOW_AFTER = 4000;
const RETRY_AFTER = 45_000;
const GIVE_UP_AFTER = 150_000;
const CLEAR_TIMEOUT = 20_000;
const VAULT_TIMEOUT = 12_000;

const mac = /mac|iphone|ipad/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? "");
const altKey = mac ? "⌥ " : "Alt+";

for (const node of document.querySelectorAll("[title*='Alt+']")) node.title = node.title.replace("Alt+", altKey);
for (const node of document.querySelectorAll("[data-icon]")) node.prepend(icon(node.dataset.icon));

// La session temporaire est choisie par l’adresse, pour ne rien écrire du tout, même pas ce choix.
const temporary = new URLSearchParams(location.search).has("temporaire");
const storage = new Storage({
  temporary,
  onProblem: (kind) => toast(kind === "full"
    ? "Le stockage de ce navigateur est plein\u00a0: les derniers changements ne seront pas gardés. Supprimez une partie de l’historique ou des favoris."
    : "Ce navigateur bloque le stockage\u00a0: historique, favoris et onglets seront oubliés à la fermeture."),
});
const library = new Library(storage);

/* ---------- Onglets ---------- */

let tabs = [];
let activeId = "";
let clearing = false;
const activeTab = () => tabs.find((tab) => tab.id === activeId);
const bySid = (sid) => tabs.find((tab) => tab.sid === sid);
/** Page de l’onglet, même quand la page de démarrage la recouvre (`home`). */
const pageOf = (tab) => tab.pending || tab.url;
const isStart = (tab) => tab.home || !pageOf(tab);
const addressOf = (tab) => (tab.home ? "" : pageOf(tab));
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join(""));

/**
 * url : dernière adresse annoncée par la coquille, la seule utilisée pour les mots de passe.
 * pending : adresse demandée, pas encore atteinte. sid : identifiant côté coquille, vide tant que l’onglet n’y existe pas.
 * canBack, canForward : annoncés par la coquille (tab:history), null tant qu’elle n’a rien dit.
 */
const makeTab = (url = "", title = "") => ({
  id: newId(), sid: "", url: "", pending: url, title, icon: "", loading: false, error: null, home: false, canBack: null, canForward: null,
});

function openTab({ url = "", title = "", select = true, after = null } = {}) {
  if (tabs.length >= MAX_TABS) {
    toast(`Navio garde au plus ${MAX_TABS} onglets ouverts. Fermez-en un pour continuer.`);
    return null;
  }
  const tab = makeTab(url, title);
  const index = after ? tabs.indexOf(after) + 1 : 0;
  tabs.splice(index || tabs.length, 0, tab);
  if (select) selectTab(tab.id);
  else if (url) load(tab);
  render();
  return tab;
}

function newTab() {
  if (openTab()) focusAddress();
}

function selectTab(id) {
  if (id !== activeId) {
    activeId = id;
    address.reset();
    start.clear();
  }
  const tab = activeTab();
  if (!tab.sid && tab.pending && !tab.home) load(tab);
  if (tab.sid) shell?.send("tab:select", { tabId: tab.sid });
  render();
}

function closeTab(id) {
  const index = tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  const [tab] = tabs.splice(index, 1);
  leaveShell(tab);
  if (!tabs.length) tabs.push(makeTab());
  if (activeId === id) selectTab(tabs[Math.min(index, tabs.length - 1)].id);
  else render();
}

function moveTab(id, index) {
  const from = tabs.findIndex((tab) => tab.id === id);
  if (from < 0) return;
  tabs.splice(index, 0, ...tabs.splice(from, 1));
  render();
}

function leaveShell(tab) {
  if (tab.sid) shell?.send("tab:close", { tabId: tab.sid });
  tab.sid = "";
  tab.loading = false;
}

/** Envoie `pending` à la coquille, ou attend qu’elle soit prête (voir onReady). */
function load(tab) {
  tab.error = null;
  if (link.state !== "ready") return;
  tab.loading = true;
  if (tab.sid) shell.send("tab:navigate", { tabId: tab.sid, url: tab.pending });
  else {
    Object.assign(tab, { sid: newId(), canBack: null, canForward: null });
    shell.send("tab:create", { tabId: tab.sid, url: tab.pending });
  }
  if (tab.id === activeId) shell.send("tab:select", { tabId: tab.sid });
}

function navigate(url, { newTab: inNewTab = false } = {}) {
  const target = normalizeUrl(url);
  if (!target) return;
  panels.close();
  const tab = activeTab();
  if (inNewTab) {
    openTab({ url: target, select: false, after: tab });
    toast("Ouvert dans un nouvel onglet.");
    return;
  }
  if (hostOf(target) !== hostOf(tab.url)) { tab.title = ""; tab.icon = ""; }
  Object.assign(tab, { pending: target, home: false });
  load(tab);
  address.reset();
  start.clear();
  render();
  if (link.state === "ready") shell.frame.focus();
}

/** La page de démarrage recouvre la page sans la fermer : son historique reste, et « Page précédente » y revient. */
function goHome() {
  const tab = activeTab();
  if (isStart(tab)) { start.focus(); return; }
  if (tab.loading) stop(tab);
  if (tab.sid) shell?.send("tab:pause", { tabId: tab.sid }); // sinon le son d’une vidéo continue
  tab.home = true;
  address.reset();
  render();
  start.clear();
  start.focus();
}

const canGoBack = (tab) => (isStart(tab) ? Boolean(pageOf(tab)) : Boolean(tab.sid) && tab.canBack !== false);
const canGoForward = (tab) => !isStart(tab) && Boolean(tab.sid) && tab.canForward !== false;

function goBack() {
  const tab = activeTab();
  if (!canGoBack(tab)) return;
  if (tab.home) {
    tab.home = false;
    if (!tab.sid || !tab.url) load(tab); // jamais chargée, ou arrêtée avant d’être atteinte
    address.reset();
    render();
    if (link.state === "ready") shell.frame.focus();
    return;
  }
  // Un message d’erreur reste affiché jusqu’à ce que la coquille annonce une autre page.
  shell?.send("tab:back", { tabId: tab.sid });
}

function goForward() {
  const tab = activeTab();
  if (canGoForward(tab)) shell?.send("tab:forward", { tabId: tab.sid });
}

function stop(tab) {
  shell?.send("tab:stop", { tabId: tab.sid });
  tab.loading = false;
  if (tab.url) tab.pending = "";
}

function reloadOrStop() {
  const tab = activeTab();
  if (isStart(tab)) return;
  if (tab.loading) stop(tab);
  else reload(tab);
  render();
}

function reload(tab) {
  if (isStart(tab)) return;
  if (link.state !== "ready") { if (link.state === "fatal") connect(); return; }
  if (tab.error || !tab.sid || !tab.url) {
    tab.pending = tab.error?.url || addressOf(tab);
    load(tab);
  } else {
    tab.loading = true;
    shell.send("tab:reload", { tabId: tab.sid });
  }
  render();
}

function stepTab(step) {
  const index = tabs.findIndex((tab) => tab.id === activeId);
  selectTab(tabs[(index + step + tabs.length) % tabs.length].id);
}

const saveTabs = debounce(() => {
  if (clearing || temporary) return;
  const list = tabs.map((tab) => ({ u: addressOf(tab), t: tab.title })).filter((item) => item.u.length <= 8192);
  if (!storage.write("tabs", { list, active: tabs.findIndex((tab) => tab.id === activeId) })) storage.report();
}, 400);

function restoreTabs() {
  const saved = temporary ? null : storage.read("tabs");
  const list = Array.isArray(saved?.list) ? saved.list.slice(0, MAX_TABS) : [];
  tabs = list.map((item) => makeTab(normalizeUrl(item?.u) ?? "", cleanText(item?.t)));
  if (!tabs.length) tabs = [makeTab()];
  activeId = (tabs[saved?.active] ?? tabs[0]).id;
}

/** Adresse « #open=… » : la coquille renvoie ici une page de site ouverte hors de Navio. */
function takeOpenRequest() {
  if (!location.hash.startsWith("#open=")) return;
  let url = null;
  try { url = normalizeUrl(decodeURIComponent(location.hash.slice(6))); } catch { /* adresse mal formée */ }
  history.replaceState(null, "", location.pathname + location.search);
  if (!url) return;
  if (tabs.length === 1 && isStart(tabs[0])) navigate(url);
  else openTab({ url });
}

/* ---------- Barre d’adresse ---------- */

const address = (() => {
  const input = $("address");
  const view = $("address-view");
  let editing = false;
  createOmnibox({
    form: $("address-form"), input, library,
    go: (url, options) => navigate(url, options),
    onEscape() { api.reset(); input.select(); },
  });
  input.addEventListener("input", () => { editing = true; });
  input.addEventListener("focus", () => { api.reset(); requestAnimationFrame(() => { if (document.activeElement === input && !editing) input.select(); }); });
  input.addEventListener("blur", () => { editing = false; api.show(); });

  const api = {
    /** Oublie ce qui est en train d’être tapé. */
    reset() { editing = false; api.show(true); },
    /** Tant que le champ a le focus, son texte et sa sélection ne changent que sur demande (`force`). */
    show(force = false) {
      const url = addressOf(activeTab());
      const focused = document.activeElement === input;
      if ((force || !focused) && input.value !== url) input.value = url;
      const parts = url && describeUrl(url);
      view.hidden = !parts || focused;
      input.classList.toggle("covered", !view.hidden);
      if (view.hidden) return;
      $("address-host").firstChild.textContent = parts.host + (parts.port ? `:${parts.port}` : "");
      $("address-rest").textContent = parts.rest.slice(0, 300);
    },
  };
  return api;
})();

function focusAddress() {
  const tab = activeTab();
  if (isStart(tab)) start.focus();
  else { $("address").focus(); $("address").select(); }
}

async function siteDialog() {
  const tab = activeTab();
  const parts = describeUrl(addressOf(tab));
  if (!parts) return;
  await openDialog("Informations sur ce site", (close) => [
    h("p", { class: "site-host" }, parts.host),
    parts.host !== parts.technicalHost && h("p", {}, `Nom technique\u00a0: ${parts.technicalHost}`),
    h("p", {}, parts.scheme === "https"
      ? "Ce site utilise une adresse sécurisée (https)."
      : "Ce site n’est pas sécurisé (http)\u00a0: n’y saisissez ni mot de passe, ni information personnelle."),
    h("p", {}, "Le site s’affiche à l’intérieur de Navio. L’adresse en haut de votre navigateur principal reste celle de Navio\u00a0: fiez-vous au nom affiché ici."),
    h("p", {}, "Évitez de vous servir de Navio pour votre banque ou votre messagerie principale."),
    h("div", { class: "dialog-actions" }, h("button", { type: "button", class: "button primary", autofocus: true, onclick: () => close() }, "Fermer")),
  ].filter(Boolean));
}

/* ---------- Affichage ---------- */

const strip = createTabStrip({
  list: $("tabs"), previous: $("tabs-previous"), next: $("tabs-next"),
  on: { select: selectTab, close: closeTab, move: moveTab },
});
const panels = createPanels({ library, go: navigate, temporary });
const start = createStartPage({ library, go: navigate, temporary });
let announced = "";

const titleOf = (tab) => (isStart(tab) ? "Nouvel onglet" : tab.title || shortHost(addressOf(tab)));

function setIcon(button, name) {
  if (button.dataset.icon === name) return;
  button.dataset.icon = name;
  button.querySelector(".icon").replaceWith(icon(name));
}

function render() {
  const tab = activeTab();
  if (!tab) return;
  const onStart = isStart(tab);
  const current = addressOf(tab);
  strip.render(tabs.map((item) => ({
    id: item.id, title: titleOf(item), host: shortHost(addressOf(item)), icon: item.icon, loading: item.loading && !isStart(item), start: isStart(item),
  })), activeId);
  document.title = onStart ? "Navio" : `${titleOf(tab)} – Navio`;
  $("view").setAttribute("aria-labelledby", `tab-${tab.id}`);

  $("start").hidden = !onStart;
  const covered = renderStatus(tab);
  // Sous la page de démarrage, le cadre ne doit recevoir ni le clavier ni le lecteur d’écran.
  $("view").inert = covered;
  $("view").classList.toggle("covered", covered);

  address.show();
  $("back").disabled = !canGoBack(tab);
  $("forward").disabled = !canGoForward(tab);
  $("reload").disabled = onStart;
  const loading = tab.loading && !onStart;
  setIcon($("reload"), loading ? "stop" : "reload");
  const reloadLabel = loading ? "Arrêter le chargement" : "Actualiser la page";
  $("reload").setAttribute("aria-label", reloadLabel);
  $("reload").title = `${reloadLabel} (${altKey}R)`;
  $("progress").hidden = !loading;

  const insecure = current.startsWith("http:");
  $("site-button").disabled = onStart;
  setIcon($("site-button"), onStart ? "search" : insecure ? "warn" : "info");
  $("site-button").classList.toggle("insecure", insecure);
  const marked = !onStart && library.isBookmarked(current);
  $("bookmark").hidden = onStart;
  $("bookmark").setAttribute("aria-pressed", String(marked));
  const markLabel = marked ? "Retirer des favoris" : "Ajouter aux favoris";
  $("bookmark").setAttribute("aria-label", markLabel);
  $("bookmark").title = `${markLabel} (${altKey}D)`;

  // Le coffre ne doit connaître que l’adresse réellement atteinte.
  const reached = onStart ? "" : tab.url;
  const key = `${tab.id} ${reached}`;
  if (key !== announced) {
    announced = key;
    bus.emit("tab:changed", { tabId: tab.id, url: reached, host: hostOf(reached) });
  }
  saveTabs();
}

const FATAL = {
  unsupported: ["Ce navigateur ne peut pas afficher les sites", "Navio a besoin d’une version récente de Chrome, Edge ou Firefox. Mettez votre navigateur à jour, ou ouvrez Navio dans l’un d’eux. La navigation privée peut aussi bloquer cette fonction."],
  sw: ["Navio n’a pas pu démarrer", "La partie de Navio qui charge les sites est bloquée. Vérifiez que votre navigateur accepte les cookies et les données de sites pour Navio, puis réessayez."],
  relay: ["Les sites ne peuvent pas s’afficher pour l’instant", "Le serveur de Navio ne répond pas. Vérifiez votre connexion, puis réessayez dans une minute."],
  config: ["Navio est injoignable", "La configuration n’a pas pu être chargée. Vérifiez votre connexion, puis réessayez."],
  timeout: ["Le serveur met trop de temps à répondre", "Il n’a pas répondu après plusieurs minutes. Réessayez maintenant ou un peu plus tard."],
  access: ["Code d’accès", "Ce Navio est réservé. Écrivez son code d’accès. Ce n’est pas le mot de passe de votre coffre."],
  unknown: ["Un problème est survenu", "Navio n’a pas pu préparer l’affichage des sites. Réessayez\u00a0; si le problème continue, signalez-le depuis le menu."],
};

function statusCard({ kind, title, text, detail = "", retry = null, ask = false, level = "h2" }) {
  return h("div", { class: `card card-${kind}`, role: kind === "error" ? "alert" : "status" },
    kind === "wait" ? h("span", { class: "spinner large", "aria-hidden": "true" }) : icon("warn"),
    h("div", {}, h(level, {}, title), text && h("p", {}, text),
      detail && h("details", {}, h("summary", {}, "Détail technique"), h("p", { class: "detail" }, detail)),
      retry && h("button", { type: "button", class: "button primary", onclick: retry }, "Réessayer"),
      ask && codeForm()));
}

function codeForm() {
  const input = h("input", { type: "password", name: "code", required: true, maxlength: "100", autocomplete: "off", "aria-label": "Code d’accès" });
  return h("form", {
    class: "fields",
    onsubmit(event) { event.preventDefault(); enterCode(input.value.trim()); },
  }, input, h("button", { type: "submit", class: "button primary" }, "Valider"));
}

// La coquille sait pourquoi le relais refuse (quota, trop de monde, coupure…) : c’est son message qui compte.
const EXPLAINED = new Set(["relay", "access", "unknown"]);

let statusKey = "";
/** Renvoie true si le cadre des sites est caché. */
function renderStatus(tab) {
  const onStart = isStart(tab);
  let card = null;
  if (link.state === "fatal") {
    const [title, text] = FATAL[link.code];
    const own = EXPLAINED.has(link.code) && link.detail;
    const ask = link.code === "access";
    card = { kind: "error", title, text: own || text, detail: own ? "" : link.detail, retry: ask ? null : connect, ask };
  } else if (link.state === "loading" && (!onStart || link.slow)) {
    card = {
      kind: "wait", title: link.slow ? "Navio attend le serveur…" : "Navio démarre…",
      text: link.slow ? "Après une période calme, il peut mettre une minute à répondre. La page s’ouvrira toute seule." : "",
      retry: link.late ? connect : null,
    };
    if (onStart) card.text = "Après une période calme, il peut mettre une minute à répondre. Vous pouvez déjà choisir un site.";
  } else if (!onStart && tab.error) {
    card = {
      kind: "error", title: `${shortHost(tab.error.url) || "Cette page"} ne s’affiche pas`,
      text: tab.error.message || "Le site est introuvable, ne répond pas, ou refuse de s’afficher dans Navio.",
      retry: () => reload(activeTab()),
    };
  }
  const key = JSON.stringify([onStart, tab.id, card]);
  if (key !== statusKey) {
    statusKey = key;
    const [shown, other] = onStart ? [$("start-status"), $("status")] : [$("status"), $("start-status")];
    other.replaceChildren();
    other.hidden = true;
    shown.replaceChildren(...(card ? [statusCard(card)] : []));
    shown.hidden = !card;
  }
  return onStart || Boolean(card);
}

/* ---------- Coquille ---------- */

let shell = null;
let config = {};
let timers = [];
const link = { state: "loading", slow: false, late: false, code: "", detail: "" };

function setLink(values) {
  Object.assign(link, values);
  render();
}

/** La coquille a oublié cet onglet : on garde sa page pour la recharger. */
function detach(tab) {
  Object.assign(tab, { pending: pageOf(tab), sid: "", loading: false });
}

function fail(code, detail = "") {
  timers.forEach(clearTimeout);
  for (const tab of tabs) detach(tab);
  setLink({ state: "fatal", code: Object.hasOwn(FATAL, code) ? code : "unknown", detail: cleanText(detail, 500) });
}

function expectReady() {
  timers.forEach(clearTimeout);
  setLink({ state: "loading", slow: false, late: false, code: "", detail: "" });
  timers = [
    setTimeout(() => setLink({ slow: true }), SLOW_AFTER),
    setTimeout(() => setLink({ late: true }), RETRY_AFTER),
    setTimeout(() => fail("timeout"), GIVE_UP_AFTER),
  ];
}

/* Code d’accès d’un Navio privé : gardé dans ce navigateur, envoyé à la coquille quand elle le réclame. */
const CODE_KEY = `${PREFIX}access`;
let codeSent = false; // à ce cadre : s’il le redemande, c’est qu’il est faux
let unsavedCode = ""; // le stockage est bloqué

function savedCode() {
  try { return localStorage.getItem(CODE_KEY) || unsavedCode; } catch { return unsavedCode; }
}

function enterCode(code) {
  if (!code) return;
  try { localStorage.setItem(CODE_KEY, code); unsavedCode = ""; } catch { unsavedCode = code; }
  connect();
}

function onFatal({ code, message }) {
  if (code === "access" && !codeSent && savedCode()) {
    codeSent = true;
    expectReady();
    shell.send("access", { code: savedCode() });
    return;
  }
  fail(code, message ?? "");
}

/** (Re)lance la connexion : configuration, puis cadre de la coquille. */
async function connect() {
  codeSent = false;
  expectReady();
  if (shell) { shell.frame.src = `${new URL(config.contentOrigin).origin}/shell.html`; return; }
  try {
    config = await loadConfig();
    shell = createShell({ container: $("view"), contentOrigin: config.contentOrigin });
  } catch (error) {
    fail("config", String(error?.message ?? error));
    return;
  }
  listenToShell();
}

async function loadConfig() {
  let last;
  for (const wait of [0, 1000, 3000, 6000]) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    try {
      const response = await fetch("/config.json", { cache: "no-store", signal: AbortSignal.timeout?.(30_000) });
      if (!response.ok) throw new Error(`config.json\u00a0: ${response.status}`);
      const value = await response.json();
      new URL(value.contentOrigin); // lève une erreur si elle manque
      return value;
    } catch (error) { last = error; }
  }
  throw last;
}

/** La coquille vient de démarrer ou de redémarrer : elle ne connaît aucun onglet. */
let safeSent = true;
/** Transmet le mode sécurisé à la coquille, toujours avant le premier chargement. */
function syncSafe() {
  if (link.state !== "ready" || library.safe === safeSent) return;
  safeSent = library.safe;
  shell.send("settings", { safe: safeSent });
}

function onReady() {
  timers.forEach(clearTimeout);
  Object.assign(link, { state: "ready", slow: false, late: false });
  for (const tab of tabs) detach(tab);
  safeSent = true; // la coquille démarre en mode sécurisé
  syncSafe();
  const tab = activeTab();
  if (!isStart(tab)) load(tab); // les autres se chargent quand on les choisit
  render();
}

function listenToShell() {
  const mayOpen = limiter(10, 10_000);
  const mayRecord = limiter(40, 10_000);
  const mayClose = limiter(10, 5000);
  const mayAdd = limiter(10, 5000);
  const on = (type, fn) => shell.on(type, (message) => {
    if (clearing) return;
    const tab = bySid(message.tabId);
    if (tab) { fn(tab, message); render(); }
  });

  shell.on("ready", onReady);
  shell.on("fatal", onFatal);

  on("tab:url", (tab, message) => {
    const url = normalizeUrl(message.url);
    if (!url) return;
    const old = tab.url;
    if (tab.error && tab.error.url !== url) tab.error = null;
    if (old && hostOf(old) !== hostOf(url)) { tab.title = ""; tab.icon = ""; }
    tab.url = url;
    tab.pending = "";
    if (old !== url && !tab.error && mayRecord()) library.visit(url, "");
  });
  on("tab:title", (tab, { title }) => {
    tab.title = cleanText(title);
    if (tab.url && !tab.error) library.retitle(tab.url, tab.title);
  });
  on("tab:icon", (tab, { url }) => {
    // Une icône http(s) ne peut pas être montrée sans contacter le site depuis l’application : on garde la lettre.
    tab.icon = /^data:image\//i.test(url) ? url : "";
  });
  on("tab:loading", (tab, { loading }) => {
    tab.loading = loading;
    if (loading) tab.error = null;
    else if (tab.url) tab.pending = "";
  });
  on("tab:error", (tab, { url, message }) => {
    tab.loading = false;
    tab.error = { url: normalizeUrl(url) ?? addressOf(tab), message: cleanText(message, 400) };
  });
  on("tab:history", (tab, { canBack, canForward }) => Object.assign(tab, { canBack, canForward }));
  shell.on("tab:open", ({ url, openerTabId, background }) => {
    const opener = bySid(openerTabId);
    const target = normalizeUrl(url);
    if (clearing || !opener || !target) return;
    if (!mayOpen()) {
      toast(`${shortHost(opener.url) || "Un site"} essaie d’ouvrir beaucoup d’onglets\u00a0: Navio a bloqué ${shortHost(target)}. Attendez quelques secondes pour l’ouvrir.`);
      return;
    }
    const select = !background && opener.id === activeId && !opener.home;
    if (openTab({ url: target, select, after: opener }) && !select) announce("Page ouverte dans un nouvel onglet.");
  });
  shell.on("form:submitted", ({ tabId, username, password, previousPassword, fields }) => {
    const tab = bySid(tabId);
    if (clearing || temporary || !tab?.url) return;
    bus.emit("form:submitted", { host: hostOf(tab.url), username: username ?? "", password: password ?? "", previousPassword: previousPassword ?? "", fields: fields ?? {} });
  });
  shell.on("shortcut", ({ name }) => {
    if (clearing || (name === "closetab" && !mayClose()) || (name === "newtab" && !mayAdd())) return;
    if (Object.hasOwn(SHELL_SHORTCUTS, name)) SHELL_SHORTCUTS[name]();
  });
}

/* ---------- Tout effacer ---------- */

async function askEraseAll() {
  const sure = await typedConfirm({
    word: "EFFACER", title: "Tout effacer dans Navio\u00a0?",
    body: [
      "Navio va effacer de ce navigateur\u00a0:",
      h("ul", {}, ["les mots de passe et profils du coffre", "l’historique, les favoris, les raccourcis et les onglets ouverts", "les cookies et connexions des sites ouverts dans Navio"].map((text) => h("li", {}, text))),
      "C’est définitif, et il n’existe aucune copie ailleurs. Les fichiers que vous avez exportés ne sont pas touchés.",
    ],
    action: "Tout effacer",
  });
  if (!sure) return;
  bus.emit("data:clear-all", {});
}

/** Attend un message de la coquille. Renvoie false après `ms`, ou si elle annonce une panne. */
const waitFor = (type, ms) => new Promise((resolve) => {
  const done = (value) => { offs.forEach((off) => off()); clearTimeout(timer); resolve(value); };
  const offs = [shell.on(type, () => done(true)), shell.on("fatal", () => done(false))];
  const timer = setTimeout(() => done(false), ms);
});

async function eraseAll() {
  if (clearing) return;
  clearing = true;
  saveTabs.cancel();
  let finish;
  openDialog("Effacement en cours…", (close) => {
    finish = close;
    return h("p", { class: "wait-line" }, h("span", { class: "spinner", "aria-hidden": "true" }), "Navio efface vos données et celles des sites. Gardez cette page ouverte.");
  }, { closable: false });

  panels.close();
  for (const tab of tabs) leaveShell(tab);
  tabs = [makeTab()];
  activeId = tabs[0].id;
  storage.clear();
  library.reset();
  let vaultErased = true;
  if (vault) {
    vaultErased = await Promise.race([
      Promise.resolve().then(() => vault.destroy()).then(() => true, () => false),
      new Promise((resolve) => setTimeout(resolve, 10_000, false)),
    ]);
  }
  // Une coquille encore en démarrage peut avoir besoin de quelques secondes avant de répondre.
  let sitesErased = false;
  if (shell) {
    if (link.state === "loading") await waitFor("ready", CLEAR_TIMEOUT);
    const answer = waitFor("data:cleared", CLEAR_TIMEOUT);
    sitesErased = shell.send("data:clear", {}) && await answer;
    // Après un effacement, la coquille redémarre et envoie de nouveau « ready ».
    if (sitesErased) expectReady();
  }
  storage.clear(); // d’autres modules ont pu écrire entre-temps
  clearing = false;
  address.reset();
  start.clear();
  finish();
  render();
  start.focus();
  if (sitesErased && vaultErased) toast("Tout est effacé. Navio repart de zéro.");
  if (!vaultErased) toast("Le coffre n’a pas pu être effacé. Réessayez depuis «\u00a0Réglages\u00a0».", { duration: 20_000 });
  if (!sitesErased) {
    toast("Vos données Navio sont effacées, mais les cookies et connexions des sites n’ont peut-être pas pu l’être.", {
      duration: 30_000, action: { label: "Réessayer", run: () => bus.emit("data:clear-all", {}) },
    });
  }
}

/* ---------- Menu et raccourcis ---------- */

function openPanel(name) {
  if (!panels.has(name) && !mounted) {
    toast("Le coffre de mots de passe n’a pas pu être chargé. Le reste de Navio fonctionne\u00a0; rechargez la page pour réessayer.");
    return;
  }
  bus.emit("panel:open", { name });
}

function toggleBookmark() {
  const tab = activeTab();
  const url = addressOf(tab);
  if (!url) return;
  const added = library.toggleBookmark(url, tab.title);
  if (!temporary) toast(added ? "Ajouté aux favoris." : "Retiré des favoris.");
}

async function engineDialog() {
  await openDialog("Moteur de recherche", (close) => h("form", {
    class: "fields",
    onsubmit(event) { event.preventDefault(); library.setEngine(new FormData(event.target).get("engine")); close(); },
  },
  h("p", {}, "Il est utilisé quand vous écrivez des mots dans la barre d’adresse."),
  h("div", { role: "radiogroup", "aria-label": "Moteur de recherche", class: "choices" }, Object.entries(ENGINES).map(([value, { name }]) => h("label", {}, h("input", { type: "radio", name: "engine", value, checked: value === library.engine }), name))),
  h("div", { class: "dialog-actions" },
    h("button", { type: "button", class: "button", onclick: () => close() }, "Annuler"),
    h("button", { type: "submit", class: "button primary" }, "Enregistrer"))));
}

async function toggleTemporary() {
  const sure = await confirmDialog(temporary ? {
    title: "Quitter la session temporaire\u00a0?",
    body: "Ses onglets seront fermés, et vos onglets habituels reviendront. Les cookies laissés par les sites restent\u00a0: «\u00a0Tout effacer\u00a0» les supprime.",
    action: "Quitter",
  } : {
    title: "Ouvrir une session temporaire\u00a0?",
    body: ["Vos onglets actuels seront mis de côté. Navio n’enregistrera ni historique, ni onglets, et ne proposera pas de garder vos mots de passe.",
      "Ce n’est pas une navigation privée\u00a0: les sites gardent leurs cookies et vos connexions actuelles, et le serveur de Navio relaie toujours vos visites."],
    action: "Ouvrir",
  });
  if (!sure) return;
  flush();
  location.assign(temporary ? location.pathname : `${location.pathname}?temporaire`);
}


// keyCode suit la disposition du clavier même quand Alt change le caractère (Mac, AZERTY) ; key et code, non.
// `everywhere` : la coquille reconnaît aussi ce raccourci quand une page a le focus (shell/shortcuts.js).
const SHORTCUTS = [
  { letter: "T", label: "Nouvel onglet", run: newTab, everywhere: true },
  { letter: "W", label: "Fermer l’onglet", run: () => closeTab(activeId), everywhere: true },
  { key: "PageUp", hint: "Page ↑", label: "Onglet précédent", run: () => stepTab(-1), everywhere: true, repeat: true },
  { key: "PageDown", hint: "Page ↓", label: "Onglet suivant", run: () => stepTab(1), everywhere: true, repeat: true },
  { letter: "L", label: "Aller à la barre d’adresse", run: () => focusAddress(), everywhere: true },
  { letter: "R", label: "Actualiser ou arrêter", run: reloadOrStop },
  { letter: "D", label: "Ajouter ou retirer un favori", run: toggleBookmark },
  { letter: "H", label: "Historique", run: () => openPanel("history") },
  { letter: "B", label: "Favoris", run: () => openPanel("bookmarks") },
  { letter: "P", label: "Mots de passe", run: () => openPanel("vault") },
  { key: "ArrowLeft", hint: "←", label: "Page précédente", run: goBack, notInText: true, repeat: true },
  { key: "ArrowRight", hint: "→", label: "Page suivante", run: goForward, notInText: true, repeat: true },
];
const SHELL_SHORTCUTS = {
  newtab: newTab, closetab: () => closeTab(activeId), focusurl: () => focusAddress(), reload: () => reload(activeTab()),
  nexttab: () => stepTab(1), prevtab: () => stepTab(-1),
};
const hint = (letter) => altKey + letter;

addEventListener("keydown", (event) => {
  // AltGr est vu comme Ctrl+Alt sous Windows : il sert à taper des caractères.
  if (event.shiftKey || event.isComposing || event.getModifierState?.("AltGraph")) return;
  if (clearing || document.querySelector("dialog[open]")) return;
  const letter = String.fromCharCode(event.keyCode);
  const main = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  let run = null;
  if (event.altKey && !event.ctrlKey && !event.metaKey) {
    const found = SHORTCUTS.find((item) => (item.letter ? item.letter === letter : item.key === event.key));
    if (!found || (found.notInText && event.target.matches?.("input, textarea, select"))) return;
    run = event.repeat && !found.repeat ? () => {} : found.run;
  } else if (!event.altKey && ((main && letter === "R") || (event.key === "F5" && !event.ctrlKey && !event.metaKey))) {
    // Comme dans une page affichée : actualise le site, pas Navio. Avec Maj, le navigateur recharge Navio.
    if (isStart(activeTab())) return;
    run = event.repeat ? () => {} : () => reload(activeTab());
  } else if (main && !event.altKey && letter === "L") run = () => focusAddress();
  if (!run) return;
  event.preventDefault();
  event.stopPropagation();
  menu.close();
  run();
}, true);

function shortcutsDialog() {
  const line = (label, keys) => h("div", {}, h("dt", {}, label), h("dd", {}, h("kbd", {}, keys)));
  const lines = (everywhere) => SHORTCUTS.filter((item) => Boolean(item.everywhere) === everywhere).map((item) => line(item.label, altKey + (item.hint ?? item.letter)));
  return openDialog("Raccourcis clavier", (close) => [
    h("h3", {}, "Partout dans Navio"),
    h("dl", { class: "shortcuts" }, lines(true), line("Actualiser le site affiché", mac ? "⌘ R" : "F5")),
    h("h3", {}, "Hors de la page affichée"),
    h("p", { class: "note" }, "Cliquez d’abord sur la barre de Navio."),
    h("dl", { class: "shortcuts" }, lines(false),
      line("Déplacer l’onglet choisi au clavier", `${mac ? "⌥ ⇧ " : "Alt+Maj+"}← →`),
      line("Ouvrir l’adresse tapée dans un nouvel onglet", `${altKey}Entrée`)),
    h("div", { class: "dialog-actions" }, h("button", { type: "button", class: "button primary", autofocus: true, onclick: () => close() }, "Fermer")),
  ]);
}

const menu = createMenu({
  button: $("menu-button"), menu: $("menu"),
  items: () => {
    const onStart = isStart(activeTab());
    const source = normalizeUrl(config.sourceUrl);
    return [
      !onStart && { icon: "forward", label: "Page suivante", run: goForward, phoneOnly: true },
      !onStart && { icon: "home", label: "Page de démarrage", run: goHome, phoneOnly: true },
      { icon: "plus", label: "Nouvel onglet", hint: hint("T"), run: newTab },
      { icon: "clock", label: "Historique", hint: hint("H"), run: () => openPanel("history") },
      { icon: "star", label: "Favoris", hint: hint("B"), run: () => openPanel("bookmarks") },
      { icon: "key", label: "Mots de passe", hint: hint("P"), run: () => openPanel("vault") },
      null,
      { icon: "search", label: `Recherche\u00a0: ${ENGINES[library.engine].name}`, run: engineDialog },
      { icon: "gear", label: "Réglages", run: () => openPanel("settings") },
      { icon: "keyboard", label: "Raccourcis clavier", run: shortcutsDialog },
      { icon: "mask", label: temporary ? "Quitter la session temporaire" : "Session temporaire", run: toggleTemporary },
      null,
      { icon: "flag", label: "Signaler un problème", href: "/pages/signaler.html" },
      source ? { icon: "code", label: "Code source", href: source } : false,
      { icon: "trash", label: "Tout effacer", run: askEraseAll },
    ].filter((item) => item !== false);
  },
});

/* ---------- Coffre ---------- */

let vault = null;
let mounted = null;

async function mountVaultModules() {
  try {
    const [{ Vault }, { mountVault }] = await Promise.all([import("./vault/store.js"), import("./vault/ui.js")]);
    vault = new Vault();
    mounted = await mountVault({ vault, bus, panel: $("panel"), prompt: $("prompt"), safeMode: { get: () => library.safe, set: (safe) => library.setSafe(safe) } }) ?? true;
    await Promise.race([vault.ready, new Promise((_, reject) => setTimeout(reject, VAULT_TIMEOUT, new Error("délai dépassé")))]);
    if (vault.error) throw new Error(String(vault.error));
  } catch (error) {
    console.error("Coffre indisponible", error);
    toast("Le coffre de mots de passe est indisponible dans ce navigateur. Le reste de Navio fonctionne normalement.", { duration: 12_000 });
  }
}

/* ---------- Branchements ---------- */

function flush() {
  if (clearing) return;
  library.flush();
  saveTabs.now();
}

bus.on("toast", ({ message }) => toast(message));
bus.on("data:clear-all", eraseAll);
bus.on("panel:open", ({ name }) => {
  if (panels.has(name)) { $("panel").hidden = true; panels.open(name); } else panels.close();
});
const NOT_KEPT = {
  bookmarks: "Session temporaire\u00a0: ce changement dans vos favoris ne sera pas gardé.",
  settings: "Session temporaire\u00a0: ce réglage ne sera pas gardé.",
  shortcuts: "Session temporaire\u00a0: ce changement dans vos raccourcis ne sera pas gardé.",
};
library.addEventListener("change", ({ detail: name }) => {
  if (temporary && !clearing && NOT_KEPT[name]) toast(NOT_KEPT[name]);
  if (name === "settings") syncSafe();
  render();
});

$("new-tab").addEventListener("click", newTab);
$("back").addEventListener("click", goBack);
$("forward").addEventListener("click", goForward);
$("reload").addEventListener("click", reloadOrStop);
$("home").addEventListener("click", goHome);
$("bookmark").addEventListener("click", toggleBookmark);
$("site-button").addEventListener("click", siteDialog);

addEventListener("pagehide", flush);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });
addEventListener("storage", (event) => {
  if (temporary || clearing) return;
  const name = event.key?.startsWith(PREFIX) ? event.key.slice(PREFIX.length) : null;
  if (["history", "bookmarks", "shortcuts", "settings"].includes(name)) library.reload(name, event.newValue === null);
  // Une autre fenêtre a tout effacé : celle-ci repart aussi de zéro, sinon elle réécrirait ses onglets.
  if (event.key === null || (name === "tabs" && event.newValue === null)) {
    for (const tab of tabs) leaveShell(tab);
    tabs = [makeTab()];
    library.reset();
    selectTab(tabs[0].id);
  }
});

$("temporary-mark").hidden = !temporary;
document.documentElement.classList.toggle("temporary", temporary);
restoreTabs();
render();
if (isStart(activeTab()) && matchMedia("(hover: hover)").matches) start.focus();
takeOpenRequest();
addEventListener("hashchange", takeOpenRequest);
connect();
mountVaultModules();
