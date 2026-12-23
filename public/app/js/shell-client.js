// Dialogue avec la coquille (origine « contenu », considérée comme hostile). Protocole : ARCHITECTURE.md.
const string = (max) => (value) => typeof value === "string" && value.length <= max;
const boolean = (value) => typeof value === "boolean";
const id = (value) => typeof value === "string" && value.length > 0 && value.length <= 100;
const webUrl = (value) => string(8192)(value) && /^https?:\/\//i.test(value);
const iconUrl = (value) => string(200_000)(value) && /^(?:https?:\/\/|data:image\/)/i.test(value);
const optional = (check) => (value) => value === undefined || value === null || check(value);

const INCOMING = {
  ready: {},
  fatal: { code: string(40), message: optional(string(4000)) },
  "tab:url": { tabId: id, url: webUrl },
  "tab:title": { tabId: id, title: string(10_000) },
  "tab:icon": { tabId: id, url: iconUrl },
  "tab:loading": { tabId: id, loading: boolean },
  "tab:open": { url: webUrl, openerTabId: optional(id), background: optional(boolean) },
  "tab:history": { tabId: id, canBack: boolean, canForward: boolean },
  "tab:error": { tabId: id, url: optional(string(8192)), message: optional(string(4000)) },
  "form:submitted": {
    tabId: id, username: optional(string(1000)), password: optional(string(1000)),
    previousPassword: optional(string(1000)),
    fields: optional((value) => typeof value === "object"),
  },
  "data:cleared": {},
  shortcut: { name: string(20) },
};
const OUTGOING = new Set([
  "tab:create", "tab:navigate", "tab:select", "tab:close", "tab:back", "tab:forward", "tab:reload", "tab:stop", "tab:pause", "data:clear", "settings", "access",
]);

function valid(message) {
  if (typeof message !== "object" || message === null || message.navio !== 1) return false;
  if (typeof message.type !== "string" || !Object.hasOwn(INCOMING, message.type)) return false;
  return Object.entries(INCOMING[message.type]).every(([key, check]) => check(message[key]));
}

/**
 * Crée le cadre unique de la coquille dans `container`.
 * `send` renvoie false tant que la coquille n’a pas parlé : l’application renvoie alors son état à l’événement « ready ».
 */
export function createShell({ container, contentOrigin }) {
  const origin = new URL(contentOrigin).origin;
  if (!/^https?:/.test(origin)) throw new TypeError("contentOrigin doit être une origine http(s)");
  if (origin === location.origin) throw new Error("L’origine du contenu doit être différente de celle de l’application");

  const listeners = new Map();
  let reachable = false;

  const frame = document.createElement("iframe");
  frame.title = "Page web affichée par Navio";
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups allow-downloads");
  frame.setAttribute("allow", "fullscreen; autoplay; encrypted-media; picture-in-picture; clipboard-write");
  frame.src = `${origin}/shell.html`;

  addEventListener("message", (event) => {
    if (event.origin !== origin || event.source !== frame.contentWindow || !valid(event.data)) return;
    reachable = true;
    for (const fn of listeners.get(event.data.type) ?? []) {
      try { fn(event.data); } catch (error) { console.error(error); }
    }
  });
  container.append(frame);

  return {
    frame,
    send(type, data = {}) {
      if (!OUTGOING.has(type)) throw new TypeError(`Message inconnu : ${type}`);
      if (!reachable || !frame.contentWindow) return false;
      frame.contentWindow.postMessage({ ...data, navio: 1, type }, origin);
      return true;
    },
    on(type, fn) {
      if (!Object.hasOwn(INCOMING, type)) throw new TypeError(`Message inconnu : ${type}`);
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type).delete(fn);
    },
  };
}
