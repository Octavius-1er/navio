// Historique, favoris, raccourcis et préférences. Sans DOM : testable dans Node.
import { DEFAULT_ENGINE, ENGINES, cleanText, displayHost, hostOf, normalizeUrl } from "./address.js";

const MAX_VISITS = 1500;
const MAX_BOOKMARKS = 1000;
const MAX_SHORTCUTS = 24;
const MAX_STORED_URL = 2048;
const GRACE = 3000; // durée pendant laquelle une autre fenêtre peut écraser une visite juste écrite

export const DEFAULT_SHORTCUTS = [
  { u: "https://www.youtube.com/", t: "YouTube" },
  { u: "https://www.tiktok.com/", t: "TikTok" },
  { u: "https://www.instagram.com/", t: "Instagram" },
  { u: "https://www.snapchat.com/", t: "Snapchat" },
  { u: "https://www.facebook.com/", t: "Facebook" },
  { u: "https://fr.wikipedia.org/", t: "Wikipédia" },
];

/** Minuscules, sans accents. */
export const fold = (text) => text.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase();

function cleanList(value, max) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  const list = [];
  for (const item of value) {
    const u = normalizeUrl(item?.u);
    if (!u || seen.has(u)) continue;
    seen.add(u);
    list.push({
      u,
      t: cleanText(item.t),
      a: Number.isFinite(item.a) ? item.a : 0,
      n: Number.isInteger(item.n) && item.n > 0 ? item.n : 1,
    });
    if (list.length === max) break;
  }
  return list;
}

export class Library extends EventTarget {
  constructor(storage, { now = () => Date.now(), delay = 400 } = {}) {
    super();
    this.storage = storage;
    this.now = now;
    this.delay = delay;
    this.dirty = new Set();
    this.timer = 0;
    this.unsaved = []; // visites et titres pas encore écrits
    this.recent = []; // ceux qui viennent de l’être
    this.behind = new Set(); // listes que le disque n’a pas pu recevoir : la mémoire est plus récente
    for (const name of ["history", "bookmarks", "shortcuts", "settings"]) this.load(name);
  }

  load(name) {
    const { storage } = this;
    if (name === "history") this.history = (!storage.temporary && cleanList(storage.read(name), MAX_VISITS)) || [];
    if (name === "bookmarks") this.bookmarks = cleanList(storage.read(name), MAX_BOOKMARKS) ?? [];
    if (name === "shortcuts") {
      this.shortcuts = cleanList(storage.read(name), MAX_SHORTCUTS) ?? DEFAULT_SHORTCUTS.map((item) => ({ ...item }));
    }
    if (name === "settings") {
      const saved = storage.read(name);
      this.engine = Object.hasOwn(ENGINES, saved?.engine ?? "") ? saved.engine : DEFAULT_ENGINE;
      this.safe = saved?.safe !== false; // mode sécurisé, sauf si l’utilisateur l’a coupé
    }
  }

  changed(name, soon = false) {
    this.dirty.add(name);
    clearTimeout(this.timer);
    if (soon) this.timer = setTimeout(() => this.flush(), this.delay);
    else this.flush();
    this.dispatchEvent(new CustomEvent("change", { detail: name }));
  }

  /** Écrit tout de suite ce qui attend. Si le stockage est plein, l’historique ancien cède la place. */
  flush() {
    clearTimeout(this.timer);
    const names = [...this.dirty];
    this.dirty.clear();
    for (const name of names) {
      if (name === "history") this.refresh(name); // une autre fenêtre a pu écrire entre-temps
      let saved = this.save(name);
      for (let keep = this.history.length >> 1; !saved && this.storage.available && keep >= 1; keep >>= 1) {
        this.history.length = keep;
        saved = this.save("history") && this.save(name);
      }
      if (!saved) this.storage.report();
    }
  }

  save(name) {
    const value = name === "settings" ? { engine: this.engine, safe: this.safe }
      : name === "shortcuts" ? this.shortcuts.map(({ u, t }) => ({ u, t }))
      : this[name];
    const saved = this.storage.write(name, value);
    if (saved) this.behind.delete(name);
    else this.behind.add(name);
    if (saved && name === "history") {
      const time = performance.now();
      this.recent = [...this.recent, ...this.unsaved.map((change) => ({ change, time }))].filter((item) => time - item.time < GRACE);
      this.unsaved = [];
    }
    return saved;
  }

  /** Repart de ce qui est sur le disque, puis remet ce que cette fenêtre n’a pas encore écrit. */
  refresh(name) {
    if (this.storage.temporary || !this.storage.available || this.behind.has(name)) return;
    this.load(name);
    if (name === "history") for (const change of this.unsaved) this.apply(change);
  }

  /** Une autre fenêtre de Navio a modifié ces données. */
  reload(name, erased = false) {
    if (name === "history" && erased) this.unsaved = this.recent = [];
    if (name !== "history" || !this.unsaved.length) this.dirty.delete(name);
    this.behind.delete(name);
    this.load(name);
    if (name === "history") {
      this.recoverLost();
      for (const change of this.unsaved) this.apply(change);
    }
    this.dispatchEvent(new CustomEvent("change", { detail: name }));
  }

  /** localStorage n’a pas de verrou : si deux fenêtres écrivent ensemble, la dernière efface la visite de l’autre. On la remet. */
  recoverLost() {
    const time = performance.now();
    const saved = new Map(this.history.map((item) => [item.u, item]));
    const lost = this.recent.filter((item) => time - item.time < GRACE)
      .filter(({ change: { url, title, at } }) => (at ? !(saved.get(url)?.a >= at) : saved.get(url)?.t === "" && title));
    this.recent = [];
    if (!lost.length) return;
    this.unsaved.unshift(...lost.map((item) => item.change));
    this.dirty.add("history");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.delay * Math.random()); // décalage, pour ne pas se croiser de nouveau
  }

  reset() {
    clearTimeout(this.timer);
    this.dirty.clear();
    for (const name of ["history", "bookmarks", "shortcuts", "settings"]) this.reload(name, true);
  }

  // Historique : une ligne par adresse, la plus récente en premier.
  apply({ url, title, at }) {
    const index = this.history.findIndex((item) => item.u === url);
    if (!at) { // seulement un titre
      if (index >= 0) this.history[index].t = title;
      return;
    }
    const [old] = index >= 0 ? this.history.splice(index, 1) : [];
    this.history.unshift({ u: url, t: title || old?.t || "", a: at, n: (old?.n ?? 0) + 1 });
    if (this.history.length > MAX_VISITS) this.history.length = MAX_VISITS;
  }

  record(change) {
    this.unsaved.push(change);
    this.apply(change);
    this.changed("history", true);
  }

  visit(url, title = "") {
    if (this.storage.temporary || url.length > MAX_STORED_URL) return;
    this.record({ url, title, at: this.now() });
  }

  retitle(url, title) {
    if (!title) return;
    const visit = this.history.find((item) => item.u === url);
    if (visit && visit.t !== title) this.record({ url, title, at: 0 });
    const mark = this.bookmarks.find((item) => item.u === url);
    if (mark && !mark.t) { mark.t = title; this.changed("bookmarks"); }
  }

  forget(url) {
    this.refresh("history");
    this.unsaved = this.recent = [];
    this.history = this.history.filter((item) => item.u !== url);
    this.replaceHistory();
  }

  clearHistory() {
    this.unsaved = this.recent = [];
    this.history = [];
    this.replaceHistory();
  }

  /** Une suppression ne doit pas être annulée par la relecture du disque que fait flush(). */
  replaceHistory() {
    this.behind.add("history");
    this.changed("history");
  }

  isBookmarked(url) { return this.bookmarks.some((item) => item.u === url); }

  /** Renvoie true si l’adresse est maintenant dans les favoris. */
  toggleBookmark(url, title = "") {
    this.refresh("bookmarks");
    if (this.isBookmarked(url)) { this.removeBookmark(url); return false; }
    this.bookmarks.unshift({ u: url, t: title, a: this.now(), n: 1 });
    if (this.bookmarks.length > MAX_BOOKMARKS) this.bookmarks.length = MAX_BOOKMARKS;
    this.changed("bookmarks");
    return true;
  }

  clearBookmarks() { this.bookmarks = []; this.changed("bookmarks"); }
  removeBookmark(url) { this.refresh("bookmarks"); this.bookmarks = this.bookmarks.filter((item) => item.u !== url); this.changed("bookmarks"); }

  setEngine(engine) {
    if (!Object.hasOwn(ENGINES, engine) || engine === this.engine) return;
    this.engine = engine;
    this.changed("settings");
  }

  setSafe(safe) {
    if (safe === this.safe) return;
    this.safe = safe;
    this.changed("settings");
  }

  /** Ajoute ou remplace un raccourci. Renvoie false si la liste est pleine. */
  setShortcut(url, title, previous = null) {
    const item = { u: url, t: cleanText(title, 40) || displayHost(hostOf(url)).replace(/^www\./, "") };
    const list = this.shortcuts.filter((old) => old.u !== url || old.u === previous);
    const index = previous ? list.findIndex((old) => old.u === previous) : -1;
    if (index >= 0) list[index] = item;
    else if (list.length >= MAX_SHORTCUTS) return false;
    else list.push(item);
    this.shortcuts = list;
    this.changed("shortcuts");
    return true;
  }

  removeShortcut(url) { this.shortcuts = this.shortcuts.filter((item) => item.u !== url); this.changed("shortcuts"); }

  moveShortcut(url, step) {
    const from = this.shortcuts.findIndex((item) => item.u === url);
    const to = from + step;
    if (from < 0 || to < 0 || to >= this.shortcuts.length) return;
    this.shortcuts.splice(to, 0, ...this.shortcuts.splice(from, 1));
    this.changed("shortcuts");
  }

  restoreShortcuts() { this.shortcuts = DEFAULT_SHORTCUTS.map((item) => ({ ...item })); this.changed("shortcuts"); }

  static filter(list, query) {
    const words = fold(query).split(/\s+/).filter(Boolean);
    if (!words.length) return list;
    return list.filter((item) => {
      const text = fold(`${item.t} ${item.u} ${displayHost(hostOf(item.u))}`);
      return words.every((word) => text.includes(word));
    });
  }

  /** Suggestions pour la barre d’adresse, les plus probables d’abord. */
  suggest(query, max = 6) {
    const text = fold(query.trim()).replace(/^https?:\/\//, "").replace(/^www\./, "");
    if (!text) return [];
    const found = new Map();
    const day = 86_400_000;
    const score = (item, bookmarked) => {
      const host = displayHost(hostOf(item.u)).replace(/^www\./, "");
      const age = Math.max(0, this.now() - item.a) / day;
      return (fold(host).startsWith(text) ? 40 : 0) + (fold(item.t).startsWith(text) ? 15 : 0)
        + (bookmarked ? 12 : 0) + Math.min(item.n, 20) + 10 / (1 + age) - Math.min(item.u.length / 40, 8);
    };
    for (const [list, bookmarked] of [[this.history, false], [this.bookmarks, true]]) {
      for (const item of Library.filter(list, text)) {
        const old = found.get(item.u);
        found.set(item.u, { url: item.u, title: item.t || old?.title || "", bookmarked, score: Math.max(score(item, bookmarked), old?.score ?? 0) });
      }
    }
    return [...found.values()].sort((a, b) => b.score - a.score).slice(0, max);
  }

  /** Derniers sites visités, un par nom de site. */
  recentSites(max = 6) {
    const seen = new Set();
    const list = [];
    for (const item of this.history) {
      const host = hostOf(item.u);
      if (seen.has(host)) continue;
      seen.add(host);
      list.push(item);
      if (list.length === max) break;
    }
    return list;
  }
}
