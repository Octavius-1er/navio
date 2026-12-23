// New windows asked for by pages: target=_blank, ctrl/middle click, window.open.
// Runs in every document of a tab, nested frames included.
import { saveLocal } from "./downloads.js";
import { webUrl } from "./util.js";

const GESTURE_LIFE = 5000;
const NAMED_SELF = new Set(["_self", "_top", "_parent", "_unfencedtop"]);

/**
 * Allows one window per user gesture, and a few per ten seconds whatever happens.
 * Real clicks on links have a wider limit of their own: a person may well open twenty results in a row.
 */
export class OpenLimiter {
  #gesture = -Infinity;
  #recent = { script: [], link: [] };
  #last = { url: null, at: -Infinity };
  constructor({ max = 5, maxLinks = 30, period = 10_000, now = () => performance.now() } = {}) { Object.assign(this, { max, maxLinks, period, now }); }

  gesture() { this.#gesture = this.now(); }

  /** Takes the gesture. False: no gesture, or too many windows. */
  take(url = null, { link = false } = {}) {
    const now = this.now(), kind = link ? "link" : "script";
    const recent = this.#recent[kind] = this.#recent[kind].filter((at) => now - at < this.period);
    if (now - this.#gesture > GESTURE_LIFE || recent.length >= (link ? this.maxLinks : this.max)) return false;
    this.#gesture = -Infinity;
    recent.push(now);
    this.#last = { url, at: now };
    return true;
  }

  /** True when the same address was just opened: a link that also calls window.open from its click handler. */
  repeated(url) { return this.#last.url === url && this.now() - this.#last.at < 500; }
}

/** window.open features that ask for a small separate window, as sign-in dialogs do. */
export function wantsPopup(features) {
  const map = new Map(String(features ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean).map((part) => {
    const [name, value = "yes"] = part.split("=");
    return [name, value];
  }));
  const on = (name) => map.has(name) && !["no", "0", "false"].includes(map.get(name));
  if (on("noopener") || on("noreferrer")) return false; // no link with the opener, so a tab does as well
  if (map.has("popup")) return on("popup");
  return ["width", "innerwidth", "height", "innerheight"].some((name) => map.has(name));
}

function frameNamed(win, name) {
  try {
    if (win.name === name) return true;
    for (let i = 0; i < win.length; i++) if (frameNamed(win[i], name)) return true;
  } catch { /* another origin */ }
  return false;
}

/**
 * `tab`: { limiter, topWindow(), open(url, background), save(url, name, page, follow), addPopup(window) }.
 */
export function watchLinks({ window: win, client }, tab, listen) {
  const doc = win.document;
  // Objects handed to the page are built with its own Function, so that it receives nothing of the shell's.
  const pageFunction = client.natives.call("Function", null, "fn", "return function () { fn(); };");
  const opensElsewhere = (target) => {
    const name = String(target ?? "");
    if (name === "" || NAMED_SELF.has(name.toLowerCase())) return false;
    return name.toLowerCase() === "_blank" || !frameNamed(tab.topWindow(), name);
  };
  const baseTarget = () => doc.querySelector("base[target]")?.getAttribute("target");
  const realUrl = (value) => {
    const text = typeof value === "string" ? value : value?.baseVal; // SVG links have an animated href
    if (typeof text !== "string" || text === "") return null;
    return webUrl(text.startsWith(client.context.prefix.href) ? client.unrewriteUrl(text) : text, client.meta.base.href);
  };
  /** `click`: the event, when a click on a link asks for the window. */
  const open = (url, click = null) => {
    if (tab.limiter.repeated(url)) return true;
    if (!tab.limiter.take(url, { link: click?.isTrusted === true })) return false;
    const aside = click !== null && (click.button === 1 || click.ctrlKey || click.metaKey);
    tab.open(url, aside && !click.shiftKey);
    return true;
  };

  /** The browser's own address of a file made by the page: Scramjet shows blob: addresses with the origin of the site. */
  const localUrl = (href) => {
    const text = String(href), prefix = client.context.prefix, url = text.startsWith(prefix.href) ? text.slice(prefix.href.length) : text;
    if (/^data:/i.test(url)) return url;
    return /^blob:https?:/i.test(url) ? `blob:${prefix.origin}${new URL(url.slice(5)).pathname}` : null;
  };
  /** `target`: {url, name}, from `linkOf`, or {local, name}. */
  const act = ({ url, local, name }, e) => {
    if (local) return saveLocal(local, name);
    if (name === null) return open(url, e);
    tab.save(url, name, client.url.href, (address) => win.location.assign(address));
  };
  /**
   * The name asked for by <a download>, or null for an ordinary link. As in browsers, only the page's own origin counts.
   * The attribute is then taken off for the time of the click: the browser sees every address as ours.
   */
  const nameFor = (link, url) => {
    const name = link.getAttribute("download");
    if (new URL(url).origin === new URL(client.url.href).origin) return name;
    link.removeAttribute("download");
    setTimeout(() => link.setAttribute("download", name));
    return null;
  };

  for (const type of ["pointerdown", "keydown", "touchend", "click", "auxclick"]) {
    listen(win, type, (e) => { if (e.isTrusted && e.key !== "Escape") tab.limiter.gesture(); });
  }

  // Seen first on the way down, decided last on the way up, so that the page can cancel the click.
  const linkOf = (e) => {
    const link = e.composedPath().find((node) => node.nodeType === 1 && /^(a|area)$/i.test(node.localName) && node.href);
    if (!link) return null;
    const url = realUrl(link.href), saves = e.type === "click" && e.button === 0 && link.hasAttribute("download");
    if (!url) {
      const local = saves ? localUrl(link.href) : null;
      return local && { local, name: link.getAttribute("download") };
    }
    const name = saves ? nameFor(link, url) : null;
    if (name !== null) return { url, name };
    const aside = e.type === "auxclick" ? e.button === 1 : e.button === 0 && (e.ctrlKey || e.metaKey || e.shiftKey);
    if (!aside && (e.type === "auxclick" || !opensElsewhere(link.getAttribute("target") ?? baseTarget()))) return null;
    return { url, name };
  };
  const decide = (e) => {
    if (e.defaultPrevented) return;
    const target = linkOf(e);
    if (!target) return;
    e.preventDefault();
    act(target, e);
  };
  for (const type of ["click", "auxclick"]) {
    listen(win, type, (e) => {
      const target = linkOf(e);
      if (!target) return;
      // A page that stops the event would leave the browser to open a window outside Navio: hold the click back
      // then, and open the tab unless the rest of the page's handlers cancel it.
      let held = false, cancelled = false;
      const hold = () => {
        if (held || e.defaultPrevented) return;
        held = true;
        e.preventDefault();
        Object.defineProperty(e, "preventDefault", { configurable: true, value: pageFunction(() => { cancelled = true; }) });
        setTimeout(() => { if (!cancelled) act(target, e); });
      };
      for (const name of ["stopPropagation", "stopImmediatePropagation"]) {
        const original = e[name];
        Object.defineProperty(e, name, { configurable: true, value: pageFunction(() => { original.call(e); hold(); }) });
      }
    });
    listen(win, type, decide, false);
  }

  // A form cannot become a Navio tab without losing what it sends: it loads in the same tab.
  listen(win, "submit", (e) => {
    const target = e.submitter?.getAttribute("formtarget") ?? e.target.getAttribute?.("target") ?? baseTarget();
    if (e.defaultPrevented || !opensElsewhere(target)) return;
    e.submitter?.removeAttribute("formtarget");
    e.target.setAttribute("target", "_self");
  }, false);

  // A click made by a script on a link that is not in the document sends no event to the window. Returns true when done here.
  const clickDetached = (link) => {
    if (!/^a$/i.test(link?.localName ?? "") || link.isConnected) return false;
    const url = realUrl(link.href), saves = link.hasAttribute("download");
    if (!url) {
      const local = saves ? localUrl(link.href) : null;
      if (local) act({ local, name: link.getAttribute("download") }, null);
      return local !== null;
    }
    const name = saves ? nameFor(link, url) : null;
    if (name === null && !opensElsewhere(link.getAttribute("target"))) return false;
    act({ url, name }, null);
    return true;
  };
  client.Proxy("HTMLElement.prototype.click", { apply(ctx) { if (clickDetached(ctx.this)) ctx.return(undefined); } });
  // The usual way of file-saving libraries.
  client.Proxy("EventTarget.prototype.dispatchEvent", {
    apply(ctx) { if (ctx.args[0]?.type === "click" && clickDetached(ctx.this)) ctx.return(true); },
  });

  const makeWindow = client.natives.call("Function", null, "go", "start", `
    let closed = false, href = start;
    const place = {
      get href() { return href; }, set href(v) { href = String(v); go(href); },
      assign(v) { this.href = v; }, replace(v) { this.href = v; }, toString() { return href; },
    };
    return {
      get closed() { return closed; }, close() { closed = true; }, focus() {}, blur() {}, postMessage() {},
      opener: null, name: "", get location() { return place; }, set location(v) { place.href = v; },
    };`);

  client.Proxy("window.open", {
    apply(ctx) {
      const [rawUrl, rawTarget, features] = ctx.args;
      const target = rawTarget === undefined || rawTarget === null || rawTarget === "" ? "_blank" : String(rawTarget);
      if (!opensElsewhere(target)) return; // an existing frame, or this one: Scramjet handles it
      const blank = rawUrl === undefined || String(rawUrl) === "" || String(rawUrl) === "about:blank";
      const url = blank ? null : realUrl(String(rawUrl));
      if (!blank && !url) return ctx.return(null);

      if (wantsPopup(features)) {
        if (!tab.limiter.take()) return ctx.return(null);
        // A real window: a sign-in dialog must be able to talk to the page that opened it.
        const popup = ctx.call();
        if (popup) tab.addPopup(popup);
        return;
      }
      const silent = /(^|[\s,])(noopener|noreferrer)($|[\s,=])/i.test(String(features ?? ""));
      if (!blank) return ctx.return(open(url) && !silent ? makeWindow(() => {}, url) : null);

      // window.open() first, address later: the tab opens when the address is known.
      if (!tab.limiter.take()) return ctx.return(null);
      let waiting = true;
      const until = Date.now() + 60_000;
      ctx.return(makeWindow((href) => {
        const next = realUrl(href);
        if (!waiting || !next || Date.now() > until) return;
        waiting = false;
        tab.open(next);
      }, "about:blank"));
    },
  });
}
