// The two Express apps: headers, JSON routes and static files.
import express from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { scramjetPath } from "@mercuryworkshop/scramjet/path";
import { controllerPath } from "@mercuryworkshop/scramjet-controller/path";
import { isPublicAddress } from "./addresses.js";
import { clientAddress, clientKey } from "./client-ip.js";
import { count, describeError, log } from "./log.js";
import { createToken } from "./token.js";

const publicDir = fileURLToPath(new URL("../public/", import.meta.url));
const packageDir = (name) => dirname(fileURLToPath(import.meta.resolve(name)));
const files = (path) => express.static(path, { cacheControl: false });

function createBase(headers) {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.set(headers);
    next();
  });
  app.get("/healthz", (req, res) => { res.set("Cache-Control", "no-store").json({ ok: true }); });
  return app;
}

function finish(app) {
  app.use((req, res) => { res.status(404).type("text").send("Page introuvable."); });
  app.use((error, req, res, next) => {
    const status = error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status === 500) log(`request failed: ${describeError(error)}`);
    if (res.headersSent) return res.destroy();
    res.status(status).type("text").send(status === 500 ? "Erreur du serveur." : "Requête refusée.");
  });
  return app;
}

const transportSecurity = (origin) =>
  origin.startsWith("https:") ? { "Strict-Transport-Security": "max-age=31536000" } : {};

export function createApp(config) {
  const app = createBase({
    "Content-Security-Policy": [
      "default-src 'none'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self'",
      `frame-src ${config.contentOrigin}`,
      "manifest-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-cache",
    ...transportSecurity(config.appOrigin),
  });
  app.get("/config.json", (req, res) => {
    const { contentOrigin, sourceUrl, abuseContact, version } = config;
    res.set("Cache-Control", "no-store").json({ contentOrigin, sourceUrl, abuseContact, version });
  });
  app.use(files(`${publicDir}app`));
  return finish(app);
}

const REFUSALS = {
  disabled: [503, "Le relais est désactivé."],
  total: [503, "Navio est saturé pour le moment. Réessayez plus tard."],
  client: [429, "Limite atteinte pour votre connexion. Fermez des onglets Navio ou réessayez plus tard."],
  rate: [429, "Trop de demandes. Réessayez dans une minute."],
  origin: [403, "Origine refusée."],
  code_required: [401, "Un code d’accès est demandé."],
  code_wrong: [401, "Code d’accès incorrect."],
};

const digest = (value) => createHash("sha256").update(value.normalize("NFC")).digest();

/** The code travels percent-encoded, since a header only holds Latin-1. */
function sentCode(req) {
  try { return decodeURIComponent(req.get("x-navio-code") ?? ""); } catch { return "?"; }
}

export function createContent(config, limits) {
  // No script policy here: Scramjet needs eval, blobs and inline scripts.
  // No Referrer-Policy either: proxied pages would inherit it.
  const content = createBase({
    "Content-Security-Policy": `frame-ancestors ${config.appOrigin} 'self'`,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-cache",
    ...transportSecurity(config.contentOrigin),
  });
  content.get("/config.json", (req, res) => {
    res.set("Cache-Control", "no-store").json({ appOrigin: config.appOrigin });
  });

  content.post("/relay-token", (req, res) => {
    res.set("Cache-Control", "no-store");
    const refuse = (code) => {
      const [status, error] = REFUSALS[code];
      count(`token_refused_${code}`);
      if (code === "rate") res.set("Retry-After", "60");
      res.status(status).json({ error, code });
    };
    if (!config.relayEnabled) return refuse("disabled");
    if (req.get("origin") !== config.contentOrigin) return refuse("origin");
    reportForwardedFor(req, config.trustProxyHops);
    const key = clientKey(req, config.trustProxyHops);
    if (!limits.takeToken(key)) return refuse("rate");
    if (config.accessCode) {
      const code = sentCode(req);
      if (!code) return refuse("code_required");
      if (!limits.mayGuess(key)) return refuse("rate");
      if (!timingSafeEqual(digest(code), digest(config.accessCode))) {
        limits.wrongGuess(key);
        return refuse("code_wrong");
      }
    }
    const refusal = limits.refusal(key);
    if (refusal) return refuse(refusal);
    const { token, expiresAt } = createToken(config.tokenSecret, key);
    res.json({ path: `/wisp/${token}/`, expiresAt });
  });

  content.use("/scramjet/", files(scramjetPath));
  content.use("/controller/", files(controllerPath));
  content.use("/libcurl/", files(packageDir("@mercuryworkshop/libcurl-transport")));
  content.use("/utils/", files(packageDir("@mercuryworkshop/scramjet-utils")));
  content.use(files(`${publicDir}content`));
  return finish(content);
}

// Helps to set TRUST_PROXY_HOPS on a new host: counts and yes/no answers, never an address.
let reports = 0;
function reportForwardedFor(req, trustedHops) {
  if (reports >= 3) return;
  reports++;
  const header = req.headers["x-forwarded-for"];
  log(`X-Forwarded-For has ${header ? header.split(",").length : 0} entries, TRUST_PROXY_HOPS is ${trustedHops}, ` +
    `selected address is ${isPublicAddress(clientAddress(req, trustedHops)) ? "public" : "private: probably a proxy"}`);
}
