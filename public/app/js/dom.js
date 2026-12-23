// Petites aides DOM. Le texte passe toujours par textContent, jamais par innerHTML.
const SVG = "http://www.w3.org/2000/svg";

const PATHS = {
  back: "M19 12H5m6-6-6 6 6 6",
  forward: "M5 12h14m-6-6 6 6-6 6",
  reload: "M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6",
  stop: "M6 6l12 12M18 6 6 18",
  close: "M7 7l10 10M17 7 7 17",
  home: "M4 11.5 12 5l8 6.5M6.5 10v9h11v-9",
  star: "M12 4.2l2.4 4.9 5.4.8-3.9 3.8.9 5.4-4.8-2.5-4.8 2.5.9-5.4L4.2 9.9l5.4-.8z",
  menu: "M5 7h14M5 12h14M5 17h14",
  plus: "M12 5v14M5 12h14",
  search: "M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zm4.8-1.7L20 20",
  clock: "M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM12 8v4.3l2.8 1.7",
  key: "M8 16.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zm3.5-3.5H20v3m-3.5-3v2.5",
  gear: "M5 8h8m4 0h2M5 16h2m4 0h8M15 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4zM9 18.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z",
  trash: "M5 7h14M10 7V4.5h4V7M7 7l.8 12.5h8.4L17 7M10.5 10.5v5.5m3-5.5v5.5",
  flag: "M6 20V5m0 0c4-2 7 2 12 0v8c-5 2-8-2-12 0",
  code: "M9 7l-5 5 5 5m6-10 5 5-5 5",
  mask: "M4 9c5-2.5 11-2.5 16 0 0 5-2 7.5-4.5 7.5-2 0-2.5-1.8-3.5-1.8s-1.5 1.8-3.5 1.8C6 16.5 4 14 4 9zm4.2 3h1.6m4.4 0h1.6",
  left: "M14 7l-5 5 5 5",
  right: "M10 7l5 5-5 5",
  info: "M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM12 11v5m0-8.2v.2",
  warn: "M12 5 3.5 19h17zM12 10.5v4m0 2v.2",
  globe: "M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM4 12h16M12 4c-5 5-5 11 0 16 5-5 5-11 0-16z",
  pencil: "M5 19l1-4L16 5l3 3L9 18z",
  keyboard: "M4 7h16v10H4zM7.5 10.5h.1m3 0h.1m3 0h.1m2.7 0h.1M8.5 14h7",
};

export function icon(name) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", `icon icon-${name}`);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", PATHS[name]);
  svg.append(path);
  return svg;
}

/** h("button", {class:"x", type:"button", onclick(){}}, "texte", noeud) */
export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "value") node.value = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

export const $ = (id) => document.getElementById(id);

/** Bouton à icône avec nom accessible et infobulle. */
export function iconButton(name, label, onclick, props = {}) {
  return h("button", { type: "button", class: "icon-button", "aria-label": label, title: label, onclick, ...props }, icon(name));
}

/** Pastille : icône « data: » fournie par le site, sinon première lettre. Jamais d’image distante. */
export function badge(label, source = "", dataIcon = "") {
  const text = (label || source || "?").replace(/^www\./, "");
  const letter = text.match(/[\p{L}\p{N}]/u)?.[0].toLocaleUpperCase("fr") ?? "?";
  let hash = 0;
  for (const char of source || text) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  const node = h("span", { class: "badge", "aria-hidden": "true", "data-tint": String(hash % 6) });
  if (dataIcon) {
    const image = h("img", { alt: "", draggable: "false" });
    image.addEventListener("error", () => { node.classList.remove("has-image"); node.replaceChildren(letter); });
    image.src = dataIcon;
    node.classList.add("has-image");
    node.append(image);
  } else node.append(letter);
  return node;
}

export const debounce = (fn, delay) => {
  let timer = 0;
  const later = () => { clearTimeout(timer); timer = setTimeout(fn, delay); };
  later.cancel = () => clearTimeout(timer);
  later.now = () => { clearTimeout(timer); fn(); };
  return later;
};

/** Laisse passer `count` appels par fenêtre de `period` ms. Protège des pages qui abusent. */
export function limiter(count, period) {
  let stamps = [];
  return () => {
    const now = performance.now();
    stamps = stamps.filter((stamp) => now - stamp < period);
    if (stamps.length >= count) return false;
    stamps.push(now);
    return true;
  };
}
