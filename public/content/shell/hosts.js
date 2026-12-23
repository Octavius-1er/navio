// May two hosts share the name typed in the first step of a sign-in? When in doubt, no.
const SECOND_LEVEL = new Set(["ac", "asso", "co", "com", "ed", "edu", "go", "gob", "gouv", "gov", "gv", "id", "ltd", "me", "mil", "ne", "net", "nhs", "nom", "or", "org", "plc", "police", "sch"]);
/** Anyone can get a name under these domains. */
const HOSTING = new Set(["amazonaws.com", "azurewebsites.net", "blogspot.com", "cloudfront.net", "firebaseapp.com", "free.fr",
  "herokuapp.com", "myshopify.com", "neocities.org", "ngrok.com", "onrender.com", "squarespace.com", "tumblr.com", "webflow.com", "weebly.com",
  "wixsite.com", "wordpress.com", "cloudapp.net", "sharepoint.com", "over-blog.com", "canalblog.com", "e-monsite.com"]);
/** Endings where such domains are common: github.io, vercel.app, pages.dev, city.tokyo.jp... */
const DOUBTFUL_ENDINGS = new Set(["app", "cloud", "dev", "host", "io", "page", "pages", "run", "sh", "site", "website", "space", "zone", "co", "me", "to", "tk", "jp", "us", "no"]);

/** The part of `host` that belongs to one owner, or null when that is not clear. */
export function ownedDomain(host) {
  if (host.includes(":") || /^[\d.]+$/.test(host)) return null;
  const labels = host.toLowerCase().split("."), ending = labels.at(-1), second = labels.at(-2);
  if (labels.length < 2) return null;
  if (ending.length === 2 && SECOND_LEVEL.has(second)) return labels.length > 2 ? labels.slice(-3).join(".") : null;
  if (DOUBTFUL_ENDINGS.has(ending) || HOSTING.has(`${second}.${ending}`)) return null;
  if (ending.length === 2 && second.length <= 3) return null; // maybe a suffix missing from the list
  return `${second}.${ending}`;
}

export function sameOwner(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const owned = ownedDomain(a);
  return owned !== null && owned === ownedDomain(b);
}
