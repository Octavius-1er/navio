// Analyse de la barre d’adresse. Module pur : fonctionne aussi dans Node.

export const ENGINES = {
  duckduckgo: { name: "DuckDuckGo", url: "https://duckduckgo.com/?q=" },
  google: { name: "Google", url: "https://www.google.com/search?q=" },
  bing: { name: "Bing", url: "https://www.bing.com/search?q=" },
  qwant: { name: "Qwant", url: "https://www.qwant.com/?q=" },
};
export const DEFAULT_ENGINE = "duckduckgo";

const MAX_URL = 8192;
const MAX_QUERY = 2000;

// Refusés dans tous les cas, même suivis d’une espace.
const REFUSED = new Set([
  "javascript", "vbscript", "data", "file", "blob", "filesystem", "about", "view-source",
  "chrome", "chrome-extension", "edge", "moz-extension", "resource", "ftp", "ftps", "sftp", "ssh",
  "ws", "wss", "mailto", "tel", "sms", "intent", "android-app", "ms-settings", "jar",
]);

// Terminaisons courantes de fichiers qui ne sont pas des domaines de premier niveau.
const FILE_ENDINGS = new Set(
  ("js mjs ts jsx tsx html htm php css scss txt pdf json xml yml yaml csv jpg jpeg png gif svg webp mp3 mp4 wav avi "
  + "doc docx xls xlsx ppt pptx odt exe dmg apk iso rar gz tar bat dll java cpp log ini").split(" "),
);

const LABEL = /^(?!-)[\p{L}\p{N}\p{M}_-]{1,63}(?<!-)$/u;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** Renvoie une URL http(s) normalisée et sans identifiants, ou null. */
export function normalizeUrl(value) {
  if (typeof value !== "string" || !value || value.length > MAX_URL) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null;
  url.username = "";
  url.password = "";
  return url.href.length > MAX_URL ? null : url.href;
}

export function hostOf(value) {
  try { return new URL(value).hostname; } catch { return ""; }
}

export function searchUrl(query, engine = DEFAULT_ENGINE) {
  const { url } = Object.hasOwn(ENGINES, engine) ? ENGINES[engine] : ENGINES[DEFAULT_ENGINE];
  // Un demi-codet isolé (emoji coupé en deux) ferait échouer encodeURIComponent.
  const safe = query.slice(0, MAX_QUERY).replace(/\p{Surrogate}/gu, "");
  return url + encodeURIComponent(safe);
}

const isLocal = (host) => host === "localhost" || host.endsWith(".localhost") || IPV4.test(host) || host.startsWith("[");

/** Une saisie sans protocole ressemble-t-elle à un nom de machine ? */
function looksLikeHost(host, hasPort) {
  if (host.startsWith("[")) return /^\[[0-9a-f:.]+\]$/i.test(host) && host.includes(":");
  const labels = host.replace(/\.$/, "").split(".");
  if (!labels.every((label) => LABEL.test(label))) return false;
  if (isLocal(host.toLowerCase())) return true;
  if (labels.length === 1) return hasPort && !/^\d+$/.test(host);
  const last = labels.at(-1).toLowerCase();
  if (!/^(?:xn--[a-z0-9-]+|[\p{L}\p{M}]{2,})$/u.test(last)) return false;
  return !FILE_ENDINGS.has(last);
}

/**
 * Une adresse copiée depuis un e-mail ou un PDF est souvent coupée en plusieurs lignes : on la recolle.
 * Deux adresses, ou une adresse suivie d’une phrase, restent telles quelles.
 */
export function joinLines(text) {
  const [first, ...others] = text.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  if (!others.length) return text;
  const hasScheme = /^https?:\/\//i.test(first);
  const alone = (line) => /\s/.test(line) || /^[a-z][a-z0-9+.-]*:\/\//i.test(line) || (!hasScheme && parseInput(line).kind === "url");
  if (/\s/.test(first) || parseInput(first).kind !== "url" || others.some(alone)) return text;
  const joined = first + others.join("");
  return parseInput(joined).kind === "url" ? joined : text;
}

/**
 * Décide si la saisie est une adresse ou une recherche.
 * -> {kind:"empty"} | {kind:"url",url} | {kind:"search",url,query} | {kind:"blocked",scheme} | {kind:"invalid"}
 */
export function parseInput(input, engine = DEFAULT_ENGINE) {
  const typed = joinLines(String(input ?? "").slice(0, 4 * MAX_URL));
  const invisible = /[\u0000-\u001f\u007f\u200b\u2060\ufeff]+/g;
  const text = typed.replace(/[\t\n\r]+/g, " ").replace(invisible, "").trim();
  if (!text) return { kind: "empty" };

  const search = (query) => ({ kind: "search", query: query.slice(0, MAX_QUERY), url: searchUrl(query, engine) });
  const asUrl = (value) => {
    const url = normalizeUrl(value);
    return url ? { kind: "url", url } : { kind: "invalid" };
  };

  if (text.startsWith("?")) {
    const query = text.slice(1).trim();
    return query ? search(query) : { kind: "empty" };
  }

  // Les navigateurs ignorent tabulations et retours à la ligne dans un protocole (« java\nscript: ») : on fait pareil.
  const raw = typed.replace(invisible, "").trim();
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw)?.[1].toLowerCase();
  if (scheme) {
    if (scheme === "http" || scheme === "https") return asUrl(raw);
    if (REFUSED.has(scheme)) return { kind: "blocked", scheme };
    const rest = raw.slice(scheme.length + 1);
    if (rest.startsWith("//")) return { kind: "blocked", scheme };
    // « site:exemple.fr », « recette: tarte » : une recherche. « exemple.fr:8080 » continue plus bas.
    if (!/^\d{1,5}(?:[/?#]|$)/.test(rest)) return search(text);
  }

  if (/\s/.test(text)) return search(text);

  const bare = text.replace(/^\/\//, "");
  const cut = bare.search(/[/?#\\]/);
  const authority = (cut < 0 ? bare : bare.slice(0, cut)).replace(/[\u3002\uff0e\uff61]/g, ".");
  const tail = cut < 0 ? "" : bare.slice(cut);
  const [, host, port] = /^(\[[^\]]*\]|[^:]*)(?::(\d{1,5}))?$/.exec(authority) ?? [];
  if (!host || (port && Number(port) > 65535) || !looksLikeHost(host, Boolean(port))) return search(text);
  const protocol = isLocal(host.toLowerCase()) || !host.includes(".") ? "http" : "https";
  const parsed = asUrl(`${protocol}://${authority}${tail}`);
  return parsed.kind === "url" ? parsed : search(text);
}

function decodePunycode(text) {
  const base = 36, tMin = 1, tMax = 26;
  const split = text.lastIndexOf("-");
  const out = split > 0 ? [...text.slice(0, split)] : [];
  let n = 128, i = 0, bias = 72;
  for (let pos = split > 0 ? split + 1 : 0; pos < text.length;) {
    const start = i;
    for (let w = 1, k = base; ; k += base) {
      const code = text.charCodeAt(pos++);
      const digit = code >= 97 && code <= 122 ? code - 97 : code >= 48 && code <= 57 ? code - 22 : NaN;
      if (!(digit < base)) throw new RangeError("punycode");
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
      if (w > 2 ** 40) throw new RangeError("punycode");
    }
    let delta = i - start;
    delta = start === 0 ? Math.floor(delta / 700) : delta >> 1;
    delta += Math.floor(delta / (out.length + 1));
    let k = 0;
    for (; delta > ((base - tMin) * tMax) >> 1; k += base) delta = Math.floor(delta / (base - tMin));
    bias = k + Math.floor(((base - tMin + 1) * delta) / (delta + 38));
    n += Math.floor(i / (out.length + 1));
    i %= out.length + 1;
    out.splice(i++, 0, String.fromCodePoint(n));
  }
  return out.join("");
}

// Lettres latines accentuées usuelles. Tout le reste (cyrillique, grec, sosies) reste en forme technique « xn-- »,
// pour qu’un site ne puisse pas se faire passer pour un autre avec des lettres ressemblantes.
const SAFE_LABEL = /^[a-z0-9\u00e0-\u00f6\u00f8-\u00ff\u0153-]+$/;

/** Nom de machine tel qu’on l’affiche. */
export function displayHost(host) {
  return host.split(".").map((label) => {
    if (!label.startsWith("xn--")) return label;
    try {
      const decoded = decodePunycode(label.slice(4));
      return SAFE_LABEL.test(decoded) && !/[\u00f0\u00fe]/.test(decoded) ? decoded : label;
    } catch { return label; }
  }).join(".");
}

/** « %C3%A9 » -> « é ». Seules les lettres sont décodées : ni espace, ni signe, ni caractère invisible. */
const readable = (text) => text.replace(/(?:%[89a-f][0-9a-f])+/gi, (part) => {
  try {
    const letters = decodeURIComponent(part);
    return /^[\p{L}\p{M}\p{N}]+$/u.test(letters) ? letters : part;
  } catch { return part; }
});

/** Découpe une URL pour l’affichage : {scheme, host, port, rest}. */
export function describeUrl(value) {
  try {
    const url = new URL(value);
    const rest = url.pathname + url.search + url.hash;
    return {
      scheme: url.protocol.slice(0, -1),
      host: displayHost(url.hostname),
      technicalHost: url.hostname,
      port: url.port,
      rest: rest === "/" ? "" : readable(rest),
    };
  } catch { return null; }
}

/** Nom court d’un site : sans « www. ». */
export const shortHost = (value) => displayHost(hostOf(value)).replace(/^www\./, "");

/** Texte fourni par une page : une seule ligne, sans caractère de contrôle ni inversion de sens d’écriture. */
export function cleanText(value, max = 200) {
  if (typeof value !== "string") return "";
  return value.slice(0, max * 4)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2028\u2029\u2066-\u2069\ufeff]+/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, max);
}
