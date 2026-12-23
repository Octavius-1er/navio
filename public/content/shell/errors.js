// The page shown inside a tab when a site cannot be reached.
import { RelayDown } from "./relay.js";

export class SlowSite extends Error {}

const escapes = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => escapes[c]);

/** One French sentence for the user. libcurl reports "... error code N: ...". */
export function describeError(error) {
  if (error instanceof RelayDown) return error.message;
  if (error instanceof SlowSite) return "Le site met trop de temps à répondre.";
  const code = Number(/error code (\d+)/.exec(error?.message)?.[1]);
  if (code === 6) return "Ce site est introuvable. Vérifiez l’adresse.";
  if (code === 28) return "Le site met trop de temps à répondre.";
  // The relay accepts first and connects later: a name that does not exist looks like a cut connection (35, 52, 56).
  if ([51, 53, 58, 59, 60, 77, 83].includes(code)) return "La connexion sécurisée avec ce site a échoué.";
  if ([7, 35, 52, 55, 56].includes(code)) return "Ce site est introuvable, ne répond pas ou n’est pas autorisé par Navio.";
  return "Cette page n’a pas pu être chargée.";
}

/** A page of Navio inside a tab. It has no script. `content` is HTML. */
export const staticPage = (title, content) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escapeHtml(title)}</title><style>
:root{color-scheme:light dark}body{font:1rem/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 1.25rem}
h1{font-size:1.4rem}code{overflow-wrap:anywhere}
a{display:inline-block;margin-top:.5rem;padding:.6rem 1.2rem;border-radius:.5rem;background:#1f5eff;color:#fff;text-decoration:none}
a:focus-visible{outline:3px solid;outline-offset:3px}
</style></head><body><main><h1>${escapeHtml(title)}</h1>${content}</main></body></html>`;

/** The link to the empty address loads the same page again. */
export function errorPage(url, message, title = "Impossible d’ouvrir cette page") {
  const shown = url.length > 300 ? `${url.slice(0, 300)}…` : url;
  return staticPage(title, `<p>${escapeHtml(message)}</p>
<p><code>${escapeHtml(shown)}</code></p><a href="" role="button">Réessayer</a>`);
}

export const errorResponse = (url, message) => ({
  body: errorPage(url, message),
  status: 502,
  statusText: "Bad Gateway",
  headers: [["Content-Type", "text/html; charset=utf-8"], ["Cache-Control", "no-store"]],
});
