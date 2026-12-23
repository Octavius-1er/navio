// The tabs: one Scramjet frame each, created at the first navigation.
import { fileName, isAttachment, isHtml, Saves } from "./downloads.js";
import { errorPage } from "./errors.js";
import { JointHistory, TabHistory } from "./history.js";
import { iconAddress, loadIcon } from "./icons.js";
import { OpenLimiter } from "./links.js";
import { Media } from "./media.js";
import { createPlugin } from "./page.js";
import { reportedUrl, webUrl } from "./util.js";

const LEAVE_DELAY = 5000; // a navigation request follows "beforeunload" within this time

class Tab {
  element = null;
  frame = null;
  url = "";
  loading = false;
  navigation; // Navigation API of the current document, if any
  memory = { host: () => (this.url ? new URL(this.url).hostname : "") }; // see forms.js
  media = new Media();
  saves = new Saves();
  #title = "";
  #icon = "";
  #main = null; // the document request in progress: {rawUrl, url, redirected}
  #expecting = 0; // until when a document request belongs to the tab itself
  #failed = null;
  #file = null; // the PDF offered by the page on screen
  #coming = null; // the same, while that page loads
  #popups = new Set();
  #asked = null; // the last address the app asked for
  #moving = null; // key of the history entry we asked the browser for
  #told = null; // last tab:history
  #slow = 0;

  constructor(id, tabs) {
    this.id = id;
    this.tabs = tabs;
    this.limiter = tabs.limiter;
    this.history = new TabHistory(tabs.joint);
  }

  say(type, data) { if (!this.closed) this.tabs.post(type, { tabId: this.id, ...data }); }
  topWindow() { return this.element.contentWindow; }

  // ---- commands of the app

  navigate(url) {
    this.tabs.retry();
    this.#asked = url;
    this.history.forgetExpected();
    this.#start();
    const first = !this.element;
    if (first) this.#createFrame();
    if (!first && this.#encoded(url) === this.#location()) this.topWindow().location.reload();
    else this.frame.go(url);
    if (first) document.getElementById("tabs").append(this.element);
  }

  reload() {
    if (!this.element) return;
    if (!this.url && this.#asked) return this.navigate(this.#asked); // nothing was ever shown
    this.tabs.retry();
    this.#start();
    this.topWindow().location.reload();
  }

  stop() {
    if (!this.element) return;
    this.history.forgetExpected();
    this.topWindow().stop();
    if (this.loading && !this.url) this.#showStopped();
    this.#done();
  }

  /** The first page of the tab was stopped before it arrived: say so instead of leaving a blank frame. */
  #showStopped() {
    const doc = this.topWindow().document, url = this.#asked;
    doc.documentElement.innerHTML = errorPage(url, "Vous avez arrêté le chargement avant que la page ne s’affiche.", "Chargement arrêté");
    doc.querySelector("a").addEventListener("click", (e) => { e.preventDefault(); this.navigate(url); });
    this.say("tab:url", { url: reportedUrl(url) });
    this.#setTitle("Chargement arrêté");
  }

  /** Silences the tab. The user starts the videos again. */
  pause() { if (this.element) this.media.pause(this.topWindow()); }

  travel(delta) {
    if (!this.element) return;
    const native = this.navigation;
    const plan = this.history.plan(delta, new Set(native?.entries().map((entry) => entry.key)));
    if (plan) this.#go(plan, delta);
  }

  /** Shows the entry `delta` away: `{key}` through the browser's history, `{url}` by loading again. */
  #go({ key, url }, delta) {
    const native = this.navigation;
    const load = () => {
      this.#moving = null;
      this.history.expect(delta);
      this.#start();
      this.topWindow().location.replace(this.#encoded(url));
    };
    if (!key) return load();
    this.#moving = key;
    const { committed, finished } = native.traverseTo(key);
    finished.catch(() => {});
    // The entry is gone, or the browser fears that this move would touch frames outside our sandbox.
    committed.catch((error) => { if (error?.name !== "AbortError" && !this.closed) load(); });
  }

  select(selected) {
    if (!this.element) return;
    this.element.classList.toggle("selected", selected);
    this.element.inert = !selected;
  }

  close() {
    this.closed = true;
    clearTimeout(this.#slow);
    this.#file?.drop();
    this.#coming?.drop();
    for (const popup of this.#popups) popup.close();
    this.history.close();
    this.element?.remove();
    const frames = this.tabs.controller.frames, index = frames.indexOf(this.frame);
    if (index >= 0) frames.splice(index, 1);
  }

  #createFrame() {
    this.element = document.createElement("iframe");
    this.element.title = "Page web";
    this.element.allow = "fullscreen; autoplay; encrypted-media; picture-in-picture; clipboard-write";
    this.element.addEventListener("load", () => this.#loaded());
    this.frame = this.tabs.controller.createFrame(this.element, { plugins: [createPlugin(this, this.tabs)] });
    this.select(this.tabs.selected === this.id);
    this.#tellHistory();
  }

  #encoded(url) {
    const here = new URL(location.href);
    return $scramjet.rewriteUrl(url, this.frame.context, { origin: here, base: here });
  }
  #location() { try { return this.topWindow().location.href; } catch { return null; } }

  // ---- progress of a navigation

  #setLoading(loading) {
    clearTimeout(this.#slow);
    if (this.loading === loading) return;
    this.loading = loading;
    this.say("tab:loading", { loading });
  }
  #start() {
    this.#main = this.#failed = null;
    this.#expecting = Infinity;
    this.#setLoading(true);
  }
  #done() {
    this.#main = null;
    this.#expecting = 0;
    this.#setLoading(false);
  }

  leaving() { if (this.#expecting !== Infinity) this.#expecting = Date.now() + LEAVE_DELAY; }

  /** A frame asks for a document. Nested frames may too, so only the expected request counts as the tab's. */
  navigationRequest(rawUrl, url) {
    const next = this.#main ? this.#main.redirected || this.#main.url === url : Date.now() < this.#expecting;
    if (!next) return;
    this.#main = { rawUrl, url, redirected: false };
    this.#setLoading(true);
  }
  isMain(rawUrl) { return this.#main?.rawUrl === rawUrl; }

  navigationResponse(status, headers) {
    if (status >= 300 && status < 400 && status !== 304) this.#main.redirected = true;
    else if (status === 204 || status === 205 || isAttachment(headers.get("content-disposition"))) this.#done(); // the page stays
    else if (!isHtml(headers.get("content-type"))) {
      // The browser may still decide to save it after a look at the content, and then nothing tells us.
      const main = this.#main;
      clearTimeout(this.#slow);
      this.#slow = setTimeout(() => { if (this.#main === main) this.#done(); }, 10_000);
    }
  }
  hold(file) {
    this.#coming?.drop();
    this.#coming = file;
  }
  navigationFailed(url, message) { this.#failed = { url, message }; }

  /** A proxied document starts: its scripts have not run yet. */
  entered(client) {
    const url = webUrl(client.url.href);
    this.#main = this.#failed = null;
    this.#expecting = 0;
    this.#newDocument();
    this.hold(null);
    if (!url) return;
    this.#setLoading(true);
    if (this.#commit(url)) this.#watchHead(client);
  }

  /** The app forgets the title and the icon when a page is left: send them again, even if they are the same. */
  #newDocument() {
    this.#title = "";
    this.#icon = null;
    this.#file?.drop();
    this.#file = null;
  }

  /** The address changed inside the same document. */
  moved(href) {
    const url = webUrl(href);
    if (!url) return;
    if (!this.#commit(url)) return;
    if (this.#expecting === Infinity && !this.#main) this.#done(); // the app asked for another #fragment
  }

  /** False when the tab must not stay on this page. */
  #commit(url) {
    const key = this.navigation?.currentEntry?.key ?? null, asked = key === this.#moving;
    this.#moving = null;
    // The Back button of the browser around Navio moves whichever frame moved last, even in a hidden tab.
    // A frame cannot refuse that, so bring the hidden tab back to its page.
    const hidden = this.tabs.selected !== null && this.tabs.selected !== this.id;
    if (hidden && !asked && this.history.isElsewhere(key)) {
      const entry = this.history.entries[this.history.index];
      const native = this.navigation.entries().some((known) => known.key === entry.key);
      this.#go({ key: native ? entry.key : null, url: entry.url }, 0);
      return false;
    }
    this.history.commit(key, url);
    this.#tellHistory();
    if (this.url !== url) {
      this.url = url;
      this.say("tab:url", { url: reportedUrl(url) });
    }
    return true;
  }

  #tellHistory() {
    const { canBack, canForward } = this.history;
    if (this.#told?.canBack === canBack && this.#told.canForward === canForward) return;
    this.#told = { canBack, canForward };
    this.say("tab:history", this.#told);
  }

  #loaded() {
    const failed = this.#failed;
    let client;
    try { client = this.topWindow()[$scramjet.SCRAMJETCLIENT]; } catch { /* viewer of the browser */ }
    if (!client) {
      try { this.navigation = this.topWindow().navigation; } catch { this.navigation = undefined; }
      // An error page, or something without HTML (image, PDF): Scramjet adds nothing to it.
      const here = this.#location();
      const url = failed?.url ?? webUrl(here?.startsWith(this.frame.context.prefix.href) ? $scramjet.unrewriteUrl(here, this.frame.context) : null) ?? this.#main?.url;
      this.#newDocument();
      if (url) {
        if (!this.#commit(url)) return;
        this.#setTitle(failed ? "Page inaccessible" : fileName(url));
      }
      this.#offerFile();
      // Leaving this page ("Réessayer", for instance) is a navigation of the tab too.
      try { this.topWindow().addEventListener("beforeunload", () => { if (failed) this.tabs.retry(); this.leaving(); }); } catch { /* viewer of the browser */ }
      if (failed) this.say("tab:error", { url: reportedUrl(failed.url), message: failed.message });
      this.#failed = null;
    }
    this.#done();
  }

  #offerFile() {
    let doc;
    try { doc = this.topWindow().document; } catch { return; } // viewer of the browser
    if (!this.#coming || !doc.getElementById("state")) return;
    this.#file = this.#coming;
    this.#coming = null;
    this.#file.attach(doc);
  }

  // ---- title and icon

  #setTitle(title) {
    const text = title.trim().slice(0, 300);
    if (!text || text === this.#title) return;
    this.#title = text;
    this.say("tab:title", { title: text });
  }

  #watchHead(client) {
    const doc = client.global.document;
    const current = () => !this.closed && this.element.contentDocument === doc;
    const read = () => {
      if (!current()) return clearInterval(timer);
      this.#setTitle(doc.title);
      if (doc.readyState !== "loading") void this.#readIcon(client, doc);
    };
    // Not a MutationObserver: one that watches the page while it is parsed keeps Instagram on its splash screen.
    const timer = setInterval(read, 1000);
    client.natives.call("EventTarget.prototype.addEventListener", doc, "DOMContentLoaded", () => {
      read();
      // Advertising can keep "load" waiting for minutes: the page is usable long before.
      this.#slow = setTimeout(() => { if (current() && !this.#main) this.#done(); }, 10_000);
    });
    client.natives.call("EventTarget.prototype.addEventListener", client.global, "load", () => {
      this.#setTitle(doc.title || new URL(this.url).hostname);
      read();
    });
  }

  async #readIcon(client, doc) {
    const real = (href) => {
      const url = href.startsWith(client.context.prefix.href) ? client.unrewriteUrl(href) : href;
      return /^data:image\//i.test(url) ? url : webUrl(url);
    };
    const address = iconAddress(doc, real, this.url);
    if (address === this.#icon) return;
    this.#icon = address;
    const url = await loadIcon(this.tabs.controller.transport, address);
    if (url && this.#icon === address && this.element?.contentDocument === doc) this.say("tab:icon", { url });
  }

  // ---- requests of the page

  open(url, background = false) {
    this.tabs.post("tab:open", { url: reportedUrl(url), openerTabId: this.id, ...(background ? { background } : {}) });
  }
  /** `<a download>` in the page at `page`: see Saves. `follow(address)` moves that page. */
  save(url, name, page, follow) {
    const real = new URL(url);
    real.hash = "";
    this.saves.start(new URL(this.#encoded(real.href)).href, { name, page, follow: (to) => follow(this.#encoded(to)) });
  }
  addPopup(popup) { this.#popups.add(popup); }
  hasPopup() {
    for (const popup of this.#popups) if (popup.closed) this.#popups.delete(popup);
    return this.#popups.size > 0;
  }
  formSubmitted(data) { this.say("form:submitted", data); }
}

export class Tabs {
  selected = null;
  limiter = new OpenLimiter();
  joint = new JointHistory();
  #tabs = new Map();

  /** `retry()`: the user asks for a page, so a relay that just failed must be tried again now. */
  constructor({ controller, post, appOrigin, retry }) {
    this.controller = controller;
    this.retry = retry;
    this.post = post;
    this.openInApp = (url) => `${appOrigin}/#open=${encodeURIComponent(url)}`;
    this.onShortcut = (name) => post("shortcut", { name });
  }

  handle({ type, tabId, url }) {
    if (type === "tab:create" && !this.#tabs.has(tabId)) {
      this.#tabs.set(tabId, new Tab(tabId, this));
      if (url) this.#tabs.get(tabId).navigate(webUrl(url));
      return;
    }
    if (type === "tab:select") {
      this.selected = tabId; // even before the tab has a frame
      for (const tab of this.#tabs.values()) tab.select(tab.id === tabId);
      return;
    }
    const tab = this.#tabs.get(tabId);
    if (!tab) return;
    switch (type) {
      case "tab:navigate": return tab.navigate(webUrl(url));
      case "tab:close": this.#tabs.delete(tabId); return tab.close();
      case "tab:back": return tab.travel(-1);
      case "tab:forward": return tab.travel(1);
      case "tab:reload": return tab.reload();
      case "tab:stop": return tab.stop();
      case "tab:pause": return tab.pause();
    }
  }

  closeAll() {
    for (const tab of this.#tabs.values()) tab.close();
    this.#tabs.clear();
  }
}
